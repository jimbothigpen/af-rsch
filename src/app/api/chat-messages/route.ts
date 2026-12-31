import { z } from 'zod';
import ModelRegistry from '@/lib/models/registry';
import { ModelWithProvider } from '@/lib/models/types';
import SearchAgent from '@/lib/agents/search';
import SessionManager from '@/lib/session';
import { ChatTurnMessage } from '@/lib/types';
import { SearchSources } from '@/lib/agents/search/types';
import { dbRepo } from '@/lib/db';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { actorFromAuth } from '@/lib/rag/service';
import UploadManager from '@/lib/uploads/manager';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import {
  createNdjsonResponse,
  subscribeSessionNdjson,
} from '@/lib/utils/stream';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
import { errorFields, logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const messageSchema = z.object({
  messageId: z.string().min(1, 'Message ID is required'),
  chatId: z.string().min(1, 'Chat ID is required'),
  content: z.string().min(1, 'Message content is required'),
});

const chatModelSchema: z.ZodType<ModelWithProvider> = z.object({
  providerId: z.string({ message: 'Chat model provider id must be provided' }),
  key: z.string({ message: 'Chat model key must be provided' }),
});

const embeddingModelSchema: z.ZodType<ModelWithProvider> = z.object({
  providerId: z.string({
    message: 'Embedding model provider id must be provided',
  }),
  key: z.string({ message: 'Embedding model key must be provided' }),
});

const bodySchema = z.object({
  message: messageSchema,
  optimizationMode: z.enum(
    ['auto', 'fast', 'speed', 'balanced', 'quality', 'deep'],
    {
      message:
        'Optimization mode must be one of: auto, fast, balanced, quality, deep',
    },
  ),
  sources: z.array(z.string()).optional().default([]),
  mcpServerIds: z.array(z.string()).optional(),
  history: z
    .array(z.tuple([z.string(), z.string()]))
    .optional()
    .default([]),
  files: z.array(z.string()).optional().default([]),
  chatModel: chatModelSchema,
  embeddingModel: embeddingModelSchema,
  systemInstructions: z.string().nullable().optional().default(''),
  piiScrub: z.boolean().optional().default(false),
  reviewPlanFirst: z.boolean().optional().default(false),
  disableTimeouts: z.boolean().optional().default(false),
  maxDurationSeconds: z.number().int().min(0).max(7200).optional(),
  thinkingLevel: z
    .enum(['auto', 'off', 'low', 'medium', 'high'])
    .optional()
    .default('auto'),
});

type Body = z.infer<typeof bodySchema>;

const safeValidateBody = (data: unknown) => {
  const result = bodySchema.safeParse(data);

  if (!result.success) {
    return {
      success: false,
      error: result.error.issues.map((e) => ({
        path: e.path.join('.'),
        message: e.message,
      })),
    };
  }

  return {
    success: true,
    data: result.data,
  };
};

const ensureChatExists = async (input: {
  id: string;
  userId?: string | null;
  tenantId?: string | null;
  sources: SearchSources[];
  mcpServerIds?: string[];
  query: string;
  fileIds: string[];
}) => {
  try {
    const files = await Promise.all(
      input.fileIds.map(async (id) => ({
        fileId: id,
        name: (await UploadManager.getFileAsync(id))?.name || 'Uploaded File',
      })),
    );
    await dbRepo.ensureChatExists({
      id: input.id,
      userId: input.userId ?? null,
      tenantId: input.tenantId,
      createdAt: new Date().toISOString(),
      sources: input.sources,
      mcpServerIds: input.mcpServerIds ?? [],
      title: input.query,
      files,
    });
    await dbRepo.updateChatSources(input.id, input.sources, input.mcpServerIds);
  } catch (err) {
    logger.error('Failed to check/save chat', errorFields(err));
  }
};

export const POST = async (req: Request) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const parsedJson = await parseJsonBody<Body>(req);
  if (!parsedJson.ok) return parsedJson.response;

  try {
    const reqBody = parsedJson.data;

    const parseBody = safeValidateBody(reqBody);

    if (!parseBody.success) {
      return apiError(400, 'invalid_request', 'Invalid request body');
    }

    const body = parseBody.data as Body;
    const { message } = body;

    if (message.content === '') {
      return apiError(
        400,
        'invalid_request',
        'Please provide a message to process',
      );
    }

    if (body.files && body.files.length > 0) {
      const actorTenant = normalizeTenantId(auth.user?.tenantId);
      const isAdmin = auth.user?.role === 'admin';
      for (const fileId of body.files) {
        const file = await UploadManager.getFileAsync(fileId);
        if (!file) continue;
        const fileTenant = normalizeTenantId(file.tenantId);
        if (fileTenant !== actorTenant) {
          return apiError(403, 'forbidden', 'Forbidden');
        }
        if (file.userId && !isAdmin && file.userId !== auth.user?.id) {
          return apiError(403, 'forbidden', 'Forbidden');
        }
      }
    }

    const registry = new ModelRegistry();

    const [llm, embedding] = await Promise.all([
      registry.loadChatModel(body.chatModel.providerId, body.chatModel.key),
      registry.loadEmbeddingModel(
        body.embeddingModel.providerId,
        body.embeddingModel.key,
      ),
    ]);

    const history: ChatTurnMessage[] = body.history.map((msg) => {
      if (msg[0] === 'human') {
        return {
          role: 'user',
          content: msg[1],
        };
      } else {
        return {
          role: 'assistant',
          content: msg[1],
        };
      }
    });

    const agent = new SearchAgent();
    const session = SessionManager.createSession({
      userId: auth.user?.id ?? null,
      tenantId: auth.user?.tenantId ?? 'default',
    });

    if (auth.user?.id) {
      const existingChat = await dbRepo.findChatById(body.message.chatId);
      if (
        existingChat &&
        existingChat.userId &&
        existingChat.userId !== auth.user.id
      ) {
        return apiError(403, 'forbidden', 'Forbidden');
      }
    }

    logAuditEvent({
      actor: auth.user?.id ?? null,
      authMethod: auth.openDev
        ? 'open_dev'
        : auth.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/chat-messages',
      action: 'chat.create',
      summary: `Started chat turn "${body.message.chatId}" (${body.optimizationMode})`,
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });

    await ensureChatExists({
      id: body.message.chatId,
      userId: auth.user?.id ?? null,
      tenantId: auth.user?.tenantId,
      sources: body.sources as SearchSources[],
      mcpServerIds: body.mcpServerIds,
      fileIds: body.files,
      query: body.message.content,
    });

    return createNdjsonResponse(
      (stream) => {
        const disconnect = subscribeSessionNdjson(session, stream);

        if (!stream.closed) {
          agent.searchAsync(session, {
            chatHistory: history,
            followUp: message.content,
            chatId: body.message.chatId,
            messageId: body.message.messageId,
            config: {
              llm,
              embedding: embedding,
              sources: body.sources as SearchSources[],
              mcpServerIds: body.mcpServerIds,
              mode: body.optimizationMode,
              fileIds: body.files,
              systemInstructions: body.systemInstructions || 'None',
              ragActor: actorFromAuth(auth),
              userId: auth.user?.id ?? null,
              reviewPlanFirst: body.reviewPlanFirst,
              disableTimeouts: body.disableTimeouts,
              maxDurationSeconds: body.maxDurationSeconds,
              piiScrub: body.piiScrub,
              thinkingLevel: body.thinkingLevel,
            },
          });
        }

        return disconnect;
      },
      {
        signal: req.signal,
        keepaliveMs: 15_000,
      },
    );
  } catch (err) {
    logger.error(
      'An error occurred while processing chat request',
      errorFields(err),
    );
    return apiError(
      500,
      'internal_error',
      'An error occurred while processing chat request',
    );
  }
};

/**
 * af-rsch's own protocol behaviour in front of createServiceAgents: the
 * `af-rsch-*` search models and streamed research jobs. Temporary, until core
 * supports own model ids and streaming A2A skills.
 */
import { randomBytes } from 'node:crypto';
import {
  A2A_JSONRPC_ERROR_CODES,
  A2aError,
  createA2aHandler,
} from '@agent-fabric/core/a2a';
import { parseSse } from '@agent-fabric/core/agent';
import { apiError } from '@agent-fabric/core/ops';
import { createChatCompletionsHandler } from '@agent-fabric/core/protocol';
import {
  A2A_SKILLS,
  DEFAULT_A2A_SKILL_ID,
  parseA2AMessageParams,
  streamResearchJob,
} from '@/lib/a2a';
import { isA2UIRequested } from '@/lib/a2ui';
import { startAsyncResearchJob } from '@/lib/agents/deep';
import { hasScopes, requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { enforceCsrf } from '@/lib/auth/session';
import { getActorOwnerSubject, listAccessibleCollections } from '@/lib/rag/service';
import type { RagActor } from '@/lib/rag/types';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { createSseStreamResponse } from '@/lib/utils/stream';
import { authenticateProtocolRequest } from './auth';
import { completeChat, streamChat } from './chat';

const DEFAULT_MODEL = 'af-rsch-balanced';
const BASE_MODELS = [
  'af-rsch-fast',
  DEFAULT_MODEL,
  'af-rsch-quality',
  'af-rsch-deep',
  'af-rsch-rag',
];
/** `af-rsch-speed` is the older name of `af-rsch-fast`. */
const OWN_MODELS = new Set([...BASE_MODELS, 'af-rsch-speed']);
const COLLECTION_PREFIX = 'af-rsch-rag:';

async function peekJson(req: Request): Promise<Record<string, unknown> | null> {
  const parsed = await parseJsonBody<unknown>(req.clone()).catch(() => null);
  const data = parsed?.ok ? parsed.data : null;
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : null;
}

/**
 * True when the request names no model or one of af-rsch's own. Anything else,
 * including a body that cannot be read, is answered by core.
 */
export async function isOwnChatRequest(req: Request): Promise<boolean> {
  const body = await peekJson(req);
  if (!body) return false;
  const model = body.model ?? '';
  if (typeof model !== 'string') return false;
  const name = model.trim();
  return !name || OWN_MODELS.has(name) || name.startsWith(COLLECTION_PREFIX);
}

const ownChatHandler = createChatCompletionsHandler({
  authenticate: authenticateProtocolRequest,
  defaultModel: DEFAULT_MODEL,
  complete: completeChat,
  stream: streamChat,
});

export async function handleOwnChat(req: Request): Promise<Response> {
  return enforceCsrf(req) ?? ownChatHandler(req);
}

/** Adds the search models and the actor's collections to core's model list. */
export async function withOwnModels(
  response: Response,
  actor: RagActor | undefined,
): Promise<Response> {
  if (!response.ok || !actor) return response;
  const list = (await response.json()) as { data: Record<string, unknown>[] };
  const created = Math.floor(Date.now() / 1000);
  const collections = await listAccessibleCollections(actor).catch(() => []);
  const own = [
    ...BASE_MODELS.map((id) => ({ id, object: 'model', created, owned_by: 'af-rsch' })),
    ...collections.map((collection) => ({
      id: `${COLLECTION_PREFIX}${collection.slug}`,
      object: 'model',
      created: Math.floor(new Date(collection.createdAt).getTime() / 1000) || created,
      owned_by: 'af-rsch-rag',
    })),
  ];
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return Response.json(
    { ...list, data: [...list.data, ...own] },
    { status: response.status, headers },
  );
}

type StreamingRpc = {
  method?: unknown;
  params?: {
    message?: { taskId?: unknown; metadata?: { skillId?: unknown } };
    metadata?: { skillId?: unknown; a2ui?: unknown };
  };
};

const RESEARCH_SKILL_IDS = new Set(A2A_SKILLS.map((skill) => skill.id));

/**
 * The body of a `SendStreamingMessage` that starts a research job: one naming a
 * research skill or no skill. Null for every other call, which core answers.
 */
export async function researchStreamRequest(req: Request): Promise<StreamingRpc | null> {
  const body = (await peekJson(req)) as StreamingRpc | null;
  if (body?.method !== 'SendStreamingMessage') return null;
  const skillId =
    body.params?.metadata?.skillId || body.params?.message?.metadata?.skillId;
  if (!skillId) return body;
  return typeof skillId === 'string' && RESEARCH_SKILL_IDS.has(skillId) ? body : null;
}

/** `assignedJobId` is put on the message so core's events carry the job id. */
function createResearchStreamHandler(
  actor: RagActor,
  includeA2UI: boolean,
  assignedJobId: string | undefined,
) {
  return createA2aHandler({
    authorize: () => ({
      subject: getActorOwnerSubject(actor) ?? undefined,
      tenantId: actor.tenantId,
    }),
    defaultSkillId: DEFAULT_A2A_SKILL_ID,
    skills: A2A_SKILLS.map((skill) => ({
      ...skill,
      handler: () => {
        throw new A2aError(
          A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION,
          'Only streaming is served here',
        );
      },
      stream: async function* (input, context) {
        if (input.message.taskId !== assignedJobId) {
          throw new A2aError(
            A2A_JSONRPC_ERROR_CODES.UNSUPPORTED_OPERATION,
            'Continuing a task is not supported; use the REST job control',
          );
        }
        const parsed = parseA2AMessageParams({ ...input });
        if (!parsed.query) {
          throw new A2aError(
            A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
            'Invalid params: message text is required',
          );
        }
        let jobId: string;
        try {
          ({ jobId } = await startAsyncResearchJob({
            jobId: assignedJobId,
            query: parsed.query,
            mode: parsed.effort,
            sources: parsed.sources,
            reviewPlanFirst: parsed.reviewPlanFirst,
            disableTimeouts: parsed.disableTimeouts,
            maxDurationSeconds: parsed.maxDurationSeconds,
            saveToCollection: parsed.saveToCollection,
            ragActor: actor,
            userId: getActorOwnerSubject(actor),
          }));
        } catch (err) {
          if (err instanceof A2aError) throw err;
          throw new A2aError(A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR, 'Internal error');
        }
        yield* streamResearchJob(jobId, context.signal, includeA2UI);
      },
    })),
  });
}

/**
 * Re-frames core's event stream through the shared SSE helper, which adds
 * heartbeats and tells the job stream when the caller cancels or disconnects.
 */
function withSseLifecycle(
  events: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  abort: () => void,
): Response {
  return createSseStreamResponse(
    (stream) => {
      void (async () => {
        try {
          for await (const frame of parseSse(events)) {
            stream.send({ data: JSON.stringify(frame) });
          }
        } catch {
          abort();
        } finally {
          stream.close();
        }
      })();
      return abort;
    },
    { signal },
  );
}

export async function handleResearchStream(
  req: Request,
  body: StreamingRpc,
): Promise<Response> {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req);
  if (!auth.ok) return auth.response;
  if (auth.apiKey && !hasScopes(auth.apiKey.scopes, ['rsch:research:run']).ok) {
    return apiError(403, 'forbidden', 'Requires "rsch:research:run" scope');
  }

  const params = body.params;
  if (
    parseA2AMessageParams({ ...params }).saveToCollection &&
    auth.apiKey &&
    !hasScopes(auth.apiKey.scopes, ['rsch:rag:write']).ok
  ) {
    return apiError(403, 'forbidden', 'Requires "rsch:rag:write" scope for saveToCollection');
  }
  let assignedJobId: string | undefined;
  const message = params?.message;
  if (message && message.taskId === undefined) {
    assignedJobId = `job_${randomBytes(6).toString('hex')}`;
    message.taskId = assignedJobId;
  }

  const abort = new AbortController();
  if (req.signal.aborted) abort.abort();
  req.signal.addEventListener('abort', () => abort.abort(), { once: true });

  const headers = new Headers(req.headers);
  headers.delete('content-length');
  const handler = createResearchStreamHandler(
    auth.actor,
    isA2UIRequested(req, params?.metadata?.a2ui),
    assignedJobId,
  );
  const res = await handler(
    new Request(req.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: abort.signal,
    }),
  );

  if (res.body && res.headers.get('content-type')?.startsWith('text/event-stream')) {
    return withSseLifecycle(res.body, req.signal, () => abort.abort());
  }
  return res;
}

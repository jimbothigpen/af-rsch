import { apiError } from '@agent-fabric/core/ops';
import { enforceCsrf } from '@/lib/auth/session';
import { dbRepo } from '@/lib/db';
import { ALL_CHATS } from '@/lib/db/repository';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import { errorFields, logger } from '@/lib/logger';
import type { Block, SubagentBoardItem } from '@/lib/types';

const maskSubagents = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map((subagent) => {
        if (!subagent || typeof subagent !== 'object') return subagent;
        return {
          ...subagent,
          ...(subagent.error && subagent.status !== 'cancelled'
            ? { error: 'Subagent failed' }
            : {}),
        };
      })
    : value;

const maskResponseBlocks = (blocks: Block[]): Block[] =>
  blocks.map((block) => {
    if (block.type !== 'ui' || block.data?.kind !== 'subagent_board') {
      return block;
    }
    return {
      ...block,
      data: {
        ...block.data,
        subagents: maskSubagents(block.data.subagents) as SubagentBoardItem[],
      },
    };
  });

const chatScope = (actor: {
  userId: string | null;
  oidcEnabled: boolean;
}): string | null | undefined | typeof ALL_CHATS =>
  // H4: a userId-less actor is only allowed the tenant-wide view when auth is
  // disabled (single-operator mode); with OIDC on it gets no rows.
  actor.userId ?? (actor.oidcEnabled ? undefined : ALL_CHATS);

export const GET = async (
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) => {
  const auth = await requireApiKeyOrSession(req, ['rsch:search:read']);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;

    const chatExists = await dbRepo.findChatById(
      id,
      chatScope(auth.actor),
      auth.actor.tenantId,
    );

    if (!chatExists) {
      return apiError(404, 'not_found', 'Chat not found');
    }

    const chatMessages = (await dbRepo.listMessagesByChatId(id)).map(
      (message) => ({
        ...message,
        responseBlocks: maskResponseBlocks(message.responseBlocks),
      }),
    );

    return Response.json(
      {
        chat: chatExists,
        messages: chatMessages,
      },
      { status: 200 },
    );
  } catch (err) {
    logger.error('Error in getting chat by id', errorFields(err));
    return apiError(500, 'internal_error', 'An error has occurred.');
  }
};

export const DELETE = async (
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:search:read']);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;

    const deleted = await dbRepo.deleteChatWithMessages(
      id,
      chatScope(auth.actor),
      auth.actor.tenantId,
    );

    if (!deleted) {
      return apiError(404, 'not_found', 'Chat not found');
    }

    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/chats/[id]',
      action: 'chat.delete',
      summary: `Deleted chat "${id}"`,
      outcome: 'success',
      tenantId: auth.actor.tenantId,
    });

    return Response.json(
      { message: 'Chat deleted successfully' },
      { status: 200 },
    );
  } catch (err) {
    logger.error('Error in deleting chat by id', errorFields(err));
    return apiError(500, 'internal_error', 'An error has occurred.');
  }
};

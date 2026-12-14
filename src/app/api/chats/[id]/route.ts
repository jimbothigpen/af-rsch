import { enforceCsrf } from '@/lib/auth/session';
import { dbRepo } from '@/lib/db';
import { ALL_CHATS } from '@/lib/db/repository';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';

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
  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;

    const chatExists = await dbRepo.findChatById(
      id,
      chatScope(auth.actor),
      auth.actor.tenantId,
    );

    if (!chatExists) {
      return Response.json({ message: 'Chat not found' }, { status: 404 });
    }

    const chatMessages = await dbRepo.listMessagesByChatId(id);

    return Response.json(
      {
        chat: chatExists,
        messages: chatMessages,
      },
      { status: 200 },
    );
  } catch (err) {
    console.error('Error in getting chat by id: ', err);
    return Response.json(
      { message: 'An error has occurred.' },
      { status: 500 },
    );
  }
};

export const DELETE = async (
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;

    const deleted = await dbRepo.deleteChatWithMessages(
      id,
      chatScope(auth.actor),
      auth.actor.tenantId,
    );

    if (!deleted) {
      return Response.json({ message: 'Chat not found' }, { status: 404 });
    }

    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/chats/[id]',
      action: 'delete',
      summary: `Deleted chat "${id}"`,
      outcome: 'success',
      tenantId: auth.actor.tenantId,
    });

    return Response.json(
      { message: 'Chat deleted successfully' },
      { status: 200 },
    );
  } catch (err) {
    console.error('Error in deleting chat by id: ', err);
    return Response.json(
      { message: 'An error has occurred.' },
      { status: 500 },
    );
  }
};

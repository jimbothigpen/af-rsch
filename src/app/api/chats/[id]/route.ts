import { enforceCsrf } from '@/lib/auth/session';
import { dbRepo } from '@/lib/db';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';

export const GET = async (
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) => {
  const auth = await requireApiKeyOrSession(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;

    const chatExists = await dbRepo.findChatById(id, auth.actor.userId ?? undefined);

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

  const auth = await requireApiKeyOrSession(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;

    const deleted = await dbRepo.deleteChatWithMessages(id, auth.actor.userId ?? undefined);

    if (!deleted) {
      return Response.json({ message: 'Chat not found' }, { status: 404 });
    }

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

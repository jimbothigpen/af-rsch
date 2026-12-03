import { dbRepo } from '@/lib/db';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';

export const GET = async (req: Request) => {
  const auth = await requireApiKeyOrSession(req);
  if (!auth.ok) return auth.response;

  try {
    const chats = await dbRepo.listChats(auth.actor.userId ?? undefined);
    return Response.json({ chats }, { status: 200 });
  } catch (err) {
    console.error('Error in getting chats: ', err);
    return Response.json(
      { message: 'An error has occurred.' },
      { status: 500 },
    );
  }
};

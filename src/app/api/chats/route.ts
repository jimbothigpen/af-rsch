import { dbRepo } from '@/lib/db';
import { requireAuth } from '@/lib/auth/session';

export const GET = async (req: Request) => {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const chats = await dbRepo.listChats(auth.user?.id);
    return Response.json({ chats }, { status: 200 });
  } catch (err) {
    console.error('Error in getting chats: ', err);
    return Response.json(
      { message: 'An error has occurred.' },
      { status: 500 },
    );
  }
};

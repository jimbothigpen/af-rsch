import { dbRepo } from '@/lib/db';

export const GET = async (req: Request) => {
  try {
    const chats = await dbRepo.listChats();
    return Response.json({ chats }, { status: 200 });
  } catch (err) {
    console.error('Error in getting chats: ', err);
    return Response.json(
      { message: 'An error has occurred.' },
      { status: 500 },
    );
  }
};

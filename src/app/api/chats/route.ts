import { dbRepo } from '@/lib/db';
import { ALL_CHATS } from '@/lib/db/repository';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';

export const GET = async (req: Request) => {
  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  try {
    // H4: a userId-less actor is only allowed the tenant-wide view when auth
    // is disabled (single-operator mode); with OIDC on it gets no rows.
    const scope =
      auth.actor.userId ??
      (auth.actor.oidcEnabled ? undefined : ALL_CHATS);
    const chats = await dbRepo.listChats(scope, auth.actor.tenantId);
    return Response.json({ chats }, { status: 200 });
  } catch (err) {
    console.error('Error in getting chats: ', err);
    return Response.json(
      { message: 'An error has occurred.' },
      { status: 500 },
    );
  }
};

import { apiError } from '@agent-fabric/core/ops';
import { dbRepo } from '@/lib/db';
import { ALL_CHATS } from '@/lib/db/repository';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { errorFields, logger } from '@/lib/logger';

export const GET = async (req: Request) => {
  const auth = await requireApiKeyOrSession(req, ['rsch:search:read']);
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
    logger.error('Error in getting chats', errorFields(err));
    return apiError(500, 'internal_error', 'An error has occurred.');
  }
};

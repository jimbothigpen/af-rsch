import SessionManager from '@/lib/session';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
import {
  createNdjsonResponse,
  subscribeSessionNdjson,
} from '@/lib/utils/stream';
import { errorFields, logger } from '@/lib/logger';

export const POST = async (
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;

    const session = await SessionManager.getSessionAsync(id);

    if (!session) {
      return apiError(404, 'not_found', 'Session not found');
    }

    const callerTenantId = normalizeTenantId(auth.user?.tenantId);
    const callerUserId = auth.user?.id ?? null;
    const isAdmin = auth.openDev || auth.user?.role === 'admin';
    if (
      session.ownerTenantId !== callerTenantId ||
      (!isAdmin && session.ownerUserId !== callerUserId)
    ) {
      return apiError(404, 'not_found', 'Session not found');
    }

    return createNdjsonResponse(
      (stream) => subscribeSessionNdjson(session, stream),
      {
        signal: req.signal,
        headers: { 'Content-Type': 'text/event-stream' },
      },
    );
  } catch (err) {
    logger.error('Error in reconnecting to session stream', errorFields(err));
    return apiError(500, 'internal_error', 'An error has occurred.');
  }
};

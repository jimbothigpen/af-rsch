import { apiError } from '@agent-fabric/core/ops';
import configManager from '@/lib/config';
import { NextRequest } from 'next/server';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { errorFields, logger } from '@/lib/logger';

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    await configManager.markSetupComplete();

    logAuditEvent({
      actor: auth.user?.id ?? null,
      authMethod: auth.openDev
        ? 'open_dev'
        : auth.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/config/setup-complete',
      action: 'setup.update',
      summary: 'Marked setup as complete',
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });

    return Response.json(
      {
        message: 'Setup marked as complete.',
      },
      {
        status: 200,
      },
    );
  } catch (err) {
    logger.error('Error marking setup as complete', errorFields(err));
    return apiError(500, 'internal_error', 'An error has occurred.');
  }
};

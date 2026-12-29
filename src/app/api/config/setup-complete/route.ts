import { apiError } from '@agent-fabric/core/ops';
import configManager from '@/lib/config';
import { NextRequest } from 'next/server';
import { enforceCsrf } from '@/lib/auth/session';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import { errorFields, logger } from '@/lib/logger';

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:config:write']);
  if (!auth.ok) return auth.response;
  if (!auth.apiKey && auth.actor.role !== 'admin') {
    return apiError(403, 'admin_required', 'Admin privileges required');
  }

  try {
    await configManager.markSetupComplete();

    logAuditEvent({
      actor: auth.actor.userId ?? auth.actor.subject,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/config/setup-complete',
      action: 'setup.update',
      summary: 'Marked setup as complete',
      outcome: 'success',
      tenantId: auth.actor.tenantId,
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

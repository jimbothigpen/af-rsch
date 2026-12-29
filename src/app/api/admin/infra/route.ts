import { NextRequest } from 'next/server';
import { apiError, json, publicError } from '@agent-fabric/core/ops';
import {
  BootstrapConfig,
  getRedactedBootstrapConfig,
  isInfraConfigLocked,
  saveBootstrapConfig,
} from '@/lib/config/bootstrap';
import { dbRepo } from '@/lib/db';
import { checkRedisHealth } from '@/lib/cache';
import { getBlobStorage } from '@/lib/storage';
import { enforceCsrf } from '@/lib/auth/session';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { logAuditEvent } from '@/lib/audit/logger';

export const dynamic = 'force-dynamic';

export const GET = async (req: NextRequest) => {
  const auth = await requireApiKeyOrSession(req, ['rsch:config:write']);
  if (!auth.ok) return auth.response;
  if (!auth.apiKey && auth.actor.role !== 'admin') {
    return apiError(403, 'admin_required', 'Admin privileges required');
  }

  try {
    const config = getRedactedBootstrapConfig();
    const [database, redis, storage] = await Promise.all([
      dbRepo.healthCheck(),
      checkRedisHealth(),
      getBlobStorage().healthCheck(),
    ]);

    return json(
      {
        config,
        status: {
          database,
          redis,
          storage,
        },
      },
      200,
    );
  } catch (err) {
    return publicError(err, {
      logMessage: 'Error fetching infrastructure config/status',
    });
  }
};

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:config:write']);
  if (!auth.ok) return auth.response;
  if (!auth.apiKey && auth.actor.role !== 'admin') {
    return apiError(403, 'admin_required', 'Admin privileges required');
  }

  try {
    if (isInfraConfigLocked()) {
      return apiError(
        403,
        'infra_config_locked',
        'Infrastructure bootstrap configuration is locked by INFRA_CONFIG_LOCKED=true.',
      );
    }

    const parsed = await parseJsonBody<Partial<BootstrapConfig>>(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    saveBootstrapConfig(body);

    logAuditEvent({
      actor: auth.actor.userId ?? auth.actor.subject,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/admin/infra',
      action: 'infra_config.update',
      summary: 'Updated infrastructure bootstrap configuration',
      outcome: 'success',
      tenantId: auth.actor.tenantId,
    });

    return json(
      {
        config: getRedactedBootstrapConfig(),
        restartRequired: true,
        message:
          'Infrastructure settings saved. Restart or roll the service to apply backend changes.',
      },
      200,
    );
  } catch (err) {
    logAuditEvent({
      actor: auth.actor.userId ?? auth.actor.subject,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/admin/infra',
      action: 'infra_config.update',
      summary: 'Failed to update infrastructure bootstrap configuration',
      outcome: 'failure',
      tenantId: auth.actor.tenantId,
    });
    return publicError(err, {
      logMessage: 'Error saving infrastructure config',
    });
  }
};

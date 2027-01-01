import { createActor } from '@agent-fabric/core/auth';
import { createInfraSettingsRoutes } from '@agent-fabric/core/config';
import { logAuditEvent, type AuditEvent } from '@/lib/audit/logger';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { getOidcConfig } from '@/lib/auth/config';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import {
  getDbInfraStore,
  isInfraConfigLocked,
} from '@/lib/config/bootstrap';
import { getCoreDbClient } from '@/lib/db/client';
import { runMigrations } from '@/lib/db/migrate';
import { errorFields, logger } from '@/lib/logger';

const RESOURCE = '/api/infra-settings';

/** Core's infrastructure settings routes with this service's parts. */
export function handleInfraSettingsRequest(
  request: Request,
): Promise<Response> {
  let audit: Omit<AuditEvent, 'outcome' | 'summary'> | undefined;
  return createInfraSettingsRoutes({
    basePath: RESOURCE,
    store: getDbInfraStore(),
    database: async () => {
      await runMigrations();
      return getCoreDbClient();
    },
    // Admins and `rsch:config:write` keys; core itself only knows admins.
    authorize: async (req) => {
      const auth = await requireApiKeyOrSession(req, ['rsch:config:write']);
      if (!auth.ok) return auth.response;
      const { actor, apiKey } = auth;
      if (!apiKey && actor.role !== 'admin') return false;
      const authMethod = apiKey
        ? 'api_key'
        : actor.oidcEnabled
          ? 'oidc_session'
          : 'local';
      const subject = actor.userId ?? actor.subject ?? undefined;
      audit = {
        actor: subject,
        authMethod,
        resource: RESOURCE,
        action: 'infra_config.update',
        tenantId: actor.tenantId,
      };
      return createActor({
        subject,
        tenantId: actor.tenantId,
        roles: ['admin'],
        authMethod,
      });
    },
    csrf: {
      sessionCookieName: SESSION_COOKIE_NAME,
      publicUrl: getOidcConfig().publicUrl || undefined,
      prefersBearer: false,
    },
    // Core reads only the literal `true`; the service also takes `1` and `yes`.
    env: {
      ...process.env,
      INFRA_CONFIG_LOCKED: String(isInfraConfigLocked()),
    } as unknown as NodeJS.ProcessEnv,
    audit: () => {
      if (!audit) return;
      logAuditEvent({
        ...audit,
        summary: 'Updated infrastructure configuration',
        outcome: 'success',
      });
    },
    onError: (error, { step }) => {
      logger.error(`Infrastructure settings ${step} failed`, errorFields(error));
      if (step === 'update' && audit) {
        logAuditEvent({
          ...audit,
          summary: 'Failed to update infrastructure configuration',
          outcome: 'failure',
        });
      }
    },
  })(request);
}

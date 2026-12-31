import {
  ModelRegistry as CoreModelRegistry,
  createProviderRoutes,
  type ModelRegistryOptions,
} from '@agent-fabric/models';
import { createActor } from '@agent-fabric/core/auth';
import { requireApiKeyOrSession } from '../auth/apiKeys';
import { getOidcConfig } from '../auth/config';
import { SESSION_COOKIE_NAME } from '../auth/session';
import { logAuditEvent } from '../audit/logger';
import { cacheDel, cacheGetOrSet } from '../cache';
import configManager from '../config';
import { getConfiguredModelProviders } from '../config/serverRegistry';
import { getActivePipelineTrace } from '../telemetry/traceCollector';

class ModelRegistry extends CoreModelRegistry {
  constructor(options: Partial<ModelRegistryOptions> = {}) {
    super({
      ...(configManager.providerSettings
        ? configManager.getProviderStore()
        : { loadProviders: getConfiguredModelProviders }),
      cache: {
        getOrSet: (key, ttlSeconds, loader) =>
          cacheGetOrSet(key, ttlSeconds, loader),
        del: (key) => cacheDel(key),
      },
      getThinkingLevel: () => getActivePipelineTrace()?.thinkingLevel,
      ...options,
    });
  }
}

export async function handleProviderRequest(
  request: Request,
): Promise<Response> {
  await configManager.hydrateFromDatabase(true);
  return createProviderRoutes({
    registry: new ModelRegistry(),
    service: 'rsch',
    authorize: async (req) => {
      const auth = await requireApiKeyOrSession(req);
      if (!auth.ok) return auth.response;
      return createActor({
        // Sessions carry `userId` only; API keys also carry `subject`.
        subject: auth.actor.userId ?? auth.actor.subject ?? undefined,
        tenantId: auth.actor.tenantId,
        roles: [auth.actor.role],
        scopes: auth.actor.scopes ? [...auth.actor.scopes] : undefined,
        authMethod: auth.apiKey ? 'api_key' : 'session',
      });
    },
    audit: (entry) =>
      logAuditEvent({
        actor: entry.actor ?? null,
        authMethod:
          (entry.authMethod as Parameters<
            typeof logAuditEvent
          >[0]['authMethod']) ?? 'local',
        resource: '/api/providers',
        action: entry.action,
        summary: entry.summary ?? entry.action,
        outcome: 'success',
        tenantId: entry.tenantId ?? undefined,
      }),
    csrf: {
      sessionCookieName: SESSION_COOKIE_NAME,
      publicUrl: getOidcConfig().publicUrl || undefined,
      prefersBearer: false,
    },
  })(request);
}

export { ModelRegistry };
export default ModelRegistry;

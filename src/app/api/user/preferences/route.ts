import {
  createDbPreferencesStore,
  createPreferencesRoutes,
} from '@agent-fabric/core/auth';
import { logAuditEvent } from '@/lib/audit/logger';
import { requireSessionOrAdminKey } from '@/lib/auth/apiKeys';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';
import { getCoreDbClient } from '@/lib/db/client';
import { runMigrations } from '@/lib/db/migrate';
import { preferencesSchema } from '@/lib/openapi';
import { errorFields, logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

async function handle(req: Request): Promise<Response> {
  await runMigrations();
  const routes = createPreferencesRoutes({
    store: createDbPreferencesStore(getCoreDbClient()),
    schema: preferencesSchema,
    // enforceCsrf below is the service's CSRF check.
    csrf: false,
    authorize: async (request, action) => {
      if (action === 'write') {
        const rejected = enforceCsrf(request);
        if (rejected) return rejected;
      }
      const auth = await requireSessionOrAdminKey(request, requireAuth);
      if (!auth.ok) return auth.response;
      // Open-dev has no user: core answers 403.
      return {
        subject: auth.user?.id,
        tenantId: auth.user?.tenantId,
        authMethod: auth.authMethod,
      };
    },
    audit: (entry) =>
      logAuditEvent({
        actor: entry.actor,
        authMethod: entry.authMethod ?? 'local',
        resource: '/api/user/preferences',
        action: 'preferences.update',
        summary: 'Updated user preferences/personalization',
        outcome: 'success',
        tenantId: entry.tenantId ?? undefined,
      }),
    onError: (err) => logger.error('User preferences failed', errorFields(err)),
  });
  return routes(req);
}

export const GET = handle;
export const PATCH = handle;

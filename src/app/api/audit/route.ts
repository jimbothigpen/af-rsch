import { createActor, createAuditRoutes } from '@agent-fabric/core/auth';
import { getAuthContext } from '@/lib/auth/session';
import { connectDb, getCoreDbClient } from '@/lib/db/client';
import { errorFields, logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

async function handle(req: Request): Promise<Response> {
  await connectDb();
  const routes = createAuditRoutes({
    client: getCoreDbClient(),
    basePath: '/api/audit',
    authenticate: async (request) => {
      const ctx = await getAuthContext(request);
      if (ctx.openDev) {
        return createActor({
          subject: 'open-dev',
          roles: ['admin'],
          authMethod: 'open_dev',
        });
      }
      if (!ctx.authenticated || !ctx.user) return null;
      return createActor({
        subject: ctx.user.id,
        roles: [ctx.user.role],
        tenantId: ctx.user.tenantId,
        authMethod: ctx.oidcEnabled ? 'oidc_session' : 'local',
      });
    },
    onError: (error, { step }) => {
      logger.error('Audit route failed', { step, ...errorFields(error) });
    },
  });
  return routes(req);
}

export const GET = handle;
export const PUT = handle;

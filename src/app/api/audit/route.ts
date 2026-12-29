import { NextRequest } from 'next/server';
import { createAuditRoutes, createActor } from '@agent-fabric/core/auth';
import { resolveTenantId } from '@agent-fabric/core/db';
import { requireSessionOrAdminKey } from '@/lib/auth/apiKeys';
import { apiError } from '@agent-fabric/core/ops';
import { requireAdmin } from '@/lib/auth/session';
import {
  connectDb,
  getCoreDbClient,
  getDbBackend,
  getPgReadDb,
} from '@/lib/db/client';

export const dynamic = 'force-dynamic';

/**
 * Core's audit routes behind this service's admin check. They are read-only:
 * any method but `GET` answers 405.
 */
async function handle(req: NextRequest): Promise<Response> {
  const auth = await requireSessionOrAdminKey(req, requireAdmin);
  if (!auth.ok) return auth.response;

  try {
    await connectDb();
    const backend = getDbBackend();
    return await createAuditRoutes({
      // PostgreSQL reads go to the replica when a read URL is set.
      client: backend === 'postgres' ? getPgReadDb() : getCoreDbClient(),
      backend,
      service: 'rsch',
      authenticate: () =>
        createActor({
          subject: auth.user?.id ?? 'open-dev',
          tenantId: resolveTenantId(auth.user),
          authMethod: auth.authMethod,
          roles: auth.user?.role
            ? [auth.user.role]
            : auth.actor.role === 'admin'
              ? ['admin']
              : [],
          scopes: auth.actor.scopes ? [...auth.actor.scopes] : undefined,
        }),
      canRead: true,
    })(req);
  } catch {
    return apiError(500, 'internal_error', 'Failed to query audit log');
  }
}

export const GET = handle;
export const PUT = handle;

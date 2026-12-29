import { NextRequest } from 'next/server';
import { createAuditRoutes, createActor } from '@agent-fabric/core/auth';
import { resolveTenantId } from '@agent-fabric/core/db';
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
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  await connectDb();
  const backend = getDbBackend();
  return createAuditRoutes({
    // PostgreSQL reads go to the replica when a read URL is set.
    client: backend === 'postgres' ? getPgReadDb() : getCoreDbClient(),
    backend,
    authenticate: () =>
      createActor({
        subject: auth.user?.id ?? 'open-dev',
        tenantId: resolveTenantId(auth.user),
      }),
    canRead: true,
  })(req);
}

export const GET = handle;
export const PUT = handle;

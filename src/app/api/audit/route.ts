import { createAuditRoutes, normalizeTenantId } from '@agent-fabric/core/auth';
import { publicError } from '@agent-fabric/core/ops';
import { requireAdmin } from '@/lib/auth/session';
import { connectDb, getCoreDbClient, getDbBackend, getPgReadDb } from '@/lib/db/client';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    await connectDb();
    const backend = getDbBackend();
    return await createAuditRoutes({
      client: backend === 'postgres' ? getPgReadDb() : getCoreDbClient(),
      backend,
      authenticate: () => ({
        subject: auth.user?.id,
        tenantId: normalizeTenantId(auth.user?.tenantId),
        roles: ['admin'],
      }),
    })(req);
  } catch (err) {
    return publicError(err);
  }
}

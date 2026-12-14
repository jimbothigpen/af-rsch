import { NextRequest, NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { requireAdmin } from '@/lib/auth/session';
import { listAuditLogs } from '@/lib/audit/logger';

export const dynamic = 'force-dynamic';

export const GET = async (req: NextRequest) => {
const auth = await requireAdmin(req);
if (!auth.ok) return auth.response;

const limitRaw = Number(req.nextUrl.searchParams.get('limit') || 100);
const limit = Number.isFinite(limitRaw) ? limitRaw : 100;

try {
const tenantFilter = normalizeTenantId(auth.user?.tenantId);
const logs = await listAuditLogs(limit, tenantFilter);
return NextResponse.json({ logs }, { status: 200 });
} catch (err) {
return NextResponse.json(
{
error: 'audit_logs_unavailable',
message: err instanceof Error ? err.message : 'Failed to read audit logs',
},
{ status: 500 },
);
}
};
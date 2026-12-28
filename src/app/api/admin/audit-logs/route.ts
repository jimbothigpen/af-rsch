import { NextRequest, NextResponse } from 'next/server';
import { resolveTenantId } from '@agent-fabric/core/db';
import { apiError } from '@agent-fabric/core/ops';
import { requireAdmin } from '@/lib/auth/session';
import { listAuditLogs } from '@/lib/audit/logger';

export const dynamic = 'force-dynamic';

export const GET = async (req: NextRequest) => {
const auth = await requireAdmin(req);
if (!auth.ok) return auth.response;

const limitRaw = Number(req.nextUrl.searchParams.get('limit') || 100);
const limit = Number.isFinite(limitRaw) ? limitRaw : 100;

try {
const tenantFilter = resolveTenantId(auth.user);
const logs = await listAuditLogs(limit, tenantFilter);
return NextResponse.json({ logs }, { status: 200 });
} catch (err) {
return apiError(500, 'audit_logs_unavailable', 'Failed to read audit logs');
}
};
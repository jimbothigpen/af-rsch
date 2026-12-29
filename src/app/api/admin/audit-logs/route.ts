import { NextRequest, NextResponse } from 'next/server';
import { paginateList } from '@agent-fabric/core/contract';
import { resolveTenantId } from '@agent-fabric/core/db';
import { apiError, isPublicError, publicError } from '@agent-fabric/core/ops';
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
const { items, nextCursor } = paginateList(logs, req.nextUrl.searchParams);
return NextResponse.json({ logs: items, items, nextCursor }, { status: 200 });
} catch (err) {
if (isPublicError(err)) return publicError(err);
return apiError(500, 'audit_logs_unavailable', 'Failed to read audit logs');
}
};
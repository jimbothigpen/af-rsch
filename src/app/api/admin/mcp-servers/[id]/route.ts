import { NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  deleteMcpClientServer,
  redactMcpServer,
  updateMcpClientServer,
} from '@/lib/mcp/client';

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const parsed = await parseJsonBody<any>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const updated = await updateMcpClientServer(
      id,
      body || {},
      normalizeTenantId(auth.user?.tenantId),
    );
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/mcp-servers/[id]',
      action: 'update',
      summary: `Updated MCP server "${id}"`,
      outcome: 'success',
      tenantId: normalizeTenantId(auth.user?.tenantId),
    });
    return NextResponse.json({ server: redactMcpServer(updated) });
  } catch (err: any) {
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/mcp-servers/[id]',
      action: 'update',
      summary: `Failed to update MCP server "${id}"`,
      outcome: 'failure',
      tenantId: normalizeTenantId(auth.user?.tenantId),
    });
    return NextResponse.json(
      { error: err?.message || 'Failed to update MCP server' },
      { status: 400 },
    );
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  try {
    await deleteMcpClientServer(id, normalizeTenantId(auth.user?.tenantId));
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/mcp-servers/[id]',
      action: 'delete',
      summary: `Deleted MCP server "${id}"`,
      outcome: 'success',
      tenantId: normalizeTenantId(auth.user?.tenantId),
    });
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/mcp-servers/[id]',
      action: 'delete',
      summary: `Failed to delete MCP server "${id}"`,
      outcome: 'failure',
      tenantId: normalizeTenantId(auth.user?.tenantId),
    });
    return NextResponse.json(
      { error: err?.message || 'Failed to delete MCP server' },
      { status: 400 },
    );
  }
}

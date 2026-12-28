import { NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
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
    return apiError(400, 'invalid_request', 'Failed to update MCP server');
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
    return apiError(400, 'invalid_request', 'Failed to delete MCP server');
  }
}

import { NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { apiError } from '@agent-fabric/core/ops';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  createMcpClientServer,
  listMcpClientServers,
  redactMcpServer,
} from '@/lib/mcp/client';

export async function GET(req: Request) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const servers = await listMcpClientServers(
    normalizeTenantId(auth.user?.tenantId),
  );
  return NextResponse.json({
    servers: servers.map(redactMcpServer),
  });
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<any>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const created = await createMcpClientServer({
      ...(body || {}),
      tenantId: normalizeTenantId(auth.user?.tenantId),
    });
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/mcp-servers',
      action: 'create',
      summary: `Created MCP server "${created.name}"`,
      outcome: 'success',
      tenantId: normalizeTenantId(auth.user?.tenantId),
    });
    return NextResponse.json(
      { server: redactMcpServer(created) },
      { status: 201 },
    );
  } catch (err: any) {
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/mcp-servers',
      action: 'create',
      summary: 'Failed to create MCP server',
      outcome: 'failure',
      tenantId: normalizeTenantId(auth.user?.tenantId),
    });
    return apiError(400, 'invalid_request', 'Failed to add MCP server');
  }
}

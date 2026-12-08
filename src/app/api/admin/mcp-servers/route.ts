import { NextResponse } from 'next/server';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  createMcpClientServer,
  listMcpClientServers,
  redactMcpServer,
} from '@/lib/mcp/client';

export async function GET(req: Request) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const servers = await listMcpClientServers();
  return NextResponse.json({
    servers: servers.map(redactMcpServer),
  });
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const created = await createMcpClientServer(body || {});
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/mcp-servers',
      action: 'create',
      summary: `Created MCP server "${created.name}"`,
      outcome: 'success',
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
    });
    return NextResponse.json(
      { error: err?.message || 'Failed to add MCP server' },
      { status: 400 },
    );
  }
}

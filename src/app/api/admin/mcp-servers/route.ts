import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/session';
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
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const created = await createMcpClientServer(body || {});
    return NextResponse.json(
      { server: redactMcpServer(created) },
      { status: 201 },
    );
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to add MCP server' },
      { status: 400 },
    );
  }
}

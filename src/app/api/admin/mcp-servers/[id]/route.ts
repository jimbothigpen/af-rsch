import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/session';
import {
  deleteMcpClientServer,
  redactMcpServer,
  updateMcpClientServer,
} from '@/lib/mcp/client';

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;
    const body = await req.json();
    const updated = await updateMcpClientServer(id, body || {});
    return NextResponse.json({ server: redactMcpServer(updated) });
  } catch (err: any) {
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
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;
    await deleteMcpClientServer(id);
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to delete MCP server' },
      { status: 400 },
    );
  }
}

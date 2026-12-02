import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/session';
import { actorFromAuth } from '@/lib/rag/service';
import { revokeOrDeleteApiKey } from '@/lib/auth/apiKeys';

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;
    const url = new URL(req.url);
    const hardDelete = url.searchParams.get('hard') === 'true';
    await revokeOrDeleteApiKey(id, actorFromAuth(auth), hardDelete);
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    const msg = err?.message || 'Failed to revoke API key';
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

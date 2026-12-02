import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/session';
import {
  actorFromAuth,
  deleteAccessibleDocument,
  getAccessibleDocument,
} from '@/lib/rag/service';

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const result = await getAccessibleDocument(id, actorFromAuth(auth));
  if (!result) {
    return NextResponse.json({ error: 'Document not found' }, { status: 404 });
  }
  return NextResponse.json(result);
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;
    await deleteAccessibleDocument(id, actorFromAuth(auth));
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    const msg = err?.message || 'Failed to delete document';
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

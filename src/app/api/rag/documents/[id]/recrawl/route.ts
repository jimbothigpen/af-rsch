import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/session';
import { actorFromAuth, recrawlDocument } from '@/lib/rag/service';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;
    const result = await recrawlDocument(id, actorFromAuth(auth));
    return NextResponse.json(result);
  } catch (err: any) {
    const msg = err?.message || 'Recrawl failed';
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : 502;
    return NextResponse.json({ error: msg }, { status });
  }
}

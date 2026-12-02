import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/session';
import { actorFromAuth, searchRag } from '@/lib/rag/service';

export async function POST(req: Request) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const query = typeof body?.query === 'string' ? body.query.trim() : '';
    if (!query) {
      return NextResponse.json({ error: 'query is required' }, { status: 400 });
    }

    const result = await searchRag(
      {
        query,
        collectionId: body?.collectionId,
        collectionSlug: body?.collectionSlug || body?.collection,
        tags: Array.isArray(body?.tags) ? body.tags : undefined,
        topK: body?.topK ? Number(body.topK) : 8,
      },
      actorFromAuth(auth),
    );
    return NextResponse.json(result);
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'RAG search failed' },
      { status: 500 },
    );
  }
}

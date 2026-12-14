import { enforceCsrf } from '@/lib/auth/session';
import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { searchRag } from '@/lib/rag/service';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rag:read']);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<any>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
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
      auth.actor,
    );
    return NextResponse.json(result);
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'RAG search failed' },
      { status: 500 },
    );
  }
}

import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { ingestUrl } from '@/lib/rag/service';

export async function POST(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['rag:write']);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!url) {
      return NextResponse.json({ error: 'url is required' }, { status: 400 });
    }
    const result = await ingestUrl(
      {
        url,
        collectionId: body?.collectionId || null,
        title: typeof body?.title === 'string' ? body.title : undefined,
        tags: Array.isArray(body?.tags) ? body.tags : undefined,
      },
      auth.actor,
    );
    return NextResponse.json(result, { status: 201 });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to crawl URL' },
      { status: 400 },
    );
  }
}

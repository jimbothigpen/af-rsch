import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { recrawlDocument } from '@/lib/rag/service';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireApiKeyOrSession(req, ['rag:write']);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;
    const result = await recrawlDocument(id, auth.actor);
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

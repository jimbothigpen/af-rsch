import { enforceCsrf } from '@/lib/auth/session';
import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import { ingestUrl } from '@/lib/rag/service';

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rag:write']);
  if (!auth.ok) return auth.response;

  const audit = (
    action: string,
    summary: string,
    outcome: 'success' | 'failure',
  ) =>
    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/rag/crawl',
      action,
      summary,
      outcome,
    });
  try {
    const body = await req.json();
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!url) {
      audit('crawl', 'Rejected crawl request (missing url)', 'failure');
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
    audit('crawl', `Crawled ${url}`, 'success');
    return NextResponse.json(result, { status: 201 });
  } catch (err: any) {
    audit('crawl', 'Failed to crawl URL', 'failure');
    return NextResponse.json(
      { error: err?.message || 'Failed to crawl URL' },
      { status: 400 },
    );
  }
}

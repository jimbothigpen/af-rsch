import { enforceCsrf } from '@/lib/auth/session';
import { apiError, isPublicError, json, publicError } from '@agent-fabric/core/ops';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import { ingestUrl } from '@/lib/rag/service';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:rag:write', 'rsch:search:read']);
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
      tenantId: auth.actor.tenantId,
    });
  const parsed = await parseJsonBody<{
    url?: unknown;
    collectionId?: string | null;
    title?: unknown;
    tags?: string[] | string;
    refreshIntervalHours?: number | string | null;
    bypassCache?: unknown;
  }>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!url) {
      audit('rag_crawl.run', 'Rejected crawl request (missing url)', 'failure');
      return apiError(400, 'invalid_request', 'url is required');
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
    audit('rag_crawl.run', `Crawled ${url}`, 'success');
    return json(result, 201);
  } catch (err: unknown) {
    audit('rag_crawl.run', 'Failed to crawl URL', 'failure');
    if (isPublicError(err)) {
      return publicError(err);
    }
    return publicError(err, { logMessage: 'Failed to crawl URL' });
  }
}

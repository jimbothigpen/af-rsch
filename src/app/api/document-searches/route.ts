import { enforceCsrf } from '@/lib/auth/session';
import { apiError, isPublicError, json, publicError } from '@agent-fabric/core/ops';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { searchRag } from '@/lib/rag/service';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:rag:read']);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<{
    query?: unknown;
    collectionId?: string | null;
    collectionSlug?: string | null;
    collection?: string | null;
    tags?: string[] | string;
    topK?: number | string;
  }>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const query = typeof body?.query === 'string' ? body.query.trim() : '';
    if (!query) {
      return apiError(400, 'invalid_request', 'query is required');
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
    return json(result);
  } catch (err: unknown) {
    if (isPublicError(err)) {
      return publicError(err);
    }
    return publicError(err, { logMessage: 'RAG search failed' });
  }
}

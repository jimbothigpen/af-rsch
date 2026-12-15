import {
  MAX_RERANK_DOC_CHARS,
  MAX_RERANK_DOCS,
  RERANK_SKIP_THRESHOLD,
  RERANK_TIMEOUT_MS,
} from '@agent-fabric/models';
import {
circuitKey,
createHttpStatusError,
getModelRolesConfig,
isCircuitOpen,
prioritizeByLlamaSlotAvailability,
recordTargetFailure,
recordTargetSuccess,
resolveGatewayEndpoint,
} from './roles';
import { getActivePipelineTrace } from '../telemetry/traceCollector';
import { safeFetchService } from '../utils/urlSecurity';

export interface RerankResult {
  index: number;
  score: number;
}

/**
 * Calls an OpenAI/vLLM/Cohere/Jina-compatible `/rerank` endpoint across the
 * configured `reranker` role fallback chain.
 * Strictly fail-open: returns `null` when disabled or all targets fail so callers
 * degrade cleanly to cosine/RRF ordering.
 */
export async function rerankDocuments(
  query: string,
  documents: string[],
  topN?: number,
): Promise<RerankResult[] | null> {
  if (!query || documents.length <= RERANK_SKIP_THRESHOLD) return null;

  const slot = getModelRolesConfig().reranker;
  if (!slot.enabled || slot.targets.length === 0) {
    return null;
  }

  const trimmedDocs = documents
    .slice(0, MAX_RERANK_DOCS)
    .map((d) => (d.length > MAX_RERANK_DOC_CHARS ? d.slice(0, MAX_RERANK_DOC_CHARS) : d));

  const healthy = slot.targets.filter(
    (t) => !isCircuitOpen(circuitKey('reranker', t)),
  );
  const candidates = await prioritizeByLlamaSlotAvailability(
    healthy.length > 0 ? healthy : slot.targets,
    (t) => resolveGatewayEndpoint(t, RERANK_TIMEOUT_MS),
  );

  for (const target of candidates) {
    const cKey = circuitKey('reranker', target);
    const endpoint = resolveGatewayEndpoint(target, RERANK_TIMEOUT_MS);
    if (!endpoint) continue;

    try {
      const res = await safeFetchService(`${endpoint.baseURL}/rerank`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...endpoint.headers,
        },
        body: JSON.stringify({
          model: endpoint.modelKey,
          query,
          documents: trimmedDocs,
          ...(topN ? { top_n: Math.min(topN, trimmedDocs.length) } : {}),
        }),
        signal: AbortSignal.timeout(endpoint.timeoutMs),
      });

      if (!res.ok) {
        throw createHttpStatusError(res);
      }

      const payload = await res.json();
      const rawResults: any[] = Array.isArray(payload?.results)
        ? payload.results
        : Array.isArray(payload?.data)
          ? payload.data
          : [];

      const parsed: RerankResult[] = rawResults
        .filter(
          (r) =>
            typeof r?.index === 'number' &&
            r.index >= 0 &&
            r.index < documents.length,
        )
        .map((r) => ({
          index: r.index,
          score: Number(r.relevance_score ?? r.score ?? 0),
        }))
        .sort((a, b) => b.score - a.score);

      if (parsed.length === 0) {
        throw new Error('Reranker returned empty results');
      }

      recordTargetSuccess(cKey);
      return topN ? parsed.slice(0, topN) : parsed;
    } catch (err) {
      recordTargetFailure(cKey, err);
      console.warn(
        `Reranker target "${target.modelKey}" failed (fail-open):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return null;
}

/**
 * Convenience helper to reorder arbitrary items by reranker score; fails open
 * to original item order (sliced to topN) when reranker is unavailable.
 */
export async function rerankItems<T>(
  query: string,
  items: T[],
  getText: (item: T) => string,
  topN?: number,
): Promise<{ items: T[]; reranked: boolean }> {
  if (items.length <= 1) {
    return { items, reranked: false };
  }

  const scores = await rerankDocuments(
    query,
    items.map(getText),
    topN,
  );

  if (!scores) {
    return {
      items: topN ? items.slice(0, topN) : items,
      reranked: false,
    };
  }

  const ordered = scores.map((s) => items[s.index]).filter(Boolean);
  getActivePipelineTrace()?.recordRerank(true);
  return { items: ordered, reranked: true };
}

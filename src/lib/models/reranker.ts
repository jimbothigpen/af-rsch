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
import { getEnvInt } from '../config/env';
import { getActivePipelineTrace } from '../telemetry/traceCollector';
import { safeFetchService } from '../utils/urlSecurity';

export interface RerankResult {
  index: number;
  score: number;
}

/** Why a wanted rerank did not happen, so callers can say the order is unranked. */
export type RerankReason = 'timeout' | 'failed' | 'circuit_open' | 'no_targets';

export interface RerankOutcome {
  results: RerankResult[] | null;
  /** Absent when reranking succeeded or was not needed (too few documents). */
  reason?: RerankReason;
}

/**
 * Wall-clock budget for one rerank call across all targets. Median/maximum on a
 * quiet server, 5 queries, 450 characters per document:
 * target A 16 documents 7628/8308 ms, 12 documents 5595/6014 ms;
 * target B 16 documents 10541/17162 ms, 12 documents 8199/8536 ms (4 queries).
 * One run had the same top 3 at 12 and 16 documents in 5 of 5 queries. A later
 * check on 5 live web searches, inferred from result positions, found different
 * top 3 in at least 2, so the default is 16 documents.
 */
export const DEFAULT_RERANK_BUDGET_MS = 17_000;

function positiveSetting(name: string, fallback: number): number {
  const value = getEnvInt(name, fallback);
  return value > 0 ? value : fallback;
}

/** Settles with `work`, or rejects when `signal` aborts, whichever is first. */
function withinSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * Calls an OpenAI/vLLM/Cohere/Jina-compatible `/rerank` endpoint across the
 * configured `reranker` role fallback chain, within one `RERANK_BUDGET_MS`
 * budget. Targets with an open circuit breaker are skipped.
 * Strictly fail-open: never throws for target failures; `results` is `null`
 * and `reason` says why, so callers degrade to cosine/RRF ordering.
 */
export async function rerankWithStatus(
  query: string,
  documents: string[],
  topN?: number,
): Promise<RerankOutcome> {
  if (!query || documents.length <= RERANK_SKIP_THRESHOLD) {
    return { results: null };
  }

  const slot = getModelRolesConfig().reranker;
  if (!slot.enabled || slot.targets.length === 0) {
    return { results: null, reason: 'no_targets' };
  }

  const deadline =
    Date.now() + positiveSetting('RERANK_BUDGET_MS', DEFAULT_RERANK_BUDGET_MS);
  const maxDocChars = positiveSetting('RERANK_MAX_DOC_CHARS', MAX_RERANK_DOC_CHARS);
  const trimmedDocs = documents
    .slice(0, positiveSetting('RERANK_MAX_DOCS', MAX_RERANK_DOCS))
    .map((d) => (d.length > maxDocChars ? d.slice(0, maxDocChars) : d));

  const healthy = slot.targets.filter(
    (t) => !isCircuitOpen(circuitKey('reranker', t)),
  );
  if (healthy.length === 0) {
    return { results: null, reason: 'circuit_open' };
  }
  const candidates = await prioritizeByLlamaSlotAvailability(
    healthy,
    (t) => resolveGatewayEndpoint(t, RERANK_TIMEOUT_MS),
  );

  let attempted = false;
  let timedOut = false;

  for (const target of candidates) {
    const cKey = circuitKey('reranker', target);
    const endpoint = resolveGatewayEndpoint(target, RERANK_TIMEOUT_MS);
    if (!endpoint) continue;

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      timedOut = true;
      break;
    }
    attempted = true;
    const signal = AbortSignal.timeout(Math.min(remainingMs, endpoint.timeoutMs));

    try {
      // The race also bounds the parts of the request that ignore the signal.
      const payload = await withinSignal(
        (async () => {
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
            signal,
          });

          if (!res.ok) {
            throw createHttpStatusError(res);
          }

          return res.json();
        })(),
        signal,
      );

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
      return { results: topN ? parsed.slice(0, topN) : parsed };
    } catch (err) {
      if (signal.aborted) timedOut = true;
      recordTargetFailure(cKey, err);
      console.warn(
        `Reranker target "${target.modelKey}" failed (fail-open):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  const reason: RerankReason = timedOut
    ? 'timeout'
    : attempted
      ? 'failed'
      : 'no_targets';
  return { results: null, reason };
}

/** `rerankWithStatus` for callers that only need the scores. */
export async function rerankDocuments(
  query: string,
  documents: string[],
  topN?: number,
): Promise<RerankResult[] | null> {
  return (await rerankWithStatus(query, documents, topN)).results;
}

/**
 * Convenience helper to reorder arbitrary items by reranker score; fails open
 * to original item order (sliced to topN) when reranker is unavailable.
 * The document limit decides what is scored, never what is returned: scored
 * items come first, then unscored ones in their old order, then `topN` applies.
 */
export async function rerankItems<T>(
  query: string,
  items: T[],
  getText: (item: T) => string,
  topN?: number,
): Promise<{ items: T[]; reranked: boolean; reason?: RerankReason }> {
  if (items.length <= 1) {
    return { items, reranked: false };
  }

  const { results: scores, reason } = await rerankWithStatus(
    query,
    items.map(getText),
    topN,
  );

  if (!scores) {
    if (reason) getActivePipelineTrace()?.recordRerankSkip(reason);
    return {
      items: topN ? items.slice(0, topN) : items,
      reranked: false,
      ...(reason ? { reason } : {}),
    };
  }

  const scored = new Set(
    scores.map((s) => s.index).filter((i) => i < items.length),
  );
  const ordered = [
    ...Array.from(scored, (i) => items[i]),
    ...items.filter((_, i) => !scored.has(i)),
  ];
  getActivePipelineTrace()?.recordRerank(true);
  return { items: topN ? ordered.slice(0, topN) : ordered, reranked: true };
}

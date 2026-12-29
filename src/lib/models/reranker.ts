import {
  MAX_RERANK_DOC_CHARS,
  MAX_RERANK_DOCS,
  RERANK_SKIP_THRESHOLD,
  RERANK_TIMEOUT_MS,
  RerankerClient,
} from '@agent-fabric/models';
import {
circuitKey,
createHttpStatusError,
getModelRolesConfig,
isCircuitOpen,
recordTargetFailure,
recordTargetSuccess,
recordTargetTimeout,
resolveGatewayEndpoint,
type ResolvedGatewayEndpoint,
type RoleTarget,
} from './roles';
import { getEnvInt } from '../config/env';
import { errorFields, logger } from '../logger';
import { getActivePipelineTrace } from '../telemetry/traceCollector';
import { safeFetchService } from '../utils/urlSecurity';

export interface RerankResult {
  index: number;
  score: number;
}

/** Why a wanted rerank did not happen, so callers can say the order is unranked. */
export type RerankReason =
  | 'timeout'
  | 'failed'
  | 'busy'
  | 'circuit_open'
  | 'no_targets';

export interface RerankOutcome {
  results: RerankResult[] | null;
  /** Absent when reranking succeeded or was not needed (too few documents). */
  reason?: RerankReason;
}

/**
 * Two limits. `AF_RSCH_RERANK_BUDGET_MS` bounds one request to one target, counted from
 * the start of that request (a shorter `timeoutMs` on the target still applies).
 * `AF_RSCH_RERANK_TOTAL_MS` bounds the caller, including the wait for a free target.
 * Median/maximum on a quiet server, 5 queries, 450 characters per document:
 * target A 16 documents 7628/8308 ms, 12 documents 5595/6014 ms;
 * target B 16 documents 10541/17162 ms, 12 documents 8199/8536 ms (4 queries).
 * 20000 ms is above the slowest of these; 45000 ms lets 4 calls at once finish
 * one after another at target B's median (42164 ms).
 * One run had the same top 3 at 12 and 16 documents in 5 of 5 queries. A later
 * check on 5 live web searches, inferred from result positions, found different
 * top 3 in at least 2, so the default is 16 documents.
 */
export const DEFAULT_RERANK_BUDGET_MS = 20_000;
export const DEFAULT_RERANK_TOTAL_MS = 45_000;

/**
 * The HTTP transport has its own 15000 ms default. It is set this far beyond
 * the target's limit, so that the limit above is the one that fires.
 */
const TRANSPORT_GRACE_MS = 1_000;

function positiveSetting(name: string, fallback: number): number {
  const value = getEnvInt(name, fallback);
  return value > 0 ? value : fallback;
}

interface Candidate {
  key: string;
  target: RoleTarget;
  endpoint: ResolvedGatewayEndpoint;
}

interface Request {
  query: string;
  documents: string[];
  topN?: number;
  budgetMs: number;
  totalMs: number;
  maxDocs: number;
  maxDocChars: number;
}

interface Attempt {
  results: RerankResult[] | null;
  reason?: 'timeout' | 'failed' | 'busy' | 'circuit_open';
}

/** The indexes the target scored; core's result also lists unscored documents. */
async function scoredIndexes(res: Response): Promise<Set<number>> {
  const payload = (await res.json().catch(() => null)) as {
    results?: Array<{
      index?: number;
      relevance_score?: number;
      score?: number;
    }>;
  } | null;
  const entries = Array.isArray(payload?.results) ? payload.results : [];
  return new Set(
    entries
      .filter((e) => Number.isFinite(e?.relevance_score ?? e?.score))
      .map((e) => e.index)
      .filter((idx): idx is number => typeof idx === 'number'),
  );
}

/**
 * One target through core's `RerankerClient`, which holds the queue (one request
 * per target in this process), the per-request limit and the caller's total.
 * The circuit breaker is kept here, set before core frees the target.
 */
async function attempt(
  { target, endpoint, key }: Candidate,
  request: Request,
  cancel: AbortSignal,
): Promise<Attempt> {
  const limitMs = Math.min(request.budgetMs, endpoint.timeoutMs);
  let skipped = false;
  let timedOut = false;
  let recorded = false;
  let scored = new Set<number>();
  const fail = (err: unknown) => {
    recorded = true;
    if (timedOut) recordTargetTimeout(key);
    else recordTargetFailure(key, err);
    logger.warn('reranker target failed (fail-open)', {
      modelKey: target.modelKey,
      ...errorFields(err),
    });
  };

  const client = new RerankerClient({
    targets: [
      {
        baseUrl: endpoint.baseURL,
        model: endpoint.modelKey,
        headers: endpoint.headers,
        maxConcurrent: 1,
        budgetMs: limitMs,
      },
    ],
    timeoutMs: limitMs,
    totalMs: request.totalMs,
    maxDocs: request.maxDocs,
    maxDocChars: request.maxDocChars,
    skipThreshold: RERANK_SKIP_THRESHOLD,
    fetch: async (url, init) => {
      // The target may have been cooled while this call waited for it.
      if (isCircuitOpen(key)) {
        skipped = true;
        throw new Error('circuit open');
      }
      const signal = init!.signal!;
      // Core's own limit, as opposed to the winner or the total cutting it short.
      const onAbort = () => {
        if (!String(signal.reason?.message).includes('timed out')) return;
        timedOut = true;
        fail(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await safeFetchService(String(url), {
          method: 'POST',
          headers: init!.headers as Record<string, string>,
          body: init!.body as string,
          signal,
          timeoutMs: limitMs + TRANSPORT_GRACE_MS,
        });
        if (!res.ok) fail(createHttpStatusError(res));
        else scored = await scoredIndexes(res.clone());
        return res;
      } catch (err) {
        if (!signal.aborted) fail(err);
        throw err;
      }
    },
  });

  const out = await client.rerank(
    { query: request.query, documents: request.documents, topN: request.topN },
    { signal: cancel },
  );

  if (!out.failOpen) {
    recordTargetSuccess(key);
    return {
      results: out.results
        .filter((r) => scored.has(r.index))
        .map((r) => ({ index: r.index, score: r.score })),
    };
  }
  if (skipped) return { results: null, reason: 'circuit_open' };
  if (out.reason === 'busy') return { results: null, reason: 'busy' };
  if (out.reason === 'aborted') return { results: null };
  // An answer core could not read; everything else was recorded above.
  if (!recorded) fail(new Error(out.reason));
  return { results: null, reason: timedOut ? 'timeout' : 'failed' };
}

/**
 * Asks all targets at once and takes the first answer; the others are aborted,
 * which also takes them out of core's waiting line.
 */
async function firstAnswer(
  candidates: Candidate[],
  request: Request,
): Promise<RerankOutcome> {
  const cancel = new AbortController();
  const reasons: Attempt['reason'][] = [];
  try {
    const results = await Promise.any(
      candidates.map(async (candidate) => {
        const out = await attempt(candidate, request, cancel.signal);
        if (out.results) return out.results;
        reasons.push(out.reason);
        throw new Error(out.reason);
      }),
    );
    return { results };
  } catch {
    const reason = (['busy', 'timeout', 'failed'] as const).find((r) =>
      reasons.includes(r),
    );
    return { results: null, reason: reason ?? 'circuit_open' };
  } finally {
    cancel.abort();
  }
}

/**
 * Calls an OpenAI/vLLM/Cohere/Jina-compatible `/rerank` endpoint on the targets
 * of the `reranker` role. Each target takes one request at a time in this
 * process and further calls wait in line. A call asks every free target at
 * once and takes the first answer. Targets with an open circuit breaker are
 * skipped. A timeout cools a target 5 s, doubling per timeout in a row up to
 * 180 s; other failures cool it as `recordTargetFailure` decides.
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

  const healthy = slot.targets.filter(
    (t) => !isCircuitOpen(circuitKey('reranker', t)),
  );
  if (healthy.length === 0) {
    return { results: null, reason: 'circuit_open' };
  }
  const candidates = new Map<string, Candidate>();
  for (const target of healthy) {
    const endpoint = resolveGatewayEndpoint(target, RERANK_TIMEOUT_MS);
    const key = circuitKey('reranker', target);
    if (endpoint) candidates.set(key, { key, target, endpoint });
  }
  if (candidates.size === 0) {
    return { results: null, reason: 'no_targets' };
  }

  const maxDocs = positiveSetting('AF_RSCH_RERANK_MAX_DOCS', MAX_RERANK_DOCS);
  const sent = Math.min(documents.length, maxDocs);
  return firstAnswer([...candidates.values()], {
    query,
    documents,
    topN: topN ? Math.min(topN, sent) : undefined,
    budgetMs: positiveSetting('AF_RSCH_RERANK_BUDGET_MS', DEFAULT_RERANK_BUDGET_MS),
    totalMs: positiveSetting('AF_RSCH_RERANK_TOTAL_MS', DEFAULT_RERANK_TOTAL_MS),
    maxDocs,
    maxDocChars: positiveSetting('AF_RSCH_RERANK_MAX_DOC_CHARS', MAX_RERANK_DOC_CHARS),
  });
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
    ...Array.from(scored).flatMap((i) => items.slice(i, i + 1)),
    ...items.filter((_, i) => !scored.has(i)),
  ];
  getActivePipelineTrace()?.recordRerank(true);
  return { items: topN ? ordered.slice(0, topN) : ordered, reranked: true };
}

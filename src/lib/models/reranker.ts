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
recordTargetFailure,
recordTargetSuccess,
recordTargetTimeout,
resolveGatewayEndpoint,
type ResolvedGatewayEndpoint,
type RoleTarget,
} from './roles';
import { getEnvInt } from '../config/env';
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
 * Two limits. `RERANK_BUDGET_MS` bounds one request to one target, counted from
 * the start of that request (a shorter `timeoutMs` on the target still applies).
 * `RERANK_TOTAL_MS` bounds the caller, including the wait for a free target.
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

/** No request is started with less of the caller's total left than this. */
const MIN_START_MS = 10;

function positiveSetting(name: string, fallback: number): number {
  const value = getEnvInt(name, fallback);
  return value > 0 ? value : fallback;
}

/** Settles with `work`, or rejects when `signal` aborts, whichever is first. */
function withinSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

interface Candidate {
  key: string;
  target: RoleTarget;
  endpoint: ResolvedGatewayEndpoint;
}

interface Waiter {
  keys: string[];
  grant: (keys: string[]) => void;
}

/** Targets with a rerank request open in this process. */
const busyTargets = new Set<string>();
/** Calls waiting for a target, oldest first. */
const line: Waiter[] = [];

/**
 * Gives each waiting call, in order, every free target it can use. A call whose
 * targets have all been cooled meanwhile leaves the line with none.
 */
function serveLine(): void {
  for (let i = 0; i < line.length; ) {
    const waiter = line[i];
    const usable = waiter.keys.filter((key) => !isCircuitOpen(key));
    const free = usable.filter((key) => !busyTargets.has(key));
    if (usable.length > 0 && free.length === 0) {
      i++;
      continue;
    }
    line.splice(i, 1);
    for (const key of free) busyTargets.add(key);
    waiter.grant(free);
  }
}

/** Waits in line for targets; `null` when the caller's total ran out first. */
function waitForTargets(keys: string[], total: AbortSignal): Promise<string[] | null> {
  if (total.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const giveUp = () => {
      line.splice(line.indexOf(waiter), 1);
      resolve(null);
    };
    const waiter: Waiter = {
      keys,
      grant: (granted) => {
        total.removeEventListener('abort', giveUp);
        resolve(granted);
      },
    };
    total.addEventListener('abort', giveUp, { once: true });
    line.push(waiter);
    serveLine();
  });
}

interface Request {
  query: string;
  documents: string[];
  documentCount: number;
  topN?: number;
  budgetMs: number;
  total: AbortSignal;
}

/** One request to one target. `cancel` aborts when another target has answered. */
async function attempt(
  { target, endpoint, key }: Candidate,
  request: Request,
  cancel: AbortSignal,
  onTimeout: () => void,
): Promise<RerankResult[]> {
  const limitMs = Math.min(request.budgetMs, endpoint.timeoutMs);
  const ownLimit = AbortSignal.timeout(limitMs);
  const signal = AbortSignal.any([ownLimit, cancel, request.total]);
  const { query, documents, topN } = request;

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
            documents,
            ...(topN ? { top_n: Math.min(topN, documents.length) } : {}),
          }),
          signal,
          timeoutMs: limitMs + TRANSPORT_GRACE_MS,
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
          r.index < request.documentCount,
      )
      .map((r) => ({
        index: r.index,
        score: Number(r.relevance_score ?? r.score ?? 0),
      }))
      .sort((a, b) => b.score - a.score);

    if (parsed.length === 0) {
      throw new Error('Reranker returned empty results');
    }

    recordTargetSuccess(key);
    return parsed;
  } catch (err) {
    // Cut short by another target's answer or by the caller's total, before
    // this target had its full limit: says nothing about the target.
    if (!ownLimit.aborted && (cancel.aborted || request.total.aborted)) throw err;
    if (ownLimit.aborted) {
      onTimeout();
      recordTargetTimeout(key);
    } else {
      recordTargetFailure(key, err);
    }
    console.warn(
      `Reranker target "${target.modelKey}" failed (fail-open):`,
      err instanceof Error ? err.message : err,
    );
    throw err;
  }
}

/**
 * Asks the granted targets at once and takes the first answer; the others are
 * aborted. Frees each target as its request ends. `null` when none answered.
 */
async function firstAnswer(
  candidates: Candidate[],
  request: Request,
  onTimeout: () => void,
): Promise<RerankResult[] | null> {
  const cancel = new AbortController();
  const held = new Set(candidates.map((c) => c.key));
  const free = (key: string) => {
    if (held.delete(key)) busyTargets.delete(key);
  };
  try {
    return await Promise.any(
      candidates.map((candidate) =>
        attempt(candidate, request, cancel.signal, onTimeout).catch((err) => {
          if (!cancel.signal.aborted && !request.total.aborted) {
            free(candidate.key);
            serveLine();
          }
          throw err;
        }),
      ),
    );
  } catch {
    return null;
  } finally {
    // Free every target before serving, so the next call can ask them all.
    cancel.abort();
    for (const key of [...held]) free(key);
    serveLine();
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

  const budgetMs = positiveSetting('RERANK_BUDGET_MS', DEFAULT_RERANK_BUDGET_MS);
  const totalMs = positiveSetting('RERANK_TOTAL_MS', DEFAULT_RERANK_TOTAL_MS);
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
  const untried = new Map<string, Candidate>();
  for (const target of healthy) {
    const endpoint = resolveGatewayEndpoint(target, RERANK_TIMEOUT_MS);
    const key = circuitKey('reranker', target);
    if (endpoint) untried.set(key, { key, target, endpoint });
  }
  if (untried.size === 0) {
    return { results: null, reason: 'no_targets' };
  }

  const deadline = Date.now() + totalMs;
  const total = new AbortController();
  const totalTimer = setTimeout(() => total.abort(), totalMs);
  const request: Request = {
    query,
    documents: trimmedDocs,
    documentCount: documents.length,
    topN,
    budgetMs,
    total: total.signal,
  };

  let attempted = false;
  let timedOut = false;

  try {
    while (untried.size > 0) {
      const granted = await waitForTargets([...untried.keys()], total.signal);
      if (!granted || granted.length === 0) break;
      if (deadline - Date.now() < MIN_START_MS) {
        for (const key of granted) busyTargets.delete(key);
        total.abort();
        serveLine();
        break;
      }
      attempted = true;
      const candidates = granted.map((key) => untried.get(key)!);
      for (const key of granted) untried.delete(key);
      const parsed = await firstAnswer(candidates, request, () => {
        timedOut = true;
      });
      if (parsed) {
        return { results: topN ? parsed.slice(0, topN) : parsed };
      }
    }
  } finally {
    clearTimeout(totalTimer);
  }

  const reason: RerankReason = total.signal.aborted
    ? 'busy'
    : timedOut
      ? 'timeout'
      : attempted
        ? 'failed'
        : 'circuit_open';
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

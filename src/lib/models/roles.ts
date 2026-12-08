import configManager from '../config';
import {
  CooldownTracker,
  getErrorStatus,
  getRetryAfterMs,
  isSaturationStatus,
  parseRetryAfter as coreParseRetryAfter,
} from '@agent-fabric/core/ai';
import { getEnvOrFile } from '../config/env';
import { getConfiguredModelProviders } from '../config/serverRegistry';
import { normalizeBaseURL, parseCustomHeaders } from './providers/openai';
import BaseLLM from './base/llm';
import OpenAILLM from './providers/openai/openaiLLM';
import ModelRegistry from './registry';
import FallbackLLM from './fallbackLLM';

export type ModelRoleName =
  | 'writerQuality'
  | 'writerBalanced'
  | 'writerSpeed'
  | 'researcher'
  | 'extractor'
  | 'classifier'
  | 'utility'
  | 'deepPlanner'
  | 'deepSubagent'
  | 'deepVerifier'
  | 'embedding'
  | 'reranker'
  | 'ocr'
  | 'stt'
  | 'audioUnderstanding'
  | 'tts'
  | 'piiGuard';

export type RoleCategory =
  | 'core'
  | 'deep'
  | 'retrieval'
  | 'vision'
  | 'audio'
  | 'privacy';

export interface RoleTarget {
  providerId?: string;
  modelKey: string;
  timeoutMs?: number;
}

export interface RoleSlotConfig {
  enabled: boolean;
  targets: RoleTarget[];
  failOpen: boolean;
}

export type ModelRolesConfig = Record<ModelRoleName, RoleSlotConfig>;

export interface RoleDefinition {
  key: ModelRoleName;
  name: string;
  category: RoleCategory;
  env: string;
  description: string;
  defaultFailOpen: boolean;
  placeholder: string;
}

export const ROLE_DEFINITIONS: RoleDefinition[] = [
  {
    key: 'writerQuality',
    name: 'Writer (Quality Mode)',
    category: 'core',
    env: 'AF_RSCH_ROLE_WRITER_QUALITY',
    description: 'Primary synthesis model for Quality mode and complex reasoning.',
    defaultFailOpen: true,
    placeholder: 'large-local, medium-local',
  },
  {
    key: 'writerBalanced',
    name: 'Writer (Balanced Mode)',
    category: 'core',
    env: 'AF_RSCH_ROLE_WRITER_BALANCED',
    description: 'Primary synthesis model for Balanced mode.',
    defaultFailOpen: true,
    placeholder: 'medium-local, small-local',
  },
  {
    key: 'writerSpeed',
    name: 'Writer (Fast Mode)',
    category: 'core',
    env: 'AF_RSCH_ROLE_WRITER_SPEED',
    description: 'Fast synthesis model for Fast mode (also accepts AF_RSCH_ROLE_WRITER_FAST).',
    defaultFailOpen: true,
    placeholder: 'small-local, tiny-local',
  },
  {
    key: 'researcher',
    name: 'Researcher Agent Planner',
    category: 'core',
    env: 'AF_RSCH_ROLE_RESEARCHER',
    description: 'Tool-calling planner for multi-step research iterations.',
    defaultFailOpen: true,
    placeholder: 'medium-local, small-local',
  },
  {
    key: 'extractor',
    name: 'Chunk Fact Extractor',
    category: 'core',
    env: 'AF_RSCH_ROLE_EXTRACTOR',
    description: 'Distills scraped web chunks in parallel.',
    defaultFailOpen: true,
    placeholder: 'small-local, tiny-local',
  },
  {
    key: 'classifier',
    name: 'Classifier & URL Picker (System-1)',
    category: 'core',
    env: 'AF_RSCH_ROLE_CLASSIFIER',
    description: 'Structured intent classification and candidate URL selection.',
    defaultFailOpen: true,
    placeholder: 'decision-local, tiny-local',
  },
  {
    key: 'utility',
    name: 'Fast Utility Model',
    category: 'core',
    env: 'AF_RSCH_ROLE_UTILITY',
    description: 'Follow-up suggestions, media search queries, and widget extraction.',
    defaultFailOpen: true,
    placeholder: 'tiny-local, small-local',
  },
  {
    key: 'deepPlanner',
    name: 'Deep Research Planner',
    category: 'deep',
    env: 'AF_RSCH_ROLE_DEEP_PLANNER',
    description:
      'Lead orchestrator for task decomposition, async subagent dispatch, and gap analysis. Falls back to Writer (Balanced) -> Researcher.',
    defaultFailOpen: true,
    placeholder: 'medium-local, small-local',
  },
  {
    key: 'deepSubagent',
    name: 'Deep Research Subagent',
    category: 'deep',
    env: 'AF_RSCH_ROLE_DEEP_SUBAGENT',
    description:
      'Tool-calling leaf researcher for parallel subagent loops (web, academic, scrape, KB/MCP). Falls back to Researcher -> Extractor.',
    defaultFailOpen: true,
    placeholder: 'small-local, medium-local',
  },
  {
    key: 'deepVerifier',
    name: 'Deep Research Fact Verifier',
    category: 'deep',
    env: 'AF_RSCH_ROLE_DEEP_VERIFIER',
    description:
      'Cross-checks claims, spots contradictions, and verifies citations before final synthesis. Falls back to Writer (Balanced) -> Researcher.',
    defaultFailOpen: true,
    placeholder: 'medium-local, small-local',
  },
  {
    key: 'embedding',
    name: 'Embedding Model',
    category: 'retrieval',
    env: 'AF_RSCH_ROLE_EMBEDDING',
    description: 'Default vector embedding model for web snippets and RAG.',
    defaultFailOpen: true,
    placeholder: 'embedding-local',
  },
  {
    key: 'reranker',
    name: 'Cross-Encoder Reranker',
    category: 'retrieval',
    env: 'AF_RSCH_ROLE_RERANKER',
    description: 'Reranks retrieved web snippets, chunks, and documents via /v1/rerank.',
    defaultFailOpen: true,
    placeholder: 'reranker-local',
  },
  {
    key: 'ocr',
    name: 'OCR / Document Vision',
    category: 'vision',
    env: 'AF_RSCH_ROLE_OCR',
    description: 'Extracts text from uploaded images and scanned PDFs.',
    defaultFailOpen: true,
    placeholder: 'ocr-local, medium-local',
  },
  {
    key: 'stt',
    name: 'Speech-to-Text (STT)',
    category: 'audio',
    env: 'AF_RSCH_ROLE_STT',
    description: 'Voice search input and audio upload transcription via /v1/audio/transcriptions.',
    defaultFailOpen: true,
    placeholder: 'stt-local',
  },
  {
    key: 'audioUnderstanding',
    name: 'Audio Understanding / STT Fallback',
    category: 'audio',
    env: 'AF_RSCH_ROLE_AUDIO',
    description: 'Audio understanding and fallback transcription.',
    defaultFailOpen: true,
    placeholder: 'audio-local',
  },
  {
    key: 'tts',
    name: 'Text-to-Speech (TTS)',
    category: 'audio',
    env: 'AF_RSCH_ROLE_TTS',
    description: 'Server-side neural TTS via /v1/audio/speech (falls back to browser speech).',
    defaultFailOpen: true,
    placeholder: 'tts-local',
  },
  {
    key: 'piiGuard',
    name: 'PII Privacy Firewall',
    category: 'privacy',
    env: 'AF_RSCH_ROLE_PII_GUARD',
    description: 'Masks PII from outbound web search queries before calling SearXNG (fails open by default).',
    defaultFailOpen: true,
    placeholder: 'pii-tracer-local',
  },
];

export function parseRoleTargetsEnv(raw?: string): RoleTarget[] {
  if (!raw || raw.trim() === '') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      // Optional syntax: providerId::modelKey
      const sep = entry.indexOf('::');
      if (sep > 0) {
        return {
          providerId: entry.slice(0, sep).trim(),
          modelKey: entry.slice(sep + 2).trim(),
        };
      }
      return { modelKey: entry };
    })
    .filter((t) => t.modelKey.length > 0);
}

export function getModelRolesConfig(): ModelRolesConfig {
  const saved = (configManager.getConfig('modelRoles', {}) || {}) as Partial<
    Record<ModelRoleName, Partial<RoleSlotConfig>>
  >;

  const result = {} as ModelRolesConfig;

  for (const def of ROLE_DEFINITIONS) {
    const savedSlot = saved[def.key];
    const envRaw =
      getEnvOrFile(def.env) ??
      (def.key === 'writerSpeed' ? getEnvOrFile('AF_RSCH_ROLE_WRITER_FAST') : undefined);
    const envTargets = parseRoleTargetsEnv(envRaw);

    const targets =
      savedSlot?.targets && savedSlot.targets.length > 0
        ? savedSlot.targets
        : envTargets;

    const enabled =
      typeof savedSlot?.enabled === 'boolean'
        ? savedSlot.enabled
        : envTargets.length > 0;

    const failOpen =
      typeof savedSlot?.failOpen === 'boolean'
        ? savedSlot.failOpen
        : def.defaultFailOpen;

    result[def.key] = {
      enabled,
      targets,
      failOpen,
    };
  }

  return result;
}

export function saveModelRolesConfig(
  incoming: Partial<Record<ModelRoleName, Partial<RoleSlotConfig>>>,
): ModelRolesConfig {
  const current = getModelRolesConfig();
  const next = { ...current };

  for (const def of ROLE_DEFINITIONS) {
    const patch = incoming[def.key];
    if (!patch) continue;
    next[def.key] = {
      enabled:
        typeof patch.enabled === 'boolean'
          ? patch.enabled
          : current[def.key].enabled,
      targets: Array.isArray(patch.targets)
        ? patch.targets.filter((t) => t && t.modelKey?.trim())
        : current[def.key].targets,
      failOpen:
        typeof patch.failOpen === 'boolean'
          ? patch.failOpen
          : current[def.key].failOpen,
    };
  }

  configManager.updateConfig('modelRoles', next);
  return getModelRolesConfig();
}

// Simple per-target in-process circuit breaker, backed by the shared
// @agent-fabric/core CooldownTracker:
// - Hard failures (timeout, connection refused, 500/404/401): 180s cooldown
// - Transient busy/rate-limit (503/429): honors Retry-After (clamped), else 5s
const CIRCUIT_COOLDOWN_MS = 180_000;
const TRANSIENT_BUSY_COOLDOWN_MS = 5_000;
const circuitOpenUntil = new Map<string, number>();
const cooldownTrackers = new Map<string, CooldownTracker>();

function cooldownTrackerFor(key: string): CooldownTracker {
let tracker = cooldownTrackers.get(key);
if (!tracker) {
tracker = new CooldownTracker();
cooldownTrackers.set(key, tracker);
}
return tracker;
}

export function circuitKey(role: string, target: RoleTarget): string {
return `${role}:${target.providerId || 'default'}:${target.modelKey}`;
}

export function isCircuitOpen(key: string): boolean {
const until = circuitOpenUntil.get(key);
if (!until) return false;
if (Date.now() >= until) {
circuitOpenUntil.delete(key);
return false;
}
return true;
}

export function parseRetryAfterMs(value?: string | null): number | null {
if (!value) return null;
const parsed = coreParseRetryAfter(value);
if (parsed === undefined) return null;
return Math.min(CIRCUIT_COOLDOWN_MS, Math.max(500, parsed));
}

export function createHttpStatusError(res: Response): Error & {
status: number;
retryAfterMs?: number;
} {
const err = new Error(`HTTP ${res.status}`) as Error & {
status: number;
retryAfterMs?: number;
};
err.status = res.status;
const ra = parseRetryAfterMs(res.headers.get('retry-after'));
if (ra !== null) {
err.retryAfterMs = ra;
}
return err;
}

export function extractCooldownMsFromError(err: unknown): number {
if (typeof err === 'number' && Number.isFinite(err) && err >= 0) {
return Math.min(CIRCUIT_COOLDOWN_MS, err);
}
if (err && typeof err === 'object') {
const retryAfterMs = getRetryAfterMs(err);
if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)) {
return Math.min(CIRCUIT_COOLDOWN_MS, Math.max(500, retryAfterMs));
}
if (isSaturationStatus(getErrorStatus(err))) {
return TRANSIENT_BUSY_COOLDOWN_MS;
}
const msg =
typeof (err as { message?: unknown }).message === 'string'
? String((err as { message?: unknown }).message)
: '';
if (/\b(503|429)\b/.test(msg)) {
return TRANSIENT_BUSY_COOLDOWN_MS;
}
}
return CIRCUIT_COOLDOWN_MS;
}

export function recordTargetFailure(key: string, errOrCooldownMs?: unknown): number {
const status =
typeof errOrCooldownMs === 'object' && errOrCooldownMs !== null
? getErrorStatus(errOrCooldownMs)
: undefined;

if (typeof errOrCooldownMs !== 'number' && isSaturationStatus(status)) {
const retryAfterMs = getRetryAfterMs(errOrCooldownMs);
const decision = cooldownTrackerFor(key).recordFailure(
status as number,
retryAfterMs,
);
const cooldownMs = decision?.cooldownMs ?? TRANSIENT_BUSY_COOLDOWN_MS;
circuitOpenUntil.set(key, Date.now() + cooldownMs);
return cooldownMs;
}

const cooldownMs =
errOrCooldownMs !== undefined
? extractCooldownMsFromError(errOrCooldownMs)
: CIRCUIT_COOLDOWN_MS;
circuitOpenUntil.set(key, Date.now() + cooldownMs);
return cooldownMs;
}

export function recordTargetSuccess(key: string): void {
cooldownTrackerFor(key).recordSuccess();
circuitOpenUntil.delete(key);
}

export function resetCircuitBreakers(): void {
circuitOpenUntil.clear();
cooldownTrackers.clear();
}

// Origins known NOT to support llama-server's GET /slots?model=<id> endpoint
// (e.g. OpenAI-compatible proxies, FastFlowLM, cloud APIs) are cached for 10 minutes so we pay 0ms on them.
const NO_SLOTS_CACHE_MS = 10 * 60_000;
const noSlotsOriginUntil = new Map<string, number>();

export interface LlamaSlotLoad {
  total: number;
  busy: number;
  free: number;
}

/**
 * Fast (~2-15ms) live slot-load probe for llama-server (`af-engn`) backends.
 * Returns `{ total, busy, free }` when the server exposes `/slots?model=<id>`,
 * or `null` for non-llama servers (cached for 10 min so 0ms overhead), sleeping
 * models (250ms timeout), or errors.
 */
export async function probeLlamaSlotLoad(
  baseURL: string,
  modelKey: string,
  headers?: Record<string, string>,
): Promise<LlamaSlotLoad | null> {
  const origin = baseURL.replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
  if (!origin) return null;

  const skipUntil = noSlotsOriginUntil.get(origin);
  if (skipUntil && Date.now() < skipUntil) {
    return null;
  }

  try {
    const url = `${origin}/slots?model=${encodeURIComponent(modelKey)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: headers || {},
      signal: AbortSignal.timeout(250),
    });

    if (res.status === 404 || res.status === 401 || res.status === 403 || res.status === 405) {
      noSlotsOriginUntil.set(origin, Date.now() + NO_SLOTS_CACHE_MS);
      return null;
    }
    if (!res.ok) {
      return null;
    }

    const slots = await res.json();
    if (!Array.isArray(slots) || slots.length === 0) {
      noSlotsOriginUntil.set(origin, Date.now() + NO_SLOTS_CACHE_MS);
      return null;
    }

    const busy = slots.filter((s: any) => s && s.is_processing === true).length;
    const total = slots.length;
    return { total, busy, free: Math.max(0, total - busy) };
  } catch {
    // Timeout (e.g., sleeping standby model) or network hiccup: fail open
    return null;
  }
}

/**
 * Least-busy / idle-first spreading + busy-overflow across direct `llama-server` nodes:
 * - Probes primary #1 first. If completely idle (`busy === 0`), returns immediately
 *   without probing further candidates (zero extra latency, never wakes standby nodes).
 * - If #1 is already serving a request (`busy > 0`), checks subsequent direct llama-server
 *   candidates to spread concurrent load onto an idle GPU (`busy === 0`) so each request
 *   gets full single-stream VRAM bandwidth rather than halving tokens/sec on one GPU.
 * - Saturated nodes (`free === 0`) are deferred behind available fallbacks (without
 *   tripping their 180s circuit breaker).
 */
export async function prioritizeByLlamaSlotAvailability<T>(
  candidates: T[],
  getProbeInfo: (candidate: T) => { baseURL: string; modelKey: string; headers?: Record<string, string> } | null,
): Promise<T[]> {
  if (candidates.length <= 1) return candidates;

  const firstInfo = getProbeInfo(candidates[0]);
  if (!firstInfo) return candidates;

  const firstLoad = await probeLlamaSlotLoad(
    firstInfo.baseURL,
    firstInfo.modelKey,
    firstInfo.headers,
  );
  // Non-llama backend, error, or completely idle primary: keep original order immediately
  if (!firstLoad || firstLoad.busy === 0) {
    return candidates;
  }

  // Primary has active work (busy > 0): inspect subsequent direct llama-server candidates
  // to prefer an idle node (busy === 0) or least-busy node with free slots.
  type Probed = { candidate: T; idx: number; load: LlamaSlotLoad | null; baseURL?: string; modelKey?: string };
  const probed: Probed[] = [
    {
      candidate: candidates[0],
      idx: 0,
      load: firstLoad,
      baseURL: firstInfo.baseURL,
      modelKey: firstInfo.modelKey,
    },
  ];
  const tailNonLlama: T[] = [];

  for (let i = 1; i < candidates.length; i++) {
    const cand = candidates[i];
    const info = getProbeInfo(cand);
    if (!info) {
      tailNonLlama.push(cand);
      continue;
    }
    const load = await probeLlamaSlotLoad(info.baseURL, info.modelKey, info.headers);
    if (!load) {
      // Non-llama fallback (e.g. OpenAI-compatible proxy / FastFlowLM / cloud) or sleeping standby
      tailNonLlama.push(cand);
      continue;
    }
    probed.push({
      candidate: cand,
      idx: i,
      load,
      baseURL: info.baseURL,
      modelKey: info.modelKey,
    });
    if (load.busy === 0) {
      // Found a completely idle direct GPU node — no need to wake/probe any further nodes!
      for (let j = i + 1; j < candidates.length; j++) {
        tailNonLlama.push(candidates[j]);
      }
      break;
    }
  }

  const withFree = probed
    .filter((p) => (p.load?.free ?? 0) > 0)
    .sort((a, b) => (a.load!.busy - b.load!.busy) || (a.idx - b.idx));
  const saturated = probed
    .filter((p) => (p.load?.free ?? 0) === 0)
    .sort((a, b) => a.idx - b.idx);

  if (withFree.length > 0 && withFree[0].idx !== 0) {
    console.info(
      `[slot-router] Spreading ${firstInfo.modelKey}: ${firstInfo.baseURL} busy=${firstLoad.busy}/${firstLoad.total} → ${withFree[0].baseURL} busy=${withFree[0].load!.busy}/${withFree[0].load!.total}`,
    );
  } else if (withFree.length === 0 && saturated.length > 0 && tailNonLlama.length > 0) {
    console.info(
      `[slot-router] All direct llama-server slots saturated for ${firstInfo.modelKey}; overflowing to fallback`,
    );
  }

  return [
    ...withFree.map((p) => p.candidate),
    ...tailNonLlama,
    ...saturated.map((p) => p.candidate),
  ];
}

export interface ResolvedGatewayEndpoint {
  baseURL: string;
  apiKey: string;
  headers: Record<string, string>;
  modelKey: string;
  timeoutMs: number;
}

/**
 * Resolves OpenAI-compatible HTTP connection details for a role target:
 * checks explicit providerId -> first configured openai provider -> OPENAI_BASE_URL env.
 */
export function resolveGatewayEndpoint(
  target: RoleTarget,
  defaultTimeoutMs = 15000,
): ResolvedGatewayEndpoint | null {
  const configured = getConfiguredModelProviders();
  let match = target.providerId
    ? configured.find((p) => p.id === target.providerId)
    : configured.find((p) => p.type === 'openai');

  if (!match && !target.providerId) {
    match = configured.find((p) => Boolean(p.config?.baseURL));
  }

  const baseURL = normalizeBaseURL(
    match?.config?.baseURL ||
      getEnvOrFile('OPENAI_BASE_URL', '') ||
      '',
  );

  if (!baseURL) return null;

  const apiKey =
    match?.config?.apiKey ||
    getEnvOrFile('OPENAI_API_KEY', '') ||
    'not-needed';

  const customHeaders = parseCustomHeaders(
    match?.config?.customHeaders || getEnvOrFile('OPENAI_CUSTOM_HEADERS'),
  );

  const headers: Record<string, string> = {
    ...(customHeaders || {}),
  };
  if (apiKey && apiKey !== 'not-needed') {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  return {
    baseURL,
    apiKey,
    headers,
    modelKey: target.modelKey,
    timeoutMs: target.timeoutMs || defaultTimeoutMs,
  };
}

export interface ResolveRoleLLMOptions {
  /** Override per-call timeout in ms for this resolved role chain. */
  timeoutMs?: number;
  /** When true, relaxes per-call timeouts to 30 minutes so long thinking/synthesis calls are not aborted early. */
  disableTimeouts?: boolean;
}

export const DISABLED_CALL_TIMEOUT_MS = 1_800_000;

export function computeRoleCallTimeoutMs(
  role: ModelRoleName,
  targetTimeoutMs?: number,
  options?: ResolveRoleLLMOptions,
): number {
  if (options?.disableTimeouts) {
    return options.timeoutMs && options.timeoutMs > 0
      ? options.timeoutMs
      : DISABLED_CALL_TIMEOUT_MS;
  }

  if (options?.timeoutMs && options.timeoutMs > 0) {
    return options.timeoutMs;
  }

  if (targetTimeoutMs && targetTimeoutMs > 0) {
    return targetTimeoutMs;
  }

  const parsedDeepTimeout = Number.parseInt(
    process.env.AF_RSCH_DEEP_LLM_TIMEOUT_MS || '',
    10,
  );
  const deepCallTimeout =
    Number.isFinite(parsedDeepTimeout) && parsedDeepTimeout >= 15_000
      ? parsedDeepTimeout
      : 90_000;

  const parsedWriterTimeout = Number.parseInt(
    process.env.AF_RSCH_WRITER_TIMEOUT_MS || '',
    10,
  );
  const writerQualityTimeout =
    Number.isFinite(parsedWriterTimeout) && parsedWriterTimeout >= 30_000
      ? parsedWriterTimeout
      : 240_000;

  if (role === 'classifier' || role === 'utility') return 25_000;
  if (role === 'extractor') return 45_000;
  if (role === 'researcher') return 60_000;
  if (
    role === 'deepSubagent' ||
    role === 'deepPlanner' ||
    role === 'deepVerifier'
  ) {
    return deepCallTimeout;
  }
  if (role === 'writerQuality') return writerQualityTimeout;
  if (role === 'writerBalanced') return Math.min(writerQualityTimeout, 180_000);
  return 120_000;
}

/**
 * Resolves a BaseLLM for a given pipeline role, wrapping configured targets in a
 * circuit-breaking FallbackLLM with `defaultLlm` as the final safety net.
 */
export function resolveRoleLLM(
  role: ModelRoleName,
  defaultLlm: BaseLLM<any>,
  registry?: ModelRegistry,
  options?: ResolveRoleLLMOptions,
): BaseLLM<any> {
  const slot = getModelRolesConfig()[role];
  if (!slot.enabled || slot.targets.length === 0) {
    return defaultLlm;
  }

  const candidates: {
    key: string;
    modelKey: string;
    probeEndpoint?: { baseURL: string; modelKey: string; headers?: Record<string, string> };
    load: () => Promise<BaseLLM<any>>;
  }[] = [];

  const configuredProviders = getConfiguredModelProviders();

  for (const target of slot.targets) {
    const cKey = circuitKey(role, target);
    const matchedProvider = target.providerId
      ? configuredProviders.find((p) => p.id === target.providerId)
      : undefined;
    const useNonOpenAiRegistry =
      Boolean(target.providerId && registry && matchedProvider && matchedProvider.type !== 'openai');

    const effectiveTimeoutMs = computeRoleCallTimeoutMs(
      role,
      target.timeoutMs,
      options,
    );
    const resolvedEndpoint = !useNonOpenAiRegistry
      ? resolveGatewayEndpoint(target, effectiveTimeoutMs)
      : null;

    candidates.push({
      key: cKey,
      modelKey: target.modelKey,
      probeEndpoint: resolvedEndpoint
        ? {
            baseURL: resolvedEndpoint.baseURL,
            modelKey: resolvedEndpoint.modelKey,
            headers: resolvedEndpoint.headers,
          }
        : undefined,
      load: async () => {
        if (useNonOpenAiRegistry && target.providerId && registry) {
          return registry.loadChatModel(target.providerId, target.modelKey);
        }
        const endpoint =
          resolvedEndpoint || resolveGatewayEndpoint(target, effectiveTimeoutMs);
        if (!endpoint) {
          throw new Error(`No gateway endpoint configured for role "${role}" target "${target.modelKey}"`);
        }
        const { Authorization: _auth, ...extraHeaders } = endpoint.headers;
        return new OpenAILLM({
          apiKey: endpoint.apiKey,
          model: endpoint.modelKey,
          baseURL: endpoint.baseURL,
          timeoutMs: options?.disableTimeouts
            ? Math.max(endpoint.timeoutMs, effectiveTimeoutMs)
            : options?.timeoutMs && options.timeoutMs > 0
              ? options.timeoutMs
              : endpoint.timeoutMs,
          maxRetries: 0,
          defaultHeaders:
            Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined,
        });
      },
    });
  }

  const baseFallback =
    defaultLlm instanceof FallbackLLM
      ? defaultLlm.getBaseFallback() || defaultLlm
      : defaultLlm;

  return new FallbackLLM({
    role,
    candidates,
    fallbackLlm: baseFallback,
  });
}

/**
 * Walks an ordered list of preferred model roles and resolves the first enabled
 * slot that has configured targets, falling back to `defaultLlm`.
 */
export function resolveRoleLLMChain(
  roles: ModelRoleName[],
  defaultLlm: BaseLLM<any>,
  registry?: ModelRegistry,
  options?: ResolveRoleLLMOptions,
): { role: ModelRoleName | 'default'; llm: BaseLLM<any> } {
  const cfg = getModelRolesConfig();
  for (const role of roles) {
    const slot = cfg[role];
    if (slot?.enabled && slot.targets.length > 0) {
      return { role, llm: resolveRoleLLM(role, defaultLlm, registry, options) };
    }
  }
  return { role: 'default', llm: defaultLlm };
}

export function getWriterRoleForMode(
  mode: 'fast' | 'speed' | 'balanced' | 'quality' | 'deep',
): ModelRoleName {
  if (mode === 'quality' || mode === 'deep') return 'writerQuality';
  if (mode === 'fast' || mode === 'speed') return 'writerSpeed';
  return 'writerBalanced';
}

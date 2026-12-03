import configManager from '../config';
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

// Simple per-target in-process circuit breaker (180s cooldown so timed-out backends stay bypassed across multi-turn jobs)
const CIRCUIT_COOLDOWN_MS = 180_000;
const circuitOpenUntil = new Map<string, number>();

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

export function recordTargetFailure(key: string): void {
  circuitOpenUntil.set(key, Date.now() + CIRCUIT_COOLDOWN_MS);
}

export function recordTargetSuccess(key: string): void {
  circuitOpenUntil.delete(key);
}

export function resetCircuitBreakers(): void {
  circuitOpenUntil.clear();
}

// Origins known NOT to support llama-server's GET /slots?model=<id> endpoint
// (e.g. OmniRoute, FastFlowLM, cloud APIs) are cached for 10 minutes so we pay 0ms on them.
const NO_SLOTS_CACHE_MS = 10 * 60_000;
const noSlotsOriginUntil = new Map<string, number>();

/**
 * Fast (~1-15ms) live slot-capacity probe for llama-server (`af-engn`) backends.
 * Returns `false` ONLY when the server explicitly reports all configured parallel slots
 * are currently processing (`is_processing === true`).
 * Strictly fail-open (`true`) for non-llama servers, sleeping models, or errors.
 */
export async function hasFreeLlamaSlot(
  baseURL: string,
  modelKey: string,
  headers?: Record<string, string>,
): Promise<boolean> {
  const origin = baseURL.replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
  if (!origin) return true;

  const skipUntil = noSlotsOriginUntil.get(origin);
  if (skipUntil && Date.now() < skipUntil) {
    return true;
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
      return true;
    }
    if (!res.ok) {
      return true;
    }

    const slots = await res.json();
    if (!Array.isArray(slots) || slots.length === 0) {
      noSlotsOriginUntil.set(origin, Date.now() + NO_SLOTS_CACHE_MS);
      return true;
    }

    const hasFree = slots.some((s: any) => s && s.is_processing !== true);
    return hasFree;
  } catch {
    // Timeout (e.g., sleeping model waking up) or network hiccup: fail open
    return true;
  }
}

/**
 * Reorders a healthy candidate list so candidates with free llama-server slots come first,
 * deferring saturated (all slots `is_processing: true`) nodes to the back without opening
 * their circuit breakers. Zero overhead when only 1 candidate exists or for non-llama servers.
 */
export async function prioritizeByLlamaSlotAvailability<T>(
  candidates: T[],
  getProbeInfo: (candidate: T) => { baseURL: string; modelKey: string; headers?: Record<string, string> } | null,
): Promise<T[]> {
  if (candidates.length <= 1) return candidates;

  const ready: T[] = [];
  const busy: T[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const info = getProbeInfo(cand);
    if (!info) {
      ready.push(cand);
      // Once we have a viable primary candidate, keep remaining order without extra probes
      for (let j = i + 1; j < candidates.length; j++) ready.push(candidates[j]);
      break;
    }

    const free = await hasFreeLlamaSlot(info.baseURL, info.modelKey, info.headers);
    if (free) {
      ready.push(cand);
      for (let j = i + 1; j < candidates.length; j++) ready.push(candidates[j]);
      break;
    } else {
      console.info(
        `[slot-router] All parallel slots busy on ${info.baseURL} (${info.modelKey}); failing over to next candidate`,
      );
      busy.push(cand);
    }
  }

  return [...ready, ...busy];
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

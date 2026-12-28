import configManager from '../config';
import { getEnvOrFile } from '../config/env';
import { getConfiguredModelProviders } from '../config/serverRegistry';
import {
  circuitKey,
  createGatewayEndpointResolver,
  createHttpStatusError,
  extractCooldownMsFromError,
  ModelSlotRunner,
  parseRetryAfterMs,
  parseRoleTargetsEnv,
  RoleCircuitBreaker,
  type LlamaSlotLoad,
  type ResolvedGatewayEndpoint,
  type RoleSlotConfig,
  type RoleTarget,
} from '@agent-fabric/models';
import { OpenAILLM } from '@agent-fabric/models/providers';
import BaseLLM from './base/llm';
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

export type ModelRolesConfig = Record<ModelRoleName, RoleSlotConfig>;

export type {
  LlamaSlotLoad,
  ResolvedGatewayEndpoint,
  RoleSlotConfig,
  RoleTarget,
};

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

export async function saveModelRolesConfig(
  incoming: Partial<Record<ModelRoleName, Partial<RoleSlotConfig>>>,
): Promise<ModelRolesConfig> {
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

  await configManager.updateConfig('modelRoles', next);
  return getModelRolesConfig();
}

export {
  circuitKey,
  createGatewayEndpointResolver,
  createHttpStatusError,
  extractCooldownMsFromError,
  ModelSlotRunner,
  parseRetryAfterMs,
  parseRoleTargetsEnv,
  RoleCircuitBreaker,
};

export const sharedCircuitBreaker = new RoleCircuitBreaker();

export const resolveGatewayEndpoint = createGatewayEndpointResolver({
  getConfiguredProviders: getConfiguredModelProviders,
  env: {
    get OPENAI_BASE_URL() {
      return getEnvOrFile('OPENAI_BASE_URL', '');
    },
    get OPENAI_API_KEY() {
      return getEnvOrFile('OPENAI_API_KEY', '');
    },
    get OPENAI_CUSTOM_HEADERS() {
      return getEnvOrFile('OPENAI_CUSTOM_HEADERS');
    },
  },
});

export const modelSlotRunner = new ModelSlotRunner({
  getRoleSlot: (role) => getModelRolesConfig()[role as ModelRoleName],
  resolveEndpoint: resolveGatewayEndpoint,
  circuitBreaker: sharedCircuitBreaker,
});

export function isCircuitOpen(key: string): boolean {
  return sharedCircuitBreaker.isOpen(key);
}

export function recordTargetFailure(key: string, errOrCooldownMs?: unknown): number {
  return sharedCircuitBreaker.recordFailure(key, errOrCooldownMs);
}

/** Timeouts in a row per target; only a success ends the row. */
const timeoutsInRow = new Map<string, number>();
const FIRST_TIMEOUT_COOLDOWN_MS = 5_000;
const MAX_TIMEOUT_COOLDOWN_MS = 180_000;

/** Cools a target 5 s for a timeout, doubling per further timeout up to 180 s. */
export function recordTargetTimeout(key: string): number {
  const count = (timeoutsInRow.get(key) ?? 0) + 1;
  timeoutsInRow.set(key, count);
  return sharedCircuitBreaker.recordFailure(
    key,
    Math.min(FIRST_TIMEOUT_COOLDOWN_MS * 2 ** (count - 1), MAX_TIMEOUT_COOLDOWN_MS),
  );
}

export function recordTargetSuccess(key: string): void {
  timeoutsInRow.delete(key);
  sharedCircuitBreaker.recordSuccess(key);
}

export function resetCircuitBreakers(): void {
  timeoutsInRow.clear();
  sharedCircuitBreaker.reset();
}

export function probeLlamaSlotLoad(
  baseURL: string,
  modelKey: string,
  headers?: Record<string, string>,
): Promise<LlamaSlotLoad | null> {
  return modelSlotRunner.probeLlamaSlotLoad(baseURL, modelKey, headers);
}

export function prioritizeByLlamaSlotAvailability<T>(
  candidates: T[],
  getProbeInfo: (
    candidate: T,
  ) => { baseURL: string; modelKey: string; headers?: Record<string, string> } | null,
): Promise<T[]> {
  return modelSlotRunner.prioritizeByLlamaSlotAvailability(candidates, getProbeInfo);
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

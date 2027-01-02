import { getEnvOrFile } from '@/lib/config/env';
import type BaseLLM from '@/lib/models/base/llm';
import type BaseEmbedding from '@/lib/models/base/embedding';
import type {
  ChatTurnMessage,
  Chunk,
  EffortMode,
  InputOptimizationMode,
  ResearchPlanStep,
} from '@/lib/types';
import type {
  ClassifierOutput,
  SearchSources,
} from '@/lib/agents/search/types';
import type { RagActor } from '@/lib/rag/types';
import type { ModelRoleName } from '@/lib/models/roles';

export type { EffortMode, InputOptimizationMode };

export type SubagentSpecialist =
  | 'web_researcher'
  | 'academic_analyst'
  | 'kb_and_mcp'
  | 'fact_verifier';

export type SubagentStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ResearchJobStatus =
  | 'queued'
  | 'planning'
  | 'awaiting_approval'
  | 'running'
  | 'verifying'
  | 'synthesizing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface EffortProfile {
  effort: EffortMode;
  usePlanner: boolean;
  maxSubagents: number;
  maxConcurrency: number;
  maxSubagentSteps: number;
  maxOrchestratorTurns: number;
  runVerifier: boolean;
  emitPlanBlock: boolean;
  allowApprovalGate: boolean;
  defaultSubagentTimeoutMs: number;
  maxTotalDurationMs: number;
}

export function normalizeEffortMode(
  mode?: string | null,
): EffortMode {
  const m = (mode || '').trim().toLowerCase();
  if (m === 'deep') return 'deep';
  if (m === 'quality') return 'quality';
  if (m === 'balanced') return 'balanced';
  // 'fast' and legacy 'speed' both map to 'fast'
  return 'fast';
}

export function getConfiguredMaxConcurrency(): number {
  const raw = getEnvOrFile('AF_RSCH_DEEP_MAX_CONCURRENCY');
  if (!raw) return 4;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 4;
  return Math.min(16, Math.max(1, parsed));
}

export function getConfiguredSubagentTimeoutMs(fallbackMs: number): number {
  const raw = getEnvOrFile('AF_RSCH_DEEP_SUBAGENT_TIMEOUT_MS');
  if (!raw) return fallbackMs;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 15_000) return fallbackMs;
  return Math.min(3_600_000, parsed);
}

export function getEffortProfile(
  mode: InputOptimizationMode | string,
  maxConcurrencyOverride?: number,
): EffortProfile {
  const effort = normalizeEffortMode(mode);
  const globalCap =
    typeof maxConcurrencyOverride === 'number' && maxConcurrencyOverride >= 1
      ? Math.min(16, Math.floor(maxConcurrencyOverride))
      : getConfiguredMaxConcurrency();

  switch (effort) {
    case 'fast':
      return {
        effort: 'fast',
        usePlanner: false,
        maxSubagents: 0,
        maxConcurrency: 1,
        maxSubagentSteps: 2,
        maxOrchestratorTurns: 0,
        runVerifier: false,
        emitPlanBlock: false,
        allowApprovalGate: false,
        defaultSubagentTimeoutMs: getConfiguredSubagentTimeoutMs(90_000),
        maxTotalDurationMs: 180_000,
      };
    case 'balanced':
      return {
        effort: 'balanced',
        usePlanner: true,
        maxSubagents: 2,
        maxConcurrency: Math.min(2, globalCap),
        maxSubagentSteps: 3,
        maxOrchestratorTurns: 6,
        runVerifier: false,
        emitPlanBlock: true,
        allowApprovalGate: false,
        defaultSubagentTimeoutMs: getConfiguredSubagentTimeoutMs(240_000),
        maxTotalDurationMs: 480_000,
      };
    case 'quality':
      return {
        effort: 'quality',
        usePlanner: true,
        maxSubagents: 4,
        maxConcurrency: Math.min(4, globalCap),
        maxSubagentSteps: 5,
        maxOrchestratorTurns: 10,
        runVerifier: true,
        emitPlanBlock: true,
        allowApprovalGate: false,
        defaultSubagentTimeoutMs: getConfiguredSubagentTimeoutMs(360_000),
        maxTotalDurationMs: 900_000,
      };
    case 'deep':
      return {
        effort: 'deep',
        usePlanner: true,
        maxSubagents: 8,
        maxConcurrency: Math.min(4, globalCap),
        maxSubagentSteps: 8,
        maxOrchestratorTurns: 16,
        runVerifier: true,
        emitPlanBlock: true,
        allowApprovalGate: true,
        defaultSubagentTimeoutMs: getConfiguredSubagentTimeoutMs(600_000),
        maxTotalDurationMs: 1_800_000,
      };
  }
}

export interface ResearchPlan {
  title: string;
  steps: ResearchPlanStep[];
}

export interface SubagentSpec {
  specialist: SubagentSpecialist;
  goal: string;
  modelRole?: ModelRoleName;
  maxSteps?: number;
  sources?: SearchSources[];
  planStepId?: string;
}

export interface SubagentState {
  id: string;
  jobId: string;
  specialist: SubagentSpecialist;
  goal: string;
  modelRole: string;
  status: SubagentStatus;
  stepsUsed: number;
  maxSteps: number;
  currentActivity?: string;
  pagesRead: number;
  startedAt?: string;
  finishedAt?: string;
  summary?: string;
  scratchpadKey?: string;
  error?: string;
  planStepId?: string;
}

export interface SourceRegistryEntry {
  citationId: number;
  canonicalUrl: string;
  title: string;
  url: string;
  content: string;
  metadata: Record<string, unknown>;
}

export interface ScratchpadEntry {
  key: string;
  kind: 'note' | 'table' | 'raw_scrape' | 'draft';
  content: string;
  createdBy: string;
  createdAt: string;
  s3Key?: string | null;
}

export interface DeepResearchOrchestratorInput {
  jobId?: string;
  chatId?: string | null;
  messageId?: string | null;
  userId?: string | null;
  query: string;
  /** The caller's system instructions, kept in the job's brief.json. */
  systemInstructions?: string;
  standaloneQuery: string;
  chatHistory: ChatTurnMessage[];
  effort: EffortMode;
  sources: SearchSources[];
  mcpServerIds?: string[];
  fileIds: string[];
  classification: ClassifierOutput;
  plannerLlm: BaseLLM<Record<string, unknown>>;
  subagentLlm: BaseLLM<Record<string, unknown>>;
  verifierLlm: BaseLLM<Record<string, unknown>>;
  embedding: BaseEmbedding<Record<string, unknown>>;
  ragActor?: RagActor;
  ragCollection?: string;
  reviewPlanFirst?: boolean;
  disableTimeouts?: boolean;
  maxDurationSeconds?: number;
  maxConcurrency?: number;
  persistToDb?: boolean;
  /**
   * Domain allowlist/denylist applied to every SearXNG web search. Entries
   * prefixed with "-" are excluded (e.g. ["github.com", "-reddit.com"]).
   */
  domains?: string[];
  /** Optional hook for unit tests to inject custom subagent execution */
  subagentRunnerOverride?: (
    state: SubagentState,
    signal: AbortSignal,
  ) => Promise<{ summary: string; chunks?: Chunk[]; pagesRead?: number; stepsUsed?: number }>;
}

export interface DeepResearchResult {
  jobId: string;
  status: ResearchJobStatus;
  plan?: ResearchPlan;
  sources: Chunk[];
  scratchpadNotes: ScratchpadEntry[];
  synthesisOutline?: string;
  subagents: SubagentState[];
  cancelled?: boolean;
}

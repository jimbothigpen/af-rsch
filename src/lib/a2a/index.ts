import { resolveVersion } from '@agent-fabric/core/ops';
import {
  buildAgentCard as buildCoreAgentCard,
  createAgentCardHandler,
  A2aError,
  A2A_JSONRPC_ERROR_CODES,
  type A2aAgentSkill,
  type A2aArtifact,
  type A2aPart,
  type A2aStreamChunk,
  type A2aTask,
  type A2aTaskState,
  type AgentCardHandlerOptions,
} from '@agent-fabric/core/a2a';
import {
  getResearchJobSnapshot,
  subscribeJobEvents,
  type AsyncJobSnapshot,
  type JobEventEnvelope,
} from '@/lib/agents/deep';
import type { SearchSources } from '@/lib/agents/search/types';
import { normalizeEffortMode, type EffortMode } from '@/lib/agents/deep/types';
import {
  A2UI_MIME_TYPE,
  planToA2UISurface,
  richUIBlockToA2UISurface,
  subagentBoardToA2UISurface,
  toA2ADataPart,
} from '@/lib/a2ui';
import { resolvePublicBaseUrl } from '@/lib/auth/config';
import type { RichUIBlockData } from '@/lib/types';

export { resolvePublicBaseUrl as resolvePublicOrigin };

export const DEFAULT_A2A_SKILL_ID = 'deep_research';

export const A2A_SKILLS: readonly A2aAgentSkill[] = [
  {
    id: 'web_research',
    name: 'Web & Academic Research',
    description:
      'Fast or balanced web, academic, and discussion lookup returning cited synthesis.',
    tags: ['research', 'search', 'citations'],
    examples: ['Summarize the latest Linux LTS kernel changes with citations.'],
  },
  {
    id: DEFAULT_A2A_SKILL_ID,
    name: 'Multi-Agent Deep Research',
    description:
      'Long-horizon parallel subagent investigation with fact verification and structured reports.',
    tags: ['deep-research', 'subagents', 'synthesis'],
    examples: [
      'Compare vLLM, SGLang, and llama.cpp for serving 32B models on dual GPUs.',
    ],
  },
  {
    id: 'knowledge_synthesis',
    name: 'Research KB Synthesis',
    description:
      'Hybrid vector + lexical search and synthesis over stored Research KB collections.',
    tags: ['rag', 'knowledge-base'],
    examples: [
      'Synthesize key findings from my Research KB notes on distributed consensus.',
    ],
  },
  {
    id: 'url_scrape',
    name: 'Page Extraction & Analysis',
    description:
      'Scrape and analyze specific URLs with Crawl4AI/Playwright/Fetch fail-open pipeline.',
    tags: ['scrape', 'extraction'],
    examples: [
      'Extract benchmark tables and release highlights from https://example.com/blog.',
    ],
  },
];

function agentCardOptions(origin: string): AgentCardHandlerOptions {
  const base = origin.replace(/\/+$/, '');
  return {
    name: 'Agent Fabric Research (af-rsch)',
    description:
      'Unified effort-driven AI research and synthesis agent with non-blocking async subagents, web/academic/KB search, URL scraping, and Generative UI artifacts.',
    url: `${base}/api/a2a`,
    version: resolveVersion().version,
    provider: { organization: 'Agent Fabric', url: base },
    capabilities: { streaming: true, pushNotifications: false },
    securitySchemes: {
      bearerAuth: {
        httpAuthSecurityScheme: {
          scheme: 'Bearer',
          description: 'API key with "rsch:research:run" scope.',
        },
      },
    },
    securityRequirements: [{ bearerAuth: [] }],
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: [
      'text/plain',
      'text/markdown',
      'application/json',
      A2UI_MIME_TYPE,
    ],
    skills: A2A_SKILLS,
    cacheControl: 'public, max-age=60',
  };
}

export function buildAgentCard(origin: string) {
  return buildCoreAgentCard(agentCardOptions(origin));
}

export async function serveAgentCard(req: Request): Promise<Response> {
  const handler = createAgentCardHandler(
    agentCardOptions(resolvePublicBaseUrl(req)),
  );
  const res = await handler(req);
  res.headers.set('Access-Control-Allow-Origin', '*');
  return res;
}

function toA2UIPart(surface: {
  surfaceId: string;
  messages: Parameters<typeof toA2ADataPart>[1];
}): A2aPart {
  const { data, mimeType, metadata } = toA2ADataPart(
    surface.surfaceId,
    surface.messages,
  );
  return { data, mediaType: mimeType, metadata };
}

export function mapJobStatusToA2AState(status: string): A2aTaskState {
  switch (status) {
    case 'queued':
      return 'TASK_STATE_SUBMITTED';
    case 'planning':
    case 'running':
    case 'verifying':
    case 'synthesizing':
      return 'TASK_STATE_WORKING';
    case 'awaiting_approval':
      return 'TASK_STATE_INPUT_REQUIRED';
    case 'completed':
      return 'TASK_STATE_COMPLETED';
    case 'cancelled':
    case 'canceled':
      return 'TASK_STATE_CANCELED';
    case 'failed':
      return 'TASK_STATE_FAILED';
    default:
      return 'TASK_STATE_WORKING';
  }
}

export function snapshotToA2ATask(
  snapshot: AsyncJobSnapshot,
  opts?: { includeA2UI?: boolean },
): A2aTask {
  const state = mapJobStatusToA2AState(snapshot.status);
  const artifacts: A2aArtifact[] = [];

  if (snapshot.report) {
    artifacts.push({
      artifactId: `${snapshot.jobId}-report`,
      name: 'research_report.md',
      description: 'Final cited research report in Markdown.',
      parts: [{ text: snapshot.report, mediaType: 'text/markdown' }],
    });
  }

  if (snapshot.sources && snapshot.sources.length > 0) {
    artifacts.push({
      artifactId: `${snapshot.jobId}-sources`,
      name: 'sources.json',
      description: 'Canonical numbered citation sources.',
      parts: [
        { data: { sources: snapshot.sources }, mediaType: 'application/json' },
      ],
    });
  }

  if (snapshot.uiBlocks && snapshot.uiBlocks.length > 0) {
    artifacts.push({
      artifactId: `${snapshot.jobId}-ui-blocks`,
      name: 'generative_ui_blocks.json',
      description: 'Validated Generative UI blocks (tables, charts, diagrams, artifacts).',
      parts: [
        { data: { blocks: snapshot.uiBlocks }, mediaType: 'application/json' },
      ],
    });
  }

  if (opts?.includeA2UI) {
    const a2uiParts: A2aPart[] = [];

    if (snapshot.plan) {
      const planSurface = planToA2UISurface({
        kind: 'plan',
        jobId: snapshot.jobId,
        title:
          typeof snapshot.plan.title === 'string'
            ? snapshot.plan.title
            : 'Research Plan',
        effort: normalizeEffortMode(snapshot.effort),
        status: snapshot.status as Parameters<typeof planToA2UISurface>[0]['status'],
        // Plan approval is REST job control only, so A2A surfaces carry no buttons.
        awaitingApproval: false,
        steps: Array.isArray(snapshot.plan.steps)
          ? (snapshot.plan.steps as Parameters<typeof planToA2UISurface>[0]['steps'])
          : [],
      });
      a2uiParts.push(toA2UIPart(planSurface));
    }

    if (snapshot.subagents.length > 0) {
      const boardSurface = subagentBoardToA2UISurface({
        kind: 'subagent_board',
        jobId: snapshot.jobId,
        maxConcurrency: 4,
        subagents: snapshot.subagents.map((s) => ({
          id: s.id,
          specialist: s.specialist as Parameters<typeof subagentBoardToA2UISurface>[0]['subagents'][number]['specialist'],
          goal: s.goal,
          modelRole: 'deepSubagent',
          status: s.status as Parameters<typeof subagentBoardToA2UISurface>[0]['subagents'][number]['status'],
          stepsUsed: s.stepsUsed,
          maxSteps: s.maxSteps,
          pagesRead: 0,
          startedAt: s.startedAt ?? undefined,
          finishedAt: s.finishedAt ?? undefined,
          summary: s.summary ?? undefined,
          error: s.error ?? undefined,
        })),
      });
      a2uiParts.push(toA2UIPart(boardSurface));
    }

    snapshot.uiBlocks.forEach((blk, idx) => {
      const surface = richUIBlockToA2UISurface(
        `${snapshot.jobId}_${idx}`,
        blk as RichUIBlockData,
      );
      a2uiParts.push(toA2UIPart(surface));
    });

    if (a2uiParts.length > 0) {
      artifacts.push({
        artifactId: `${snapshot.jobId}-a2ui-surfaces`,
        name: 'a2ui_surfaces.json',
        description:
          'A2UI v0.8 declarative UI surfaces for plans, subagents, and Generative UI visuals.',
        parts: a2uiParts,
      });
    }
  }

  const completedSubs = snapshot.subagents.filter(
    (s) => s.status === 'completed',
  ).length;
  const statusSummary =
    state === 'TASK_STATE_COMPLETED'
      ? `Completed (${snapshot.sources.length} sources)`
      : state === 'TASK_STATE_FAILED'
        ? `Failed: ${snapshot.error || 'Unknown error'}`
        : state === 'TASK_STATE_CANCELED'
          ? 'Task cancelled'
          : state === 'TASK_STATE_INPUT_REQUIRED'
            ? 'Plan ready and awaiting approval'
            : `${snapshot.status} (${completedSubs}/${snapshot.subagents.length} subagents completed)`;

  return {
    id: snapshot.jobId,
    contextId: snapshot.jobId,
    status: {
      state,
      timestamp: snapshot.updatedAt || new Date().toISOString(),
      message: {
        messageId: `${snapshot.jobId}-status`,
        role: 'ROLE_AGENT',
        parts: [{ text: statusSummary }],
        taskId: snapshot.jobId,
        contextId: snapshot.jobId,
      },
    },
    ...(artifacts.length > 0 ? { artifacts } : {}),
    metadata: {
      effort: snapshot.effort,
      internalStatus: snapshot.status,
      plan: snapshot.plan ?? undefined,
      subagents: snapshot.subagents.map((s) => ({
        id: s.id,
        specialist: s.specialist,
        status: s.status,
        stepsUsed: s.stepsUsed,
        maxSteps: s.maxSteps,
      })),
      sourceCount: snapshot.sources.length,
    },
  };
}

export function parseA2AMessageParams(params: Record<string, unknown>): {
  query: string;
  effort: EffortMode;
  sources?: SearchSources[];
  reviewPlanFirst: boolean;
  disableTimeouts: boolean;
  maxDurationSeconds?: number;
  saveToCollection?: string;
  blocking: boolean;
} {
  const rawMsg = params?.message;
  const msg =
    rawMsg && typeof rawMsg === 'object'
      ? (rawMsg as Record<string, unknown>)
      : {};
  const parts: unknown[] = Array.isArray(msg.parts) ? msg.parts : [];
  const textParts: string[] = [];
  let dataMeta: Record<string, unknown> = {};

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    if (typeof p.text === 'string' && p.text.trim()) {
      textParts.push(p.text.trim());
    }
    if (p.data && typeof p.data === 'object') {
      dataMeta = { ...dataMeta, ...(p.data as Record<string, unknown>) };
    }
  }

  const paramsMeta =
    params?.metadata && typeof params.metadata === 'object'
      ? (params.metadata as Record<string, unknown>)
      : {};
  const msgMeta =
    msg?.metadata && typeof msg.metadata === 'object'
      ? (msg.metadata as Record<string, unknown>)
      : {};
  const meta: Record<string, unknown> = {
    ...paramsMeta,
    ...msgMeta,
    ...dataMeta,
  };

  const query =
    textParts.join('\n').trim() ||
    (typeof meta.query === 'string' ? meta.query.trim() : '');

  const effort = normalizeEffortMode(
    (typeof meta.effort === 'string' ? meta.effort : undefined) ||
      (typeof meta.mode === 'string' ? meta.mode : undefined) ||
      'deep',
  );
  const validSources = new Set<SearchSources>([
    'web',
    'academic',
    'discussions',
    'research_kb',
    'mcp',
  ]);
  const sources = Array.isArray(meta.sources)
    ? (meta.sources.filter(
        (s): s is SearchSources =>
          typeof s === 'string' && validSources.has(s as SearchSources),
      ) as SearchSources[])
    : undefined;

  const maxDurationSeconds =
    typeof meta.maxDurationSeconds === 'number' &&
    Number.isFinite(meta.maxDurationSeconds) &&
    meta.maxDurationSeconds >= 0
      ? Math.floor(meta.maxDurationSeconds)
      : undefined;

  const config =
    params?.configuration && typeof params.configuration === 'object'
      ? (params.configuration as Record<string, unknown>)
      : {};
  const blocking = Boolean(config.blocking ?? meta.blocking ?? false);

  return {
    query,
    effort,
    sources: sources && sources.length > 0 ? sources : undefined,
    reviewPlanFirst: Boolean(meta.reviewPlanFirst),
    disableTimeouts: Boolean(meta.disableTimeouts) || maxDurationSeconds === 0,
    maxDurationSeconds,
    saveToCollection:
      typeof meta.saveToCollection === 'string' && meta.saveToCollection.trim()
        ? meta.saveToCollection.trim()
        : undefined,
    blocking,
  };
}

const TERMINAL_JOB_STATUSES = ['completed', 'failed', 'cancelled'];

const maskSubagents = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map((subagent) => {
        if (!subagent || typeof subagent !== 'object') return subagent;
        return {
          ...subagent,
          ...(subagent.error && subagent.status !== 'cancelled'
            ? { error: 'Subagent failed' }
            : {}),
        };
      })
    : value;

/**
 * `SendStreamingMessage` chunks for a research job: the task, then live job
 * events until the job ends or `signal` aborts.
 */
export async function* streamResearchJob(
  jobId: string,
  signal: AbortSignal,
  includeA2UI: boolean,
): AsyncGenerator<A2aStreamChunk> {
  if (signal.aborted) return;
  const queue: JobEventEnvelope[] = [];
  let wake: (() => void) | undefined;
  const unsubscribe = subscribeJobEvents(jobId, (env) => {
    queue.push(env);
    wake?.();
  });
  let subscribed = true;
  const stop = () => {
    if (subscribed) unsubscribe();
    subscribed = false;
    wake?.();
  };
  signal.addEventListener('abort', stop, { once: true });

  try {
    const initial = await getResearchJobSnapshot(jobId);
    if (!initial) return;
    yield { kind: 'task', task: snapshotToA2ATask(initial, { includeA2UI }) };
    if (TERMINAL_JOB_STATUSES.includes(initial.status)) return;

    while (!signal.aborted) {
      const env = queue.shift();
      if (!env) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }

      if (
        env.type === 'status' ||
        env.type === 'plan' ||
        env.type === 'subagent'
      ) {
        const rawStatus =
          env.data?.status ||
          (env.type === 'plan' && env.data?.awaitingApproval
            ? 'awaiting_approval'
            : 'running');
        const data =
          env.type === 'subagent'
            ? { ...env.data, subagents: maskSubagents(env.data.subagents) }
            : env.data;
        yield {
          kind: 'status',
          state: mapJobStatusToA2AState(rawStatus),
          final: false,
          message: {
            messageId: `${jobId}-${env.seq}`,
            role: 'ROLE_AGENT',
            parts: [
              {
                data: { event: env.type, ...data },
                mediaType: 'application/json',
              },
            ],
            taskId: jobId,
            contextId: jobId,
          },
        };
      } else if (env.type === 'ui_block' && env.data?.block) {
        const block =
          env.data.block.data?.kind === 'subagent_board'
            ? {
                ...env.data.block,
                data: {
                  ...env.data.block.data,
                  subagents: maskSubagents(env.data.block.data.subagents),
                },
              }
            : env.data.block;
        const parts: A2aPart[] = [
          { data: block.data, mediaType: 'application/json' },
        ];
        if (includeA2UI && block.data) {
          parts.push(
            toA2UIPart(
              richUIBlockToA2UISurface(block.id, block.data as RichUIBlockData),
            ),
          );
        }
        yield {
          kind: 'artifact',
          artifactId: block.id,
          name: `${block.data?.kind || 'ui'}.json`,
          parts,
        };
      } else if (TERMINAL_JOB_STATUSES.includes(env.type)) {
        const finalSnap = await getResearchJobSnapshot(jobId).catch(() => null);
        if (!finalSnap) {
          yield {
            kind: 'status',
            state: mapJobStatusToA2AState(env.type),
            final: true,
          };
          return;
        }
        const task = snapshotToA2ATask(finalSnap, { includeA2UI });
        for (const artifact of task.artifacts || []) {
          yield { kind: 'artifact', ...artifact, lastChunk: true };
        }
        yield {
          kind: 'status',
          state: task.status.state,
          message: task.status.message,
          final: true,
        };
        return;
      }
    }
  } catch (err) {
    // Core sends a thrown message to the caller; never forward internal ones.
    if (err instanceof A2aError) throw err;
    throw new A2aError(A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR, 'Internal error');
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}

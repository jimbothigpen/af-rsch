import type { AsyncJobSnapshot } from '@/lib/agents/deep';
import type { SearchSources } from '@/lib/agents/search/types';
import { normalizeEffortMode, type EffortMode } from '@/lib/agents/deep/types';
import {
  A2UI_EXTENSION_URI,
  A2UI_MIME_TYPE,
  A2UI_STANDARD_CATALOG_ID,
  planToA2UISurface,
  richUIBlockToA2UISurface,
  subagentBoardToA2UISurface,
  toA2ADataPart,
} from '@/lib/a2ui';
import { resolvePublicBaseUrl } from '@/lib/auth/config';
import type { RichUIBlockData } from '@/lib/types';

export type A2ATaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'canceled'
  | 'failed'
  | 'unknown';

export interface A2APart {
  kind: 'text' | 'data';
  text?: string;
  data?: Record<string, unknown>;
  mimeType?: string;
}

export interface A2AArtifact {
  artifactId: string;
  name: string;
  description?: string;
  parts: A2APart[];
}

export interface A2ATask {
  id: string;
  contextId: string;
  kind: 'task';
  status: {
    state: A2ATaskState;
    timestamp: string;
    message?: {
      kind: 'message';
      role: 'agent';
      parts: A2APart[];
    };
  };
  artifacts?: A2AArtifact[];
  metadata?: Record<string, unknown>;
}

export { resolvePublicBaseUrl as resolvePublicOrigin };

export function buildAgentCard(origin: string) {
  const base = origin.replace(/\/+$/, '');
  return {
    name: 'Agent Fabric Research (af-rsch)',
    description:
      'Unified effort-driven AI research and synthesis agent with non-blocking async subagents, web/academic/KB search, URL scraping, and Generative UI artifacts.',
    url: `${base}/api/a2a`,
    version: '0.4.0',
    protocolVersion: '0.3.0',
    provider: {
      organization: 'Agent Fabric',
      url: base,
    },
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: true,
      extensions: [
        {
          uri: A2UI_EXTENSION_URI,
          description:
            'Supports A2UI v0.8 declarative UI surfaces for research plans, subagent boards, tables, charts, diagrams, and artifacts.',
          required: false,
          params: {
            supportedCatalogIds: [A2UI_STANDARD_CATALOG_ID],
            mimeType: A2UI_MIME_TYPE,
          },
        },
      ],
    },
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description: 'API key with "rsch:research:run" scope.',
      },
    },
    security: [{ bearerAuth: [] }],
    defaultInputModes: ['text/plain', 'application/json', A2UI_MIME_TYPE],
    defaultOutputModes: [
      'text/plain',
      'text/markdown',
      'application/json',
      A2UI_MIME_TYPE,
    ],
    skills: [
      {
        id: 'web_research',
        name: 'Web & Academic Research',
        description:
          'Fast or balanced web, academic, and discussion lookup returning cited synthesis.',
        tags: ['research', 'search', 'citations'],
        examples: [
          'Summarize the latest Linux LTS kernel changes with citations.',
        ],
      },
      {
        id: 'deep_research',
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
    ],
  };
}

export function mapJobStatusToA2AState(status: string): A2ATaskState {
  switch (status) {
    case 'queued':
      return 'submitted';
    case 'planning':
    case 'running':
    case 'verifying':
    case 'synthesizing':
      return 'working';
    case 'awaiting_approval':
      return 'input-required';
    case 'completed':
      return 'completed';
    case 'cancelled':
    case 'canceled':
      return 'canceled';
    case 'failed':
      return 'failed';
    default:
      return 'unknown';
  }
}

export function snapshotToA2ATask(
  snapshot: AsyncJobSnapshot,
  opts?: { includeA2UI?: boolean },
): A2ATask {
  const state = mapJobStatusToA2AState(snapshot.status);
  const artifacts: A2AArtifact[] = [];

  if (snapshot.report) {
    artifacts.push({
      artifactId: `${snapshot.jobId}-report`,
      name: 'research_report.md',
      description: 'Final cited research report in Markdown.',
      parts: [{ kind: 'text', text: snapshot.report, mimeType: 'text/markdown' }],
    });
  }

  if (snapshot.sources && snapshot.sources.length > 0) {
    artifacts.push({
      artifactId: `${snapshot.jobId}-sources`,
      name: 'sources.json',
      description: 'Canonical numbered citation sources.',
      parts: [
        {
          kind: 'data',
          data: { sources: snapshot.sources },
          mimeType: 'application/json',
        },
      ],
    });
  }

  if (snapshot.uiBlocks && snapshot.uiBlocks.length > 0) {
    artifacts.push({
      artifactId: `${snapshot.jobId}-ui-blocks`,
      name: 'generative_ui_blocks.json',
      description: 'Validated Generative UI blocks (tables, charts, diagrams, artifacts).',
      parts: [
        {
          kind: 'data',
          data: { blocks: snapshot.uiBlocks },
          mimeType: 'application/json',
        },
      ],
    });
  }

  if (opts?.includeA2UI) {
    const a2uiParts: A2APart[] = [];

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
        awaitingApproval: snapshot.status === 'awaiting_approval',
        steps: Array.isArray(snapshot.plan.steps)
          ? (snapshot.plan.steps as Parameters<typeof planToA2UISurface>[0]['steps'])
          : [],
      });
      a2uiParts.push(toA2ADataPart(planSurface.surfaceId, planSurface.messages));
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
      a2uiParts.push(
        toA2ADataPart(boardSurface.surfaceId, boardSurface.messages),
      );
    }

    snapshot.uiBlocks.forEach((blk, idx) => {
      const surface = richUIBlockToA2UISurface(
        `${snapshot.jobId}_${idx}`,
        blk as RichUIBlockData,
      );
      a2uiParts.push(toA2ADataPart(surface.surfaceId, surface.messages));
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
    state === 'completed'
      ? `Completed (${snapshot.sources.length} sources)`
      : state === 'failed'
        ? `Failed: ${snapshot.error || 'Unknown error'}`
        : state === 'canceled'
          ? 'Task cancelled'
          : state === 'input-required'
            ? 'Plan ready and awaiting approval'
            : `${snapshot.status} (${completedSubs}/${snapshot.subagents.length} subagents completed)`;

  return {
    id: snapshot.jobId,
    contextId: snapshot.jobId,
    kind: 'task',
    status: {
      state,
      timestamp: snapshot.updatedAt || new Date().toISOString(),
      message: {
        kind: 'message',
        role: 'agent',
        parts: [{ kind: 'text', text: statusSummary }],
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

import type { AsyncJobSnapshot } from '@/lib/agents/deep';
import type { SearchSources } from '@/lib/agents/search/types';
import { normalizeEffortMode, type EffortMode } from '@/lib/agents/deep/types';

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
  data?: Record<string, any>;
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
  metadata?: Record<string, any>;
}

export function resolvePublicOrigin(req: Request): string {
  const configured = process.env.AF_RSCH_PUBLIC_URL?.trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  const proto =
    req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'http';
  const host =
    req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ||
    req.headers.get('host')?.trim() ||
    'localhost:3000';
  return `${proto}://${host}`;
}

export function buildAgentCard(origin: string) {
  const base = origin.replace(/\/+$/, '');
  return {
    name: 'Agent Fabric Research (af-rsch)',
    description:
      'Unified effort-driven AI research and synthesis agent with non-blocking async subagents, web/academic/KB search, URL scraping, and Generative UI artifacts.',
    url: `${base}/api/a2a`,
    version: '0.3.0',
    protocolVersion: '0.3.0',
    provider: {
      organization: 'Agent Fabric',
      url: base,
    },
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description: 'API key with "a2a" or "search" scope.',
      },
    },
    security: [{ bearerAuth: [] }],
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'text/markdown', 'application/json'],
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

export function snapshotToA2ATask(snapshot: AsyncJobSnapshot): A2ATask {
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

export function parseA2AMessageParams(params: Record<string, any>): {
  query: string;
  effort: EffortMode;
  sources?: SearchSources[];
  reviewPlanFirst: boolean;
  disableTimeouts: boolean;
  maxDurationSeconds?: number;
  saveToCollection?: string;
  blocking: boolean;
} {
  const msg = params?.message || {};
  const parts: any[] = Array.isArray(msg.parts) ? msg.parts : [];
  const textParts: string[] = [];
  let dataMeta: Record<string, any> = {};

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string' && part.text.trim()) {
      textParts.push(part.text.trim());
    }
    if (part.data && typeof part.data === 'object') {
      dataMeta = { ...dataMeta, ...part.data };
    }
  }

  const meta = {
    ...(params?.metadata || {}),
    ...(msg?.metadata || {}),
    ...dataMeta,
  };

  const query =
    textParts.join('\n').trim() ||
    (typeof meta.query === 'string' ? meta.query.trim() : '');

  const effort = normalizeEffortMode(meta.effort || meta.mode || 'deep');
  const validSources = new Set<SearchSources>([
    'web',
    'academic',
    'discussions',
    'research_kb',
    'mcp',
  ]);
  const sources = Array.isArray(meta.sources)
    ? (meta.sources.filter((s: any) => validSources.has(s)) as SearchSources[])
    : undefined;

  const maxDurationSeconds =
    typeof meta.maxDurationSeconds === 'number' &&
    Number.isFinite(meta.maxDurationSeconds) &&
    meta.maxDurationSeconds >= 0
      ? Math.floor(meta.maxDurationSeconds)
      : undefined;

  const blocking = Boolean(
    params?.configuration?.blocking ?? meta.blocking ?? false,
  );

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

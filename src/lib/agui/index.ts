import crypto from 'crypto';
import z from 'zod';
import { createPatch } from 'rfc6902';
import {
  EventType,
  PROTOCOL_VERSION,
  type AgentCapabilities,
  type BaseEvent,
  type Context,
  type Message as AgUiMessage,
  type ResumeEntry,
  type RunAgentInput,
  type Tool as AgUiTool,
} from '@ag-ui/core';
import { EventEncoder } from '@ag-ui/encoder';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { NextResponse } from 'next/server';
import SessionManager from '../session';
import SearchAgent from '../agents/search';
import { SearchSources } from '../agents/search/types';
import {
  normalizeEffortMode,
  type EffortMode,
  type ResearchPlan,
} from '../agents/deep/types';
import { dispatchJobControl, getActiveJob } from '../agents/deep/jobControl';
import { getActorOwnerSubject } from '../rag/service';
import { resolveDefaultModels } from '../search/executeSearch';
import { resolvePublicOrigin } from '../a2a';
import { resolveRoleLLM } from '../models/roles';
import BaseLLM from '../models/base/llm';
import type { Tool as InternalTool } from '../models/types';
import { runWebLookup } from '../search/webLookup';
import {
  A2UI_EXTENSION_URI,
  A2UI_MIME_TYPE,
  A2UI_PROTOCOL_VERSION,
  A2UI_STANDARD_CATALOG_ID,
  isA2UIRequested,
  planToA2UISurface,
  richUIBlockToA2UISurface,
  subagentBoardToA2UISurface,
  webLookupToA2UISurface,
} from '../a2ui';
import { dbRepo } from '../db';
import { parseJsonBody } from '../utils/parseJsonBody';
import {
  authenticateApiKey,
  extractApiKeyFromRequest,
  hasScopes,
  requireApiKeyOrSession,
} from '../auth/apiKeys';
import type {
  Block,
  ChatTurnMessage,
  ResearchBlock,
  ResearchPlanBlockData,
  RichUIBlockData,
  SourceBlock,
  SubagentBoardBlockData,
  TextBlock,
  TraceBlock,
  UIBlock,
} from '../types';

export type ThinkingLevel = 'auto' | 'off' | 'low' | 'medium' | 'high';

export type AgUiPresetMode =
  | 'auto'
  | 'fast'
  | 'balanced'
  | 'quality'
  | 'deep'
  | 'web-search';

export const VALID_AGUI_PRESETS: readonly AgUiPresetMode[] = [
  'auto',
  'fast',
  'balanced',
  'quality',
  'deep',
  'web-search',
] as const;

export interface AgUiSharedState {
  effort: EffortMode;
  mode: 'research' | 'web-search';
  sources: SearchSources[];
  jobId: string | null;
  plan: ResearchPlanBlockData | null;
  subagents: SubagentBoardBlockData['subagents'];
  citations: {
    index: number;
    title: string;
    url: string;
    snippet?: string;
  }[];
  uiBlocks: Record<string, any>[];
  trace: Record<string, any> | null;
}

export interface ParsedAgUiRun {
  threadId: string;
  runId: string;
  parentRunId?: string;
  protocolVersion: string;
  mode: 'research' | 'web-search';
  effort: EffortMode;
  requestedAutoEffort?: boolean;
  sources: SearchSources[];
  mcpServerIds?: string[];
  followUp: string;
  chatHistory: ChatTurnMessage[];
  systemInstructions: string;
  tools: AgUiTool[];
  context: Context[];
  hasTrailingToolResults: boolean;
  reviewPlanFirst: boolean;
  disableTimeouts: boolean;
  maxDurationSeconds?: number;
  thinkingLevel: ThinkingLevel;
  ragCollection?: string;
  saveToCollection?: string;
  piiScrub: boolean;
  webSearchLimit: number;
  webSearchRerank: boolean;
  webSearchSummarize: boolean;
  enableA2UI: boolean;
  resume: ResumeEntry[];
  rawInput: RunAgentInput;
}

/**
 * Tracks AG-UI runs paused at the Plan Approval Gate so a subsequent
 * `RunAgentInput` with `resume: [{ interruptId: "plan_approval:<jobId>", ... }]`
 * can immediately approve/cancel the orchestrator and re-attach to the live session.
 */
interface PendingAgUiInterrupt {
  interruptId: string;
  jobId: string;
  sessionId: string;
  threadId: string;
  messageId: string;
  effort: EffortMode;
  sources: SearchSources[];
  createdAt: number;
}

const g = globalThis as unknown as {
  __afRschAgUiPendingInterrupts?: Map<string, PendingAgUiInterrupt>;
};

const pendingInterrupts =
  g.__afRschAgUiPendingInterrupts ??
  (g.__afRschAgUiPendingInterrupts = new Map<string, PendingAgUiInterrupt>());

export function registerPendingAgUiInterrupt(entry: PendingAgUiInterrupt): void {
  pendingInterrupts.set(entry.interruptId, entry);
  // Prune entries older than 2 hours
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [k, v] of pendingInterrupts.entries()) {
    if (v.createdAt < cutoff) pendingInterrupts.delete(k);
  }
}

export function getPendingAgUiInterrupt(
  interruptId: string,
): PendingAgUiInterrupt | undefined {
  return pendingInterrupts.get(interruptId);
}

export function clearPendingAgUiInterrupt(interruptId: string): void {
  pendingInterrupts.delete(interruptId);
}

/**
 * Incrementally splits streamed markdown containing `<think>...</think>` blocks
 * into typed `{ kind: 'reasoning' | 'text', delta }` chunks, safely buffering
 * partial tag prefixes across arbitrary chunk boundaries.
 */
export class ThinkingStreamSplitter {
  private inThinking = false;
  private buffer = '';

  push(chunk: string): { kind: 'reasoning' | 'text'; delta: string }[] {
    if (!chunk) return [];
    this.buffer += chunk;
    const out: { kind: 'reasoning' | 'text'; delta: string }[] = [];

    const openTag = '<think>';
    const closeTag = '</think>';

    while (this.buffer.length > 0) {
      const target = this.inThinking ? closeTag : openTag;
      const idx = this.buffer.indexOf(target);

      if (idx !== -1) {
        if (idx > 0) {
          out.push({
            kind: this.inThinking ? 'reasoning' : 'text',
            delta: this.buffer.slice(0, idx),
          });
        }
        this.buffer = this.buffer.slice(idx + target.length);
        this.inThinking = !this.inThinking;
        continue;
      }

      // Check if buffer ends with a partial prefix of target tag
      let holdBack = 0;
      const maxCheck = Math.min(this.buffer.length, target.length - 1);
      for (let len = maxCheck; len >= 1; len--) {
        if (this.buffer.endsWith(target.slice(0, len))) {
          holdBack = len;
          break;
        }
      }

      const emitLen = this.buffer.length - holdBack;
      if (emitLen > 0) {
        out.push({
          kind: this.inThinking ? 'reasoning' : 'text',
          delta: this.buffer.slice(0, emitLen),
        });
        this.buffer = this.buffer.slice(emitLen);
      }
      break;
    }

    return out;
  }

  flush(): { kind: 'reasoning' | 'text'; delta: string }[] {
    if (!this.buffer) return [];
    const rest = this.buffer;
    this.buffer = '';
    return [{ kind: this.inThinking ? 'reasoning' : 'text', delta: rest }];
  }
}

/**
 * Converts a JSON Schema object from an AG-UI frontend `Tool.parameters`
 * declaration into a `z.ZodObject<any>` so `BaseLLM.generateText` (which
 * serializes tools via `z.toJSONSchema`) preserves property types, enums,
 * descriptions, and required constraints cleanly.
 */
function jsonSchemaPropToZod(prop: any): z.ZodTypeAny {
  if (!prop || typeof prop !== 'object') return z.any();

  let schema: z.ZodTypeAny;
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    const strValues = prop.enum.map((v: any) => String(v)) as [
      string,
      ...string[],
    ];
    schema = z.enum(strValues);
  } else {
    switch (prop.type) {
      case 'string':
        schema = z.string();
        break;
      case 'number':
        schema = z.number();
        break;
      case 'integer':
        schema = z.number().int();
        break;
      case 'boolean':
        schema = z.boolean();
        break;
      case 'array':
        schema = z.array(jsonSchemaPropToZod(prop.items));
        break;
      case 'object':
        schema = jsonSchemaToZodObject(prop);
        break;
      default:
        schema = z.any();
        break;
    }
  }

  if (typeof prop.description === 'string' && prop.description.trim()) {
    schema = schema.describe(prop.description.trim());
  }
  return schema;
}

export function jsonSchemaToZodObject(
  parameters?: Record<string, any>,
): z.ZodObject<any> {
  const properties =
    parameters &&
    typeof parameters === 'object' &&
    parameters.properties &&
    typeof parameters.properties === 'object'
      ? parameters.properties
      : {};
  const required = new Set<string>(
    Array.isArray(parameters?.required)
      ? parameters.required.map((r: any) => String(r))
      : [],
  );

  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, prop] of Object.entries(properties)) {
    let field = jsonSchemaPropToZod(prop);
    if (!required.has(key)) {
      field = field.optional();
    }
    shape[key] = field;
  }

  return z.object(shape);
}

function extractMessageText(msg: AgUiMessage): string {
  const content: any = (msg as any).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text' && typeof part.text === 'string') {
          return part.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

const VALID_SOURCES = new Set<SearchSources>([
  'web',
  'academic',
  'discussions',
  'research_kb',
  'mcp',
]);

function normalizeSources(raw: unknown): SearchSources[] {
  if (!Array.isArray(raw)) return ['web'];
  const filtered = raw.filter(
    (s): s is SearchSources =>
      typeof s === 'string' && VALID_SOURCES.has(s as SearchSources),
  );
  return filtered.length > 0 ? filtered : ['web'];
}

/**
 * Parses and validates an incoming AG-UI `RunAgentInput` payload.
 */
export function parseAgUiRunInput(
  rawBody: unknown,
  presetMode?: AgUiPresetMode,
): { ok: true; data: ParsedAgUiRun } | { ok: false; error: string } {
  if (!rawBody || typeof rawBody !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const body = rawBody as Record<string, any>;
  const threadId =
    typeof body.threadId === 'string' && body.threadId.trim()
      ? body.threadId.trim()
      : crypto.randomBytes(16).toString('hex');
  const runId =
    typeof body.runId === 'string' && body.runId.trim()
      ? body.runId.trim()
      : crypto.randomBytes(8).toString('hex');
  const parentRunId =
    typeof body.parentRunId === 'string' && body.parentRunId.trim()
      ? body.parentRunId.trim()
      : undefined;
  const protocolVersion =
    typeof body.protocolVersion === 'string' && body.protocolVersion.trim()
      ? body.protocolVersion.trim()
      : PROTOCOL_VERSION;

  const messages: AgUiMessage[] = Array.isArray(body.messages)
    ? body.messages
    : [];
  const tools: AgUiTool[] = Array.isArray(body.tools) ? body.tools : [];
  const context: Context[] = Array.isArray(body.context) ? body.context : [];
  const resume: ResumeEntry[] = Array.isArray(body.resume) ? body.resume : [];
  const forwarded =
    body.forwardedProps && typeof body.forwardedProps === 'object'
      ? (body.forwardedProps as Record<string, any>)
      : {};
  const state =
    body.state && typeof body.state === 'object'
      ? (body.state as Record<string, any>)
      : {};

  const requestedModeRaw =
    presetMode ??
    forwarded.mode ??
    forwarded.effort ??
    state.mode ??
    state.effort ??
    'balanced';

  const isWebSearch =
    String(requestedModeRaw).toLowerCase() === 'web-search' ||
    String(requestedModeRaw).toLowerCase() === 'web_search';

  const requestedAutoEffort =
    !isWebSearch && String(requestedModeRaw).toLowerCase() === 'auto';

  const effort: EffortMode = isWebSearch
    ? 'fast'
    : requestedAutoEffort
      ? 'balanced'
      : normalizeEffortMode(String(requestedModeRaw));

  const sources = normalizeSources(forwarded.sources ?? state.sources);
  const rawMcpServerIds = forwarded.mcpServerIds ?? state.mcpServerIds;
  const mcpServerIds = Array.isArray(rawMcpServerIds)
    ? Array.from(
        new Set(
          rawMcpServerIds.map((id: any) => String(id).trim()).filter(Boolean),
        ),
      )
    : undefined;

  // Extract system / developer instructions and context entries
  const sysParts: string[] = [];
  const explicitSys =
    typeof forwarded.systemInstructions === 'string'
      ? forwarded.systemInstructions.trim()
      : '';
  if (explicitSys) sysParts.push(explicitSys);

  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') {
      const txt = extractMessageText(m).trim();
      if (txt) sysParts.push(txt);
    }
  }
  for (const ctx of context) {
    if (ctx && typeof ctx.description === 'string') {
      const valStr =
        typeof ctx.value === 'string' ? ctx.value : JSON.stringify(ctx.value);
      sysParts.push(`[Client context: ${ctx.description}]\n${valStr}`);
    }
  }

  // Convert conversation messages into ChatTurnMessage[] + latest followUp
  const turns: ChatTurnMessage[] = [];
  let lastUserIndex = -1;
  let lastNonSystemRole: string | null = null;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'system' || m.role === 'developer' || m.role === 'activity') {
      continue;
    }
    lastNonSystemRole = m.role;
    const text = extractMessageText(m).trim();

    if (m.role === 'user') {
      lastUserIndex = turns.length;
      turns.push({ role: 'user', content: text });
    } else if (m.role === 'assistant') {
      const toolCalls = Array.isArray((m as any).toolCalls)
        ? (m as any).toolCalls
        : [];
      const tcSummary =
        toolCalls.length > 0
          ? toolCalls
              .map(
                (tc: any) =>
                  `[Called frontend tool ${tc.function?.name || tc.name || 'tool'}(${tc.function?.arguments || '{}'})]`,
              )
              .join('\n')
          : '';
      const combined = [text, tcSummary].filter(Boolean).join('\n');
      if (combined) {
        turns.push({ role: 'assistant', content: combined });
      }
    } else if (m.role === 'tool') {
      const toolCallId = (m as any).toolCallId || 'unknown';
      const content = text || '(empty tool result)';
      turns.push({
        role: 'user',
        content: `[Frontend tool result for ${toolCallId}]: ${content}`,
      });
    }
  }

  const hasTrailingToolResults = lastNonSystemRole === 'tool';

  let followUp = '';
  let chatHistory: ChatTurnMessage[] = [];

  if (resume.length > 0) {
    // Resume turn doesn't require a new user prompt
    followUp =
      lastUserIndex >= 0 ? turns[lastUserIndex].content : 'Resume research';
    chatHistory = turns.slice(0, Math.max(0, lastUserIndex));
  } else if (hasTrailingToolResults && lastUserIndex >= 0) {
    // Client returned frontend tool results for the latest user question:
    // keep prior history + tool results in chatHistory, and combine the user question + tool results as followUp
    const toolResultSuffix = turns
      .slice(lastUserIndex + 1)
      .filter((t) => t.content.startsWith('[Frontend tool result'))
      .map((t) => t.content)
      .join('\n');
    const origQuestion = turns[lastUserIndex].content;
    followUp = toolResultSuffix
      ? `${origQuestion}\n\n${toolResultSuffix}`
      : origQuestion;
    chatHistory = turns.slice(0, lastUserIndex);
  } else if (lastUserIndex >= 0) {
    followUp = turns[lastUserIndex].content;
    chatHistory = turns.slice(0, lastUserIndex);
  } else if (typeof forwarded.query === 'string' && forwarded.query.trim()) {
    followUp = forwarded.query.trim();
  }

  if (!followUp && resume.length === 0) {
    return {
      ok: false,
      error: 'AG-UI RunAgentInput requires at least one user message or resume entry.',
    };
  }

  const rawMaxDur =
    forwarded.maxDurationSeconds ?? state.maxDurationSeconds ?? undefined;
  const maxDurationSeconds =
    typeof rawMaxDur === 'number' && Number.isFinite(rawMaxDur)
      ? Math.max(0, Math.min(7200, Math.floor(rawMaxDur)))
      : undefined;

  const thinkingRaw = String(
    forwarded.thinkingLevel ?? state.thinkingLevel ?? 'auto',
  ).toLowerCase();
  const thinkingLevel: ThinkingLevel =
    thinkingRaw === 'off' ||
    thinkingRaw === 'low' ||
    thinkingRaw === 'medium' ||
    thinkingRaw === 'high'
      ? (thinkingRaw as ThinkingLevel)
      : 'auto';

  const rawLimit = Number(forwarded.limit ?? state.limit ?? 10);
  const webSearchLimit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(30, Math.floor(rawLimit)))
    : 10;

  return {
    ok: true,
    data: {
      threadId,
      runId,
      parentRunId,
      protocolVersion,
      mode: isWebSearch ? 'web-search' : 'research',
      effort,
      requestedAutoEffort,
      sources,
      mcpServerIds,
      followUp,
      chatHistory,
      systemInstructions: sysParts.length > 0 ? sysParts.join('\n\n') : 'None',
      tools,
      context,
      hasTrailingToolResults,
      reviewPlanFirst: Boolean(
        forwarded.reviewPlanFirst ?? state.reviewPlanFirst ?? false,
      ),
      disableTimeouts:
        Boolean(forwarded.disableTimeouts ?? state.disableTimeouts ?? false) ||
        maxDurationSeconds === 0,
      maxDurationSeconds,
      thinkingLevel,
      ragCollection:
        typeof (forwarded.ragCollection ?? state.ragCollection) === 'string'
          ? String(forwarded.ragCollection ?? state.ragCollection).trim() ||
            undefined
          : undefined,
      saveToCollection:
        typeof (forwarded.saveToCollection ?? state.saveToCollection) === 'string'
          ? String(forwarded.saveToCollection ?? state.saveToCollection).trim() ||
            undefined
          : undefined,
      piiScrub: Boolean(forwarded.piiScrub ?? state.piiScrub ?? false),
      webSearchLimit,
      webSearchRerank:
        forwarded.rerank !== undefined
          ? Boolean(forwarded.rerank)
          : state.rerank !== undefined
            ? Boolean(state.rerank)
            : true,
      webSearchSummarize:
        forwarded.summarize !== undefined
          ? Boolean(forwarded.summarize)
          : state.summarize !== undefined
            ? Boolean(state.summarize)
            : true,
      enableA2UI: Boolean(forwarded.a2ui ?? state.a2ui ?? false),
      resume,
      rawInput: {
        threadId,
        runId,
        protocolVersion,
        parentRunId,
        state,
        messages,
        tools,
        context,
        forwardedProps: forwarded,
        ...(resume.length > 0 ? { resume } : {}),
      },
    },
  };
}

/**
 * Builds the AG-UI v1.0 `AgentCapabilities` discovery payload served on
 * `GET /api/ag-ui` and `GET /api/ag-ui/[mode]`.
 */
export function buildAgUiCapabilities(
  origin: string,
  presetMode?: AgUiPresetMode,
): AgentCapabilities & {
  protocolVersion: string;
  endpoint: string;
  presetModes: readonly AgUiPresetMode[];
  defaultEffort: string;
  a2ui: {
    supported: boolean;
    version: string;
    extensionUri: string;
    mimeType: string;
    catalogId: string;
  };
} {
  const suffix = presetMode ? `/${presetMode}` : '';
  return {
    protocolVersion: PROTOCOL_VERSION,
    endpoint: `${origin}/api/ag-ui${suffix}`,
    presetModes: VALID_AGUI_PRESETS,
    defaultEffort: presetMode || 'balanced',
    a2ui: {
      supported: true,
      version: A2UI_PROTOCOL_VERSION,
      extensionUri: A2UI_EXTENSION_URI,
      mimeType: A2UI_MIME_TYPE,
      catalogId: A2UI_STANDARD_CATALOG_ID,
    },
    identity: {
      name: presetMode ? `af-rsch (${presetMode})` : 'af-rsch',
      type: 'research-agent',
    },
    transport: {
      streaming: true,
      resumable: true,
    },
    tools: {
      supported: true,
      clientProvided: true,
      parallelCalls: true,
    },
    state: {
      snapshots: true,
      deltas: true,
    },
    reasoning: {
      supported: true,
      streaming: true,
    },
    multiAgent: {
      supported: true,
      delegation: true,
      subagents: [
        {
          name: 'web_researcher',
          description: 'Web search and live page extraction specialist.',
        },
        {
          name: 'academic_analyst',
          description: 'Academic and technical literature specialist.',
        },
        {
          name: 'kb_and_mcp',
          description: 'Internal Research KB and external MCP specialist.',
        },
        {
          name: 'fact_verifier',
          description: 'Cross-source claim verification and gap analysis.',
        },
      ],
    },
    humanInTheLoop: {
      interrupts: true,
      approvals: true,
    },
  };
}

/**
 * Tier 2: When an AG-UI client declares frontend `tools`, performs a fast
 * tool-selection pass before launching heavy research. If the LLM chooses to
 * invoke client-side tools, returns those tool calls so the stream can emit
 * `TOOL_CALL_*` + `RUN_FINISHED (pendingToolCallIds)` and let the client
 * execute them locally.
 */
export async function runAgUiFrontendToolPass(params: {
  llm: BaseLLM<any>;
  tools: AgUiTool[];
  followUp: string;
  chatHistory: ChatTurnMessage[];
  systemInstructions: string;
}): Promise<{
  toolCalls: { id: string; name: string; arguments: Record<string, any> }[];
  assistantText: string;
}> {
  if (params.tools.length === 0) {
    return { toolCalls: [], assistantText: '' };
  }

  const mappedTools: InternalTool[] = params.tools.map((t) => ({
    name: t.name,
    description: t.description || `Client-side tool: ${t.name}`,
    schema: jsonSchemaToZodObject(t.parameters),
  }));

  const systemPrompt = [
    'You are the front-door tool router for af-rsch (an AI research agent).',
    'The connected AG-UI client has provided frontend tools you may call ONLY if the user request specifically requires interacting with the client UI, reading client-side state, or executing a client-only action.',
    'If the user is asking a general research, factual, web search, or knowledge question that does NOT require calling one of these client tools, respond with NO tool calls (just an empty or brief acknowledgment) so the research pipeline runs.',
    params.systemInstructions && params.systemInstructions !== 'None'
      ? `Additional client context:\n${params.systemInstructions}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const result = await params.llm.generateText({
    messages: [
      { role: 'system', content: systemPrompt },
      ...params.chatHistory.slice(-10),
      { role: 'user', content: params.followUp },
    ],
    tools: mappedTools,
    options: { temperature: 0.1, maxTokens: 512 },
  });

  const validNames = new Set(params.tools.map((t) => t.name));
  const toolCalls = (result.toolCalls || [])
    .filter((tc) => validNames.has(tc.name))
    .map((tc) => ({
      id: tc.id || `tc_${crypto.randomBytes(6).toString('hex')}`,
      name: tc.name,
      arguments: tc.arguments || {},
    }));

  return {
    toolCalls,
    assistantText: result.content || '',
  };
}

/**
 * Pure event translator bridging `SessionManager` blocks/patches into
 * spec-compliant AG-UI v1.0 events (`@ag-ui/core`).
 */
export class AgUiSessionBridge {
  private state: AgUiSharedState;
  private emittedBlocks = new Map<string, Block>();
  private textLengths = new Map<string, number>();
  private subagentStates = new Map<
    string,
    { status: string; role: string; objective: string }
  >();
  private researchStepEmitted = new Set<string>();
  private splitter = new ThinkingStreamSplitter();
  private activeStep: string | null = null;
  private textStarted = false;
  private reasoningStarted = false;
  private reasoningMessageId: string;
  private assistantMessageId: string;
  private pausedForApproval = false;

  constructor(
    private readonly opts: {
      threadId: string;
      runId: string;
      effort: EffortMode;
      sources: SearchSources[];
      sessionId: string;
      messageId: string;
      enableInterrupts: boolean;
      enableA2UI?: boolean;
      emit: (event: BaseEvent) => void;
      onInterrupt?: (interruptId: string, jobId: string) => void;
    },
  ) {
    this.assistantMessageId = `msg_${opts.runId}`;
    this.reasoningMessageId = `rsn_${opts.runId}`;
    this.state = {
      effort: opts.effort,
      mode: 'research',
      sources: opts.sources,
      jobId: null,
      plan: null,
      subagents: [],
      citations: [],
      uiBlocks: [],
      trace: null,
    };
  }

  isPausedForApproval(): boolean {
    return this.pausedForApproval;
  }

  start(initialSnapshot = true): void {
    this.opts.emit({
      type: EventType.RUN_STARTED,
      timestamp: Date.now(),
      threadId: this.opts.threadId,
      runId: this.opts.runId,
      protocolVersion: PROTOCOL_VERSION,
    });
    if (initialSnapshot) {
      this.opts.emit({
        type: EventType.STATE_SNAPSHOT,
        timestamp: Date.now(),
        snapshot: structuredClone(this.state),
      });
    }
    this.transitionStep('research');
  }

  /** Used on a resumed turn where RUN_STARTED was already emitted. */
  startResume(): void {
    this.opts.emit({
      type: EventType.STATE_SNAPSHOT,
      timestamp: Date.now(),
      snapshot: structuredClone(this.state),
    });
    this.transitionStep('research');
  }

  private transitionStep(nextStep: string | null): void {
    if (this.activeStep === nextStep) return;
    if (this.activeStep) {
      this.opts.emit({
        type: EventType.STEP_FINISHED,
        timestamp: Date.now(),
        stepName: this.activeStep,
      });
    }
    this.activeStep = nextStep;
    if (nextStep) {
      this.opts.emit({
        type: EventType.STEP_STARTED,
        timestamp: Date.now(),
        stepName: nextStep,
      });
    }
  }

  private updateState(mutator: (draft: AgUiSharedState) => void): void {
    const prev = structuredClone(this.state);
    const next = structuredClone(this.state);
    mutator(next);
    const patch = createPatch(prev, next);
    this.state = next;
    if (patch.length > 0) {
      this.opts.emit({
        type: EventType.STATE_DELTA,
        timestamp: Date.now(),
        delta: patch as any,
      });
    }
  }

  private emitReasoningDelta(delta: string): void {
    if (!delta) return;
    if (!this.reasoningStarted) {
      this.reasoningStarted = true;
      this.opts.emit({
        type: EventType.REASONING_START,
        timestamp: Date.now(),
        messageId: this.reasoningMessageId,
      });
      this.opts.emit({
        type: EventType.REASONING_MESSAGE_START,
        timestamp: Date.now(),
        messageId: this.reasoningMessageId,
        role: 'reasoning',
      });
    }
    this.opts.emit({
      type: EventType.REASONING_MESSAGE_CONTENT,
      timestamp: Date.now(),
      messageId: this.reasoningMessageId,
      delta,
    });
  }

  private closeReasoningIfOpen(): void {
    if (!this.reasoningStarted) return;
    this.reasoningStarted = false;
    this.opts.emit({
      type: EventType.REASONING_MESSAGE_END,
      timestamp: Date.now(),
      messageId: this.reasoningMessageId,
    });
    this.opts.emit({
      type: EventType.REASONING_END,
      timestamp: Date.now(),
      messageId: this.reasoningMessageId,
    });
  }

  private emitTextDelta(delta: string): void {
    if (!delta) return;
    this.closeReasoningIfOpen();
    if (!this.textStarted) {
      this.textStarted = true;
      this.opts.emit({
        type: EventType.TEXT_MESSAGE_START,
        timestamp: Date.now(),
        messageId: this.assistantMessageId,
        role: 'assistant',
      });
    }
    this.opts.emit({
      type: EventType.TEXT_MESSAGE_CONTENT,
      timestamp: Date.now(),
      messageId: this.assistantMessageId,
      delta,
    });
  }

  private closeTextIfOpen(): void {
    if (!this.textStarted) return;
    this.textStarted = false;
    this.opts.emit({
      type: EventType.TEXT_MESSAGE_END,
      timestamp: Date.now(),
      messageId: this.assistantMessageId,
    });
  }

  private handleTextUpdate(block: TextBlock): void {
    const prevLen = this.textLengths.get(block.id) ?? 0;
    const text = typeof block.data === 'string' ? block.data : '';
    if (text.length <= prevLen) return;
    const delta = text.slice(prevLen);
    this.textLengths.set(block.id, text.length);

    const parts = this.splitter.push(delta);
    for (const part of parts) {
      if (part.kind === 'reasoning') {
        this.emitReasoningDelta(part.delta);
      } else {
        this.emitTextDelta(part.delta);
      }
    }
  }

  private handleResearchBlock(block: ResearchBlock): void {
    const steps = Array.isArray(block.data?.subSteps)
      ? block.data.subSteps
      : [];
    for (const step of steps) {
      if (!step?.id || this.researchStepEmitted.has(step.id)) continue;
      this.researchStepEmitted.add(step.id);

      if (step.type === 'searching') {
        const tcId = `tc_${step.id}`;
        this.opts.emit({
          type: EventType.TOOL_CALL_START,
          timestamp: Date.now(),
          toolCallId: tcId,
          toolCallName: 'web_search',
          parentMessageId: this.assistantMessageId,
        });
        this.opts.emit({
          type: EventType.TOOL_CALL_ARGS,
          timestamp: Date.now(),
          toolCallId: tcId,
          delta: JSON.stringify({ queries: step.searching || [] }),
        });
        this.opts.emit({
          type: EventType.TOOL_CALL_END,
          timestamp: Date.now(),
          toolCallId: tcId,
        });
        this.opts.emit({
          type: EventType.TOOL_CALL_RESULT,
          timestamp: Date.now(),
          messageId: `tr_${step.id}`,
          toolCallId: tcId,
          role: 'tool',
          content: JSON.stringify({ status: 'dispatched', queries: step.searching || [] }),
        });
      } else if (step.type === 'reading') {
        const tcId = `tc_${step.id}`;
        const urls = (step.reading || []).map((c: any) => c?.metadata?.url).filter(Boolean);
        this.opts.emit({
          type: EventType.TOOL_CALL_START,
          timestamp: Date.now(),
          toolCallId: tcId,
          toolCallName: 'scrape_urls',
          parentMessageId: this.assistantMessageId,
        });
        this.opts.emit({
          type: EventType.TOOL_CALL_ARGS,
          timestamp: Date.now(),
          toolCallId: tcId,
          delta: JSON.stringify({ urls }),
        });
        this.opts.emit({
          type: EventType.TOOL_CALL_END,
          timestamp: Date.now(),
          toolCallId: tcId,
        });
        this.opts.emit({
          type: EventType.TOOL_CALL_RESULT,
          timestamp: Date.now(),
          messageId: `tr_${step.id}`,
          toolCallId: tcId,
          role: 'tool',
          content: JSON.stringify({ count: urls.length }),
        });
      }
    }
  }

  private handleUIBlock(block: UIBlock): void {
    const data = block.data;
    if (!data || typeof data !== 'object') return;

    if (data.kind === 'plan') {
      const planData = data as ResearchPlanBlockData;
      this.updateState((draft) => {
        draft.jobId = planData.jobId;
        draft.plan = planData;
      });
      this.opts.emit({
        type: EventType.ACTIVITY_SNAPSHOT,
        timestamp: Date.now(),
        messageId: block.id,
        activityType: 'research_plan',
        content: planData as unknown as Record<string, any>,
        replace: true,
      });

      if (this.opts.enableA2UI) {
        const a2ui = planToA2UISurface(planData);
        this.opts.emit({
          type: EventType.CUSTOM,
          timestamp: Date.now(),
          name: 'a2ui.messages',
          value: {
            version: A2UI_PROTOCOL_VERSION,
            mimeType: A2UI_MIME_TYPE,
            surfaceId: a2ui.surfaceId,
            messages: a2ui.messages,
          },
        });
      }

      // Tier 2 HITL: pause AG-UI turn on Plan Approval Gate and emit interrupt outcome
      if (
        this.opts.enableInterrupts &&
        planData.awaitingApproval &&
        planData.jobId &&
        !this.pausedForApproval
      ) {
        this.pausedForApproval = true;
        const interruptId = `plan_approval:${planData.jobId}`;
        registerPendingAgUiInterrupt({
          interruptId,
          jobId: planData.jobId,
          sessionId: this.opts.sessionId,
          threadId: this.opts.threadId,
          messageId: this.opts.messageId,
          effort: this.opts.effort,
          sources: this.opts.sources,
          createdAt: Date.now(),
        });
        this.transitionStep(null);
        this.opts.emit({
          type: EventType.RUN_FINISHED,
          timestamp: Date.now(),
          threadId: this.opts.threadId,
          runId: this.opts.runId,
          outcome: {
            type: 'interrupt',
            interrupts: [
              {
                id: interruptId,
                reason: 'plan_approval',
                message:
                  'Review and approve (or edit) the proposed research plan before subagents launch.',
                responseSchema: {
                  type: 'object',
                  properties: {
                    approved: {
                      type: 'boolean',
                      description: 'Set true to proceed or false to cancel.',
                    },
                    editedPlan: {
                      type: 'object',
                      description: 'Optional edited ResearchPlan object.',
                    },
                  },
                  required: ['approved'],
                },
                metadata: {
                  jobId: planData.jobId,
                  plan: planData,
                },
              },
            ],
          },
        });
        this.opts.onInterrupt?.(interruptId, planData.jobId);
      }
      return;
    }

    if (data.kind === 'subagent_board') {
      const board = data as SubagentBoardBlockData;
      this.updateState((draft) => {
        draft.jobId = board.jobId;
        draft.subagents = board.subagents;
      });
      this.opts.emit({
        type: EventType.ACTIVITY_SNAPSHOT,
        timestamp: Date.now(),
        messageId: block.id,
        activityType: 'subagent_board',
        content: board as unknown as Record<string, any>,
        replace: true,
      });

      if (this.opts.enableA2UI) {
        const a2ui = subagentBoardToA2UISurface(board);
        this.opts.emit({
          type: EventType.CUSTOM,
          timestamp: Date.now(),
          name: 'a2ui.messages',
          value: {
            version: A2UI_PROTOCOL_VERSION,
            mimeType: A2UI_MIME_TYPE,
            surfaceId: a2ui.surfaceId,
            messages: a2ui.messages,
          },
        });
      }

      // Emit native AG-UI SUBAGENT_STARTED / SUBAGENT_FINISHED / SUBAGENT_ERROR transitions
      for (const sa of board.subagents || []) {
        const prev = this.subagentStates.get(sa.id);
        if (!prev) {
          this.subagentStates.set(sa.id, {
            status: sa.status,
            role: sa.specialist,
            objective: sa.goal,
          });
          this.opts.emit({
            type: EventType.SUBAGENT_STARTED,
            timestamp: Date.now(),
            subagentRunId: sa.id,
            name: sa.specialist,
            description: sa.goal,
            parentMessageId: this.assistantMessageId,
          });
        }
        if (!prev || prev.status !== sa.status) {
          this.subagentStates.set(sa.id, {
            status: sa.status,
            role: sa.specialist,
            objective: sa.goal,
          });
          if (sa.status === 'completed' || sa.status === 'cancelled') {
            this.opts.emit({
              type: EventType.SUBAGENT_FINISHED,
              timestamp: Date.now(),
              subagentRunId: sa.id,
              result: {
                stepsUsed: sa.stepsUsed,
                pagesRead: sa.pagesRead,
                summary: sa.summary,
              },
              outcome: { type: 'success' },
            });
          } else if (sa.status === 'failed') {
            this.opts.emit({
              type: EventType.SUBAGENT_ERROR,
              timestamp: Date.now(),
              subagentRunId: sa.id,
              message: sa.error || 'Subagent failed',
              code: 'failed',
            });
          }
        }
      }
      return;
    }

    // Rich Generative UI block: comparison_table, chart, diagram, artifact
    const uiObj = { id: block.id, ...data };
    this.updateState((draft) => {
      const idx = draft.uiBlocks.findIndex((b) => b.id === block.id);
      if (idx >= 0) draft.uiBlocks[idx] = uiObj;
      else draft.uiBlocks.push(uiObj);
    });
    this.opts.emit({
      type: EventType.CUSTOM,
      timestamp: Date.now(),
      name: 'af_rsch.ui_block',
      value: uiObj,
    });

    if (this.opts.enableA2UI) {
      const a2ui = richUIBlockToA2UISurface(
        block.id,
        data as RichUIBlockData,
      );
      this.opts.emit({
        type: EventType.CUSTOM,
        timestamp: Date.now(),
        name: 'a2ui.messages',
        value: {
          version: A2UI_PROTOCOL_VERSION,
          mimeType: A2UI_MIME_TYPE,
          surfaceId: a2ui.surfaceId,
          messages: a2ui.messages,
        },
      });
    }
  }

  private handleSourceBlock(block: SourceBlock): void {
    const citations = (block.data || []).map((c, idx) => ({
      index: idx + 1,
      title: c?.metadata?.title || c?.metadata?.url || `Source ${idx + 1}`,
      url: c?.metadata?.url || '',
      snippet: (c?.content || '').slice(0, 260),
    }));
    this.updateState((draft) => {
      draft.citations = citations;
    });
    this.opts.emit({
      type: EventType.CUSTOM,
      timestamp: Date.now(),
      name: 'af_rsch.sources',
      value: citations,
    });
  }

  private handleTraceBlock(block: TraceBlock): void {
    this.updateState((draft) => {
      draft.trace = block.data as unknown as Record<string, any>;
    });
    this.opts.emit({
      type: EventType.CUSTOM,
      timestamp: Date.now(),
      name: 'af_rsch.trace',
      value: block.data,
    });
  }

  onSessionEvent(event: string, data: any): void {
    if (this.pausedForApproval) return;

    if (event === 'data') {
      if (data?.type === 'block' && data.block) {
        const blk = structuredClone(data.block) as Block;
        this.emittedBlocks.set(blk.id, blk);
        this.dispatchBlock(blk);
      } else if (data?.type === 'updateBlock' && data.blockId) {
        const existing = this.emittedBlocks.get(data.blockId);
        if (existing) {
          // SessionManager already mutated its block; apply patch to our cloned copy
          for (const op of data.patch || []) {
            if (op.op === 'replace' && op.path === '/data') {
              (existing as any).data = structuredClone(op.value);
            } else if (op.op === 'replace' && op.path === '/data/subSteps') {
              (existing as any).data = {
                ...(existing as any).data,
                subSteps: structuredClone(op.value),
              };
            }
          }
          this.dispatchBlock(existing);
        }
      } else if (data?.type === 'researchComplete') {
        this.transitionStep('synthesis');
      }
    } else if (event === 'end') {
      const trailing = this.splitter.flush();
      for (const part of trailing) {
        if (part.kind === 'reasoning') this.emitReasoningDelta(part.delta);
        else this.emitTextDelta(part.delta);
      }
      this.closeReasoningIfOpen();
      this.closeTextIfOpen();
      this.transitionStep(null);
      this.opts.emit({
        type: EventType.RUN_FINISHED,
        timestamp: Date.now(),
        threadId: this.opts.threadId,
        runId: this.opts.runId,
        outcome: { type: 'success' },
      });
    } else if (event === 'error') {
      this.closeReasoningIfOpen();
      this.closeTextIfOpen();
      this.transitionStep(null);
      this.opts.emit({
        type: EventType.RUN_ERROR,
        timestamp: Date.now(),
        message:
          typeof data?.data === 'string'
            ? data.data
            : data?.message || 'Research run failed',
      });
    }
  }

  private dispatchBlock(blk: Block): void {
    if (blk.type === 'text') {
      if (this.activeStep === 'research') {
        this.transitionStep('synthesis');
      }
      this.handleTextUpdate(blk);
    } else if (blk.type === 'research') {
      this.handleResearchBlock(blk);
    } else if (blk.type === 'ui') {
      this.handleUIBlock(blk);
    } else if (blk.type === 'source') {
      this.handleSourceBlock(blk);
    } else if (blk.type === 'trace') {
      this.handleTraceBlock(blk);
    }
  }
}

/**
 * Authenticates an AG-UI request using the same convention as `/api/a2a`:
 * API keys require `"agui"` or `"search"` scope; browser sessions pass via OIDC cookie.
 */
export async function authorizeAgUiRequest(req: Request) {
  const auth = await requireApiKeyOrSession(req);
  if (!auth.ok) return auth;

  if (auth.apiKey) {
    const hasAgUi = hasScopes(auth.apiKey.scopes, ['agui']).ok;
    const hasSearch = hasScopes(auth.apiKey.scopes, ['search']).ok;
    if (!hasAgUi && !hasSearch) {
      return {
        ok: false as const,
        response: NextResponse.json(
          { error: 'forbidden: requires "agui" or "search" scope' },
          { status: 403 },
        ),
      };
    }
  }

  return auth;
}

export async function ensureAgUiChatExists(input: {
  id: string;
  userId: string | null;
  tenantId?: string | null;
  title: string;
  sources: SearchSources[];
  mcpServerIds?: string[];
}): Promise<void> {
  await dbRepo.ensureChatExists({
    id: input.id,
    userId: input.userId,
    tenantId: input.tenantId,
    title: input.title,
    createdAt: new Date().toISOString(),
    sources: input.sources,
    mcpServerIds: input.mcpServerIds ?? [],
    files: [],
  });
  await dbRepo.updateChatSources(input.id, input.sources, input.mcpServerIds);
}

/**
 * Handles `GET /api/ag-ui` and `GET /api/ag-ui/[mode]` capability discovery.
 */
export async function handleAgUiCapabilitiesGet(
  req: Request,
  presetMode?: AgUiPresetMode,
): Promise<Response> {
  // If a caller presents an API key on discovery (e.g. Android "Save & Test Connection"),
  // verify it so invalid/revoked keys fail fast with 401 instead of a false positive.
  const presentedKey = extractApiKeyFromRequest(req);
  if (presentedKey) {
    const check = await authenticateApiKey(req);
    if (!check.ok) {
      if (check.fromIntrospection && (check.status === 503 || check.status === 429)) {
        return NextResponse.json(
          {
            error: check.status === 503 ? 'auth_unavailable' : 'rate_limited',
            message: check.error,
          },
          {
            status: check.status,
            headers: { ...check.headers, 'cache-control': 'no-store' },
          },
        );
      }
      return NextResponse.json(
        { error: check.error },
        { status: check.status, headers: check.headers },
      );
    }
  }
  const origin = resolvePublicOrigin(req);
  return NextResponse.json(buildAgUiCapabilities(origin, presetMode), {
    headers: { 'Cache-Control': presentedKey ? 'no-store' : 'public, max-age=60' },
  });
}

/**
 * Handles `POST /api/ag-ui` and `POST /api/ag-ui/[mode]` AG-UI v1.0 SSE runs
 * (Tier 1 full streaming + Tier 2 frontend tools & HITL plan approval interrupts).
 */
export async function handleAgUiRunPost(
  req: Request,
  presetMode?: AgUiPresetMode,
): Promise<Response> {
  const auth = await authorizeAgUiRequest(req);
  if (!auth.ok) return auth.response;

  const parsedJson = await parseJsonBody<unknown>(req);
  if (!parsedJson.ok) return parsedJson.response;
  const rawBody = parsedJson.data;

  const parsed = parseAgUiRunInput(rawBody, presetMode);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  const input = parsed.data;
  if (
    input.saveToCollection &&
    auth.apiKey &&
    !hasScopes(auth.apiKey.scopes, ['rag:write']).ok
  ) {
    return NextResponse.json(
      { error: 'forbidden: requires "rag:write" scope for saveToCollection' },
      { status: 403 },
    );
  }
  const callerSubject = getActorOwnerSubject(auth.actor);
  const callerTenantId = normalizeTenantId(auth.actor.tenantId);

  const planResumePrecheck = input.resume.find(
    (r) =>
      typeof r?.interruptId === 'string' &&
      r.interruptId.startsWith('plan_approval:'),
  );
  if (planResumePrecheck) {
    const jobId = planResumePrecheck.interruptId.slice('plan_approval:'.length);
    const active = getActiveJob(jobId);
    const jobRecord = await dbRepo.getResearchJob(jobId).catch(() => null);
    if (!active && !jobRecord) {
      return NextResponse.json(
        { error: 'Research job not found' },
        { status: 404 },
      );
    }
    const jobTenantId = normalizeTenantId(active?.tenantId ?? jobRecord?.tenantId);
    const ownerSubject = active?.userId ?? jobRecord?.userId ?? null;
    if (
      jobTenantId !== callerTenantId ||
      (auth.actor.role !== 'admin' &&
        (!callerSubject || ownerSubject !== callerSubject))
    ) {
      return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    }
  } else {
    const existingChat = await dbRepo.findChatById(input.threadId);
    if (existingChat) {
      const chatTenantId = normalizeTenantId(existingChat.tenantId);
      if (
        chatTenantId !== callerTenantId ||
        (auth.actor.role !== 'admin' &&
          (!callerSubject || existingChat.userId !== callerSubject))
      ) {
        return NextResponse.json({ error: 'forbidden' }, { status: 403 });
      }
    }
  }

  const a2uiEnabled = isA2UIRequested(
    req,
    input.enableA2UI ? true : undefined,
  );
  const encoder = new EventEncoder({
    accept: req.headers.get('accept') || 'text/event-stream',
  });
  const textEncoder = new TextEncoder();
  const responseStream = new TransformStream();
  const writer = responseStream.writable.getWriter();

  let closed = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribeSession: (() => void) | null = null;

  const writeRaw = (chunk: string) => {
    if (closed) return;
    writer.write(textEncoder.encode(chunk)).catch(() => {
      closed = true;
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
    });
  };

  const emitEvent = (event: BaseEvent) => {
    if (closed) return;
    writeRaw(encoder.encodeSSE(event));
  };

  const closeStream = () => {
    if (closed) return;
    closed = true;
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (unsubscribeSession) {
      try {
        unsubscribeSession();
      } catch {}
      unsubscribeSession = null;
    }
    writer.close().catch(() => {});
  };

  keepaliveTimer = setInterval(() => {
    writeRaw(': keepalive\n\n');
  }, 15_000);
  if (typeof (keepaliveTimer as any).unref === 'function') {
    (keepaliveTimer as any).unref();
  }

  req.signal.addEventListener(
    'abort',
    () => {
      closeStream();
    },
    { once: true },
  );

  // Run execution asynchronously so the SSE Response starts streaming immediately
  void (async () => {
    try {
      // -----------------------------------------------------------------------
      // Tier 2A: Resume a paused Plan Approval Gate interrupt
      // -----------------------------------------------------------------------
      const planResume = input.resume.find(
        (r) =>
          typeof r?.interruptId === 'string' &&
          r.interruptId.startsWith('plan_approval:'),
      );
      if (planResume) {
        const jobId = planResume.interruptId.slice('plan_approval:'.length);
        const pending = getPendingAgUiInterrupt(planResume.interruptId);
        const approved =
          planResume.status === 'resolved' &&
          planResume.payload?.approved !== false;
        const editedPlan = planResume.payload?.editedPlan as
          | ResearchPlan
          | undefined;

        emitEvent({
          type: EventType.RUN_STARTED,
          timestamp: Date.now(),
          threadId: input.threadId,
          runId: input.runId,
          protocolVersion: PROTOCOL_VERSION,
        });

        clearPendingAgUiInterrupt(planResume.interruptId);

        if (!approved) {
          await dispatchJobControl(jobId, {
            action: 'cancel',
            reason: 'Cancelled via AG-UI plan approval interrupt',
          });
          emitEvent({
            type: EventType.RUN_FINISHED,
            timestamp: Date.now(),
            threadId: input.threadId,
            runId: input.runId,
            outcome: { type: 'cancelled' },
          });
          closeStream();
          return;
        }

        const session = pending?.sessionId
          ? await SessionManager.getSessionAsync(pending.sessionId)
          : null;

        if (!session) {
          await dispatchJobControl(jobId, {
            action: 'approve_plan',
            editedPlan,
          });
          emitEvent({
            type: EventType.RUN_ERROR,
            timestamp: Date.now(),
            message: `Approved plan for job ${jobId}, but live session expired; check job status via /api/jobs/${jobId}/stream.`,
            code: 'session_expired',
          });
          closeStream();
          return;
        }

        const bridge = new AgUiSessionBridge({
          threadId: input.threadId,
          runId: input.runId,
          effort: pending?.effort || input.effort,
          sources: pending?.sources || input.sources,
          sessionId: session.id,
          messageId: pending?.messageId || input.runId,
          enableInterrupts: false,
          enableA2UI: a2uiEnabled,
          emit: emitEvent,
        });

        // Emit initial STATE_SNAPSHOT & STEP_STARTED before replaying session events
        bridge.startResume();

        // Attach to session BEFORE approving so zero post-approval events are missed
        unsubscribeSession = session.subscribe((event: string, data: any) => {
          bridge.onSessionEvent(event, data);
          if (event === 'end' || event === 'error') {
            closeStream();
          }
        });

        await dispatchJobControl(jobId, {
          action: 'approve_plan',
          editedPlan,
        });
        return;
      }

      // -----------------------------------------------------------------------
      // Fast-path: Direct Google-like web-search mode over AG-UI
      // -----------------------------------------------------------------------
      if (input.mode === 'web-search') {
        emitEvent({
          type: EventType.RUN_STARTED,
          timestamp: Date.now(),
          threadId: input.threadId,
          runId: input.runId,
          protocolVersion: PROTOCOL_VERSION,
        });
        emitEvent({
          type: EventType.STEP_STARTED,
          timestamp: Date.now(),
          stepName: 'web_search',
        });

        const tcId = `tc_ws_${input.runId}`;
        emitEvent({
          type: EventType.TOOL_CALL_START,
          timestamp: Date.now(),
          toolCallId: tcId,
          toolCallName: 'web_search',
        });
        emitEvent({
          type: EventType.TOOL_CALL_ARGS,
          timestamp: Date.now(),
          toolCallId: tcId,
          delta: JSON.stringify({
            query: input.followUp,
            limit: input.webSearchLimit,
            rerank: input.webSearchRerank,
            summarize: input.webSearchSummarize,
          }),
        });
        emitEvent({
          type: EventType.TOOL_CALL_END,
          timestamp: Date.now(),
          toolCallId: tcId,
        });

        const lookup = await runWebLookup({
          query: input.followUp,
          limit: input.webSearchLimit,
          rerank: input.webSearchRerank,
          summarize: input.webSearchSummarize,
        });

        emitEvent({
          type: EventType.TOOL_CALL_RESULT,
          timestamp: Date.now(),
          messageId: `tr_ws_${input.runId}`,
          toolCallId: tcId,
          role: 'tool',
          content: JSON.stringify(lookup),
        });

        emitEvent({
          type: EventType.STATE_SNAPSHOT,
          timestamp: Date.now(),
          snapshot: {
            effort: 'fast',
            mode: 'web-search',
            sources: ['web'],
            jobId: null,
            plan: null,
            subagents: [],
            citations: lookup.results.map((r) => ({
              index: r.rank,
              title: r.title,
              url: r.url,
              snippet: r.summary || r.snippet,
            })),
            uiBlocks: [],
            trace: null,
          },
        });

        if (a2uiEnabled) {
          const a2ui = webLookupToA2UISurface(lookup);
          emitEvent({
            type: EventType.CUSTOM,
            timestamp: Date.now(),
            name: 'a2ui.messages',
            value: {
              version: A2UI_PROTOCOL_VERSION,
              mimeType: A2UI_MIME_TYPE,
              surfaceId: a2ui.surfaceId,
              messages: a2ui.messages,
            },
          });
        }

        const msgId = `msg_${input.runId}`;
        const lines: string[] = [];
        if (lookup.overview) {
          lines.push(lookup.overview, '');
        }
        for (const r of lookup.results) {
          lines.push(
            `${r.rank}. [${r.title}](${r.url}) — ${r.summary || r.snippet || r.domain}`,
          );
        }

        emitEvent({
          type: EventType.TEXT_MESSAGE_START,
          timestamp: Date.now(),
          messageId: msgId,
          role: 'assistant',
        });
        emitEvent({
          type: EventType.TEXT_MESSAGE_CONTENT,
          timestamp: Date.now(),
          messageId: msgId,
          delta: lines.join('\n'),
        });
        emitEvent({
          type: EventType.TEXT_MESSAGE_END,
          timestamp: Date.now(),
          messageId: msgId,
        });
        emitEvent({
          type: EventType.STEP_FINISHED,
          timestamp: Date.now(),
          stepName: 'web_search',
        });
        emitEvent({
          type: EventType.RUN_FINISHED,
          timestamp: Date.now(),
          threadId: input.threadId,
          runId: input.runId,
          result: lookup,
          outcome: { type: 'success' },
        });
        closeStream();
        return;
      }

      // -----------------------------------------------------------------------
      // Standard Research / Deep Research Pipeline (Tier 1 + Tier 2B Frontend Tools)
      // -----------------------------------------------------------------------
      const { llm, embedding } = await resolveDefaultModels();

      // Tier 2B: Frontend-declared tools handoff
      if (input.tools.length > 0 && !input.hasTrailingToolResults) {
        const routerLlm = resolveRoleLLM('researcher', llm);
        const toolPass = await runAgUiFrontendToolPass({
          llm: routerLlm,
          tools: input.tools,
          followUp: input.followUp,
          chatHistory: input.chatHistory,
          systemInstructions: input.systemInstructions,
        });

        if (toolPass.toolCalls.length > 0) {
          emitEvent({
            type: EventType.RUN_STARTED,
            timestamp: Date.now(),
            threadId: input.threadId,
            runId: input.runId,
            protocolVersion: PROTOCOL_VERSION,
          });

          const msgId = `msg_${input.runId}`;
          if (toolPass.assistantText.trim()) {
            emitEvent({
              type: EventType.TEXT_MESSAGE_START,
              timestamp: Date.now(),
              messageId: msgId,
              role: 'assistant',
            });
            emitEvent({
              type: EventType.TEXT_MESSAGE_CONTENT,
              timestamp: Date.now(),
              messageId: msgId,
              delta: toolPass.assistantText,
            });
            emitEvent({
              type: EventType.TEXT_MESSAGE_END,
              timestamp: Date.now(),
              messageId: msgId,
            });
          }

          for (const tc of toolPass.toolCalls) {
            emitEvent({
              type: EventType.TOOL_CALL_START,
              timestamp: Date.now(),
              toolCallId: tc.id,
              toolCallName: tc.name,
              parentMessageId: msgId,
            });
            emitEvent({
              type: EventType.TOOL_CALL_ARGS,
              timestamp: Date.now(),
              toolCallId: tc.id,
              delta: JSON.stringify(tc.arguments),
            });
            emitEvent({
              type: EventType.TOOL_CALL_END,
              timestamp: Date.now(),
              toolCallId: tc.id,
            });
          }

          emitEvent({
            type: EventType.RUN_FINISHED,
            timestamp: Date.now(),
            threadId: input.threadId,
            runId: input.runId,
            outcome: {
              type: 'success',
              pendingToolCallIds: toolPass.toolCalls.map((tc) => tc.id),
            },
          });
          closeStream();
          return;
        }
      }

      // Check chat ownership if reusing an existing threadId
      const callerUserId = callerSubject;
      const existingChat = await dbRepo.findChatById(input.threadId);
      if (existingChat) {
        const chatTenantId = normalizeTenantId(existingChat.tenantId);
        if (
          chatTenantId !== callerTenantId ||
          (auth.actor.role !== 'admin' &&
            (!callerUserId || existingChat.userId !== callerUserId))
        ) {
          emitEvent({
            type: EventType.RUN_ERROR,
            timestamp: Date.now(),
            message: 'Forbidden: thread belongs to another user.',
            code: 'forbidden',
          });
          closeStream();
          return;
        }
      }

      await ensureAgUiChatExists({
        id: input.threadId,
        userId: callerUserId,
        tenantId: auth.actor.tenantId,
        title: input.followUp.slice(0, 120),
        sources: input.sources,
        mcpServerIds: input.mcpServerIds,
      });

      const session = SessionManager.createSession();
      const messageId = input.runId;

      const bridge = new AgUiSessionBridge({
        threadId: input.threadId,
        runId: input.runId,
        effort: input.effort,
        sources: input.sources,
        sessionId: session.id,
        messageId,
        enableInterrupts: input.reviewPlanFirst,
        enableA2UI: a2uiEnabled,
        emit: emitEvent,
        onInterrupt: () => {
          // Detach from session without cancelling the background orchestrator;
          // client will resume via `RunAgentInput.resume`.
          closeStream();
        },
      });

      bridge.start(true);

      unsubscribeSession = session.subscribe((event: string, data: any) => {
        bridge.onSessionEvent(event, data);
        if (event === 'end' || event === 'error') {
          closeStream();
        }
      });

      const agent = new SearchAgent();
      await agent.searchAsync(session, {
        chatHistory: input.chatHistory,
        followUp: input.followUp,
        chatId: input.threadId,
        messageId,
        config: {
          llm,
          embedding,
          sources: input.sources,
          mcpServerIds: input.mcpServerIds,
          mode: input.requestedAutoEffort ? 'auto' : input.effort,
          fileIds: [],
          systemInstructions: input.systemInstructions,
          ragActor: auth.actor,
          ragCollection: input.ragCollection,
          userId: callerUserId,
          reviewPlanFirst: input.reviewPlanFirst,
          disableTimeouts: input.disableTimeouts,
          maxDurationSeconds: input.maxDurationSeconds,
          piiScrub: input.piiScrub,
          thinkingLevel: input.thinkingLevel,
        },
      });
    } catch (err: any) {
      emitEvent({
        type: EventType.RUN_ERROR,
        timestamp: Date.now(),
        message: err instanceof Error ? err.message : String(err),
        code: 'internal_error',
      });
      closeStream();
    }
  })();

  return new Response(responseStream.readable, {
    headers: {
      'Content-Type': encoder.getContentType(),
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

import crypto from 'crypto';
import z from 'zod';
import type BaseLLM from '@/lib/models/base/llm';
import type BaseEmbedding from '@/lib/models/base/embedding';
import type SessionManager from '@/lib/session';
import type {
  Chunk,
  Message,
  SubagentBoardItem,
  UIBlock,
} from '@/lib/types';
import type { Tool, ToolCall } from '@/lib/models/types';
import type {
  ClassifierOutput,
  SearchSources,
} from '@/lib/agents/search/types';
import type { RagActor } from '@/lib/rag/types';
import type { NativeMcpToolset } from '@/lib/mcp/client';
import ActionRegistry from '@/lib/agents/search/researcher/actions/registry';
// Ensure all search actions are registered on import
import '@/lib/agents/search/researcher/actions';
import dbRepo from '@/lib/db/repository';
import Scraper from '@/lib/scraper';
import { stripThinkingBlocks } from '@/lib/utils/formatHistory';
import { publishJobEvent } from './jobEvents';
import { SourceRegistry } from './sourceRegistry';
import { JobScratchpad } from './scratchpad';
import type {
  EffortMode,
  SubagentSpec,
  SubagentSpecialist,
  SubagentState,
  SubagentStatus,
} from './types';

class AsyncSemaphore {
  private available: number;
  private readonly queue: {
    resolve: () => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }[] = [];

  constructor(private readonly max: number) {
    this.available = Math.max(1, max);
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error('Aborted while queued'));
    }
    if (this.available > 0) {
      this.available--;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: {
        resolve: () => void;
        reject: (err: Error) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, reject, signal };

      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            reject(new Error('Aborted while queued'));
          }
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      next.resolve();
      return;
    }
    this.available = Math.min(this.max, this.available + 1);
  }
}

const SPECIALIST_TOOL_ALLOWLIST: Record<SubagentSpecialist, string[]> = {
  web_researcher: ['web_search', 'social_search', 'scrape_url'],
  academic_analyst: ['academic_search', 'web_search', 'scrape_url'],
  kb_and_mcp: ['research_kb_search', 'external_mcp_search', 'uploads_search', 'scrape_url'],
  fact_verifier: ['web_search', 'scrape_url'],
};

const SPECIALIST_SYSTEM_PROMPTS: Record<SubagentSpecialist, string> = {
  web_researcher:
    'You are a focused Web Research subagent. Use web_search and scrape_url to gather high-signal primary facts for your assigned goal. Cite sources using their exact [N] IDs. When you have enough evidence, call write_note with a crisp structured summary (with [N] citations) and then call done.',
  academic_analyst:
    'You are an Academic & Technical Analyst subagent. Use academic_search (and web_search/scrape_url as needed) to find papers, benchmarks, and authoritative technical specs for your goal. Cite sources using [N] IDs. Save your distilled findings via write_note and call done.',
  kb_and_mcp:
    'You are an Internal Knowledge & MCP Research subagent. Search configured Research KB collections, external MCP tools, and uploaded documents to answer your assigned goal. Cite sources using [N] IDs. Save your distilled findings via write_note and call done.',
  fact_verifier:
    'You are a Fact Verifier subagent. Read existing scratchpad notes via list_notes/read_note, verify key factual claims or resolve contradictions using targeted web_search/scrape_url, and write a concise verification report via write_note flagging confirmed facts and any discrepancies with [N] citations. Then call done.',
};

const writeNoteToolSchema = z.object({
  key: z.string().describe('Short slug key for this note (e.g. benchmarks, pricing, verification).'),
  content: z.string().describe('Distilled markdown findings with [N] source citations.'),
});

const readNoteToolSchema = z.object({
  key: z.string().describe('Scratchpad note key to read.'),
});

const listNotesToolSchema = z.object({});

const doneToolSchema = z.object({
  summary: z
    .string()
    .describe('Concise 2-5 sentence executive summary of what you found with [N] citations.'),
});

function isTerminalStatus(status: SubagentStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export interface SubagentCoordinatorOptions {
  jobId: string;
  effort: EffortMode;
  maxConcurrency: number;
  maxSubagents: number;
  defaultMaxSteps: number;
  defaultTimeoutMs: number;
  session: SessionManager;
  sourceRegistry: SourceRegistry;
  scratchpad: JobScratchpad;
  subagentLlm: BaseLLM<any>;
  verifierLlm: BaseLLM<any>;
  embedding: BaseEmbedding<any>;
  sources: SearchSources[];
  nativeMcp?: NativeMcpToolset;
  fileIds: string[];
  classification: ClassifierOutput;
  ragActor?: RagActor;
  ragCollection?: string;
  persistToDb?: boolean;
  /**
   * Domain allowlist/denylist applied to every SearXNG web search. Entries
   * prefixed with "-" are excluded (e.g. ["github.com", "-reddit.com"]).
   */
  domains?: string[];
  onStateChange?: (state: SubagentState) => void;
  subagentRunnerOverride?: (
    state: SubagentState,
    signal: AbortSignal,
  ) => Promise<{
    summary: string;
    chunks?: Chunk[];
    pagesRead?: number;
    stepsUsed?: number;
  }>;
}

export class SubagentCoordinator {
  private readonly semaphore: AsyncSemaphore;
  private readonly subagents = new Map<string, SubagentState>();
  private readonly orderedIds: string[] = [];
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly runningPromises = new Map<string, Promise<void>>();
  private readonly waiters = new Set<() => void>();
  private boardBlockId: string | null = null;
  private jobCancelled = false;
  private peakConcurrent = 0;
  private currentRunning = 0;

  constructor(private readonly opts: SubagentCoordinatorOptions) {
    this.semaphore = new AsyncSemaphore(opts.maxConcurrency);
  }

  getPeakConcurrency(): number {
    return this.peakConcurrent;
  }

  getTotalSpawned(): number {
    return this.orderedIds.length;
  }

  getRemainingBudget(): number {
    return Math.max(0, this.opts.maxSubagents - this.orderedIds.length);
  }

  getAllStates(): SubagentState[] {
    return this.orderedIds
      .map((id) => this.subagents.get(id)!)
      .filter(Boolean)
      .map((s) => ({ ...s }));
  }

  getActiveCount(): number {
    let count = 0;
    for (const s of this.subagents.values()) {
      if (s.status === 'queued' || s.status === 'running') count++;
    }
    return count;
  }

  /**
   * Spawns a specialist subagent asynchronously (NON-BLOCKING).
   * Immediately returns `{ subagentId, status }` while execution runs in the background.
   */
  spawn(
    spec: SubagentSpec,
    opts?: { bypassBudget?: boolean },
  ): {
    subagentId: string;
    status: SubagentStatus;
    error?: string;
  } {
    if (this.jobCancelled) {
      return {
        subagentId: '',
        status: 'cancelled',
        error: 'Job has been cancelled',
      };
    }

    if (!opts?.bypassBudget && this.orderedIds.length >= this.opts.maxSubagents) {
      return {
        subagentId: '',
        status: 'failed',
        error: `Subagent budget exhausted (${this.opts.maxSubagents} max for ${this.opts.effort} effort).`,
      };
    }

    const id = `sub_${crypto.randomBytes(4).toString('hex')}`;
    const maxSteps = Math.max(
      1,
      Math.min(this.opts.defaultMaxSteps, spec.maxSteps ?? this.opts.defaultMaxSteps),
    );
    const modelRole =
      spec.modelRole ||
      (spec.specialist === 'fact_verifier' ? 'deepVerifier' : 'deepSubagent');

    const state: SubagentState = {
      id,
      jobId: this.opts.jobId,
      specialist: spec.specialist,
      goal: spec.goal.trim(),
      modelRole,
      status: 'queued',
      stepsUsed: 0,
      maxSteps,
      currentActivity: 'Queued',
      pagesRead: 0,
      planStepId: spec.planStepId,
    };

    const controller = new AbortController();
    this.subagents.set(id, state);
    this.orderedIds.push(id);
    this.abortControllers.set(id, controller);

    this.persistState(state);
    this.emitBoardUpdate();

    // Launch non-blocking background execution
    const taskPromise = this.runSubagentLifecycle(state, spec, controller);
    this.runningPromises.set(id, taskPromise);

    return { subagentId: id, status: state.status };
  }

  /**
   * Non-blocking snapshot of all subagents for the Lead Orchestrator.
   */
  check(): {
    id: string;
    specialist: SubagentSpecialist;
    goal: string;
    status: SubagentStatus;
    stepsUsed: number;
    maxSteps: number;
    currentActivity?: string;
    pagesRead: number;
    elapsedMs: number;
    summary?: string;
    scratchpadKey?: string;
    error?: string;
  }[] {
    const now = Date.now();
    return this.orderedIds.map((id) => {
      const s = this.subagents.get(id)!;
      const startMs = s.startedAt ? Date.parse(s.startedAt) : now;
      const endMs = s.finishedAt ? Date.parse(s.finishedAt) : now;
      return {
        id: s.id,
        specialist: s.specialist,
        goal: s.goal,
        status: s.status,
        stepsUsed: s.stepsUsed,
        maxSteps: s.maxSteps,
        currentActivity: s.currentActivity,
        pagesRead: s.pagesRead,
        elapsedMs: s.startedAt ? Math.max(0, endMs - startMs) : 0,
        summary: s.summary,
        scratchpadKey: s.scratchpadKey,
        error: s.error,
      };
    });
  }

  /**
   * Suspends until either the first target subagent completes (`mode: 'any'`)
   * or all target subagents complete (`mode: 'all'`), or timeout elapses.
   */
  async wait(params?: {
    ids?: string[];
    mode?: 'any' | 'all';
    timeoutMs?: number;
  }): Promise<{
    timedOut: boolean;
    completedIds: string[];
    subagents: ReturnType<SubagentCoordinator['check']>;
  }> {
    const mode = params?.mode || 'all';
    const rawTimeout =
      params?.timeoutMs !== undefined
        ? params.timeoutMs
        : this.opts.defaultTimeoutMs;
    const disableWaitTimeout = rawTimeout === 0;
    const timeoutMs = disableWaitTimeout
      ? 0
      : Math.max(100, Math.min(3_600_000, rawTimeout));
    const targetIds =
      params?.ids && params.ids.length > 0
        ? params.ids.filter((id) => this.subagents.has(id))
        : this.orderedIds.slice();

    if (targetIds.length === 0) {
      return { timedOut: false, completedIds: [], subagents: this.check() };
    }

    const isSatisfied = () => {
      const statuses = targetIds.map((id) => this.subagents.get(id)!.status);
      if (mode === 'any') {
        return statuses.some(isTerminalStatus);
      }
      return statuses.every(isTerminalStatus);
    };

    if (isSatisfied()) {
      return {
        timedOut: false,
        completedIds: targetIds.filter((id) =>
          isTerminalStatus(this.subagents.get(id)!.status),
        ),
        subagents: this.check(),
      };
    }

    let timedOut = false;
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const checkAndDone = () => {
        if (isSatisfied()) {
          cleanup();
          resolve();
        }
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        this.waiters.delete(checkAndDone);
      };
      if (!disableWaitTimeout) {
        timer = setTimeout(() => {
          timedOut = true;
          cleanup();
          resolve();
        }, timeoutMs);
      }
      this.waiters.add(checkAndDone);
    });

    return {
      timedOut,
      completedIds: targetIds.filter((id) =>
        isTerminalStatus(this.subagents.get(id)!.status),
      ),
      subagents: this.check(),
    };
  }

  /**
   * Immediately cancels a single running or queued subagent.
   */
  cancel(id: string, reason = 'Cancelled by orchestrator'): boolean {
    const state = this.subagents.get(id);
    if (!state || isTerminalStatus(state.status)) return false;

    const controller = this.abortControllers.get(id);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(reason));
    }

    state.status = 'cancelled';
    state.error = reason;
    state.currentActivity = 'Cancelled';
    state.finishedAt = new Date().toISOString();
    this.persistState(state);
    this.emitBoardUpdate();
    this.opts.onStateChange?.({ ...state });
    this.notifyWaiters();
    return true;
  }

  /**
   * Retries a failed or cancelled subagent with its original specialist and goal.
   */
  retry(id: string): {
    ok: boolean;
    subagentId?: string;
    error?: string;
  } {
    const prev = this.subagents.get(id);
    if (!prev) return { ok: false, error: 'Subagent not found' };
    if (prev.status !== 'failed' && prev.status !== 'cancelled') {
      return { ok: false, error: 'Only failed or cancelled subagents can be retried' };
    }
    const res = this.spawn(
      {
        specialist: prev.specialist,
        goal: prev.goal,
        maxSteps: prev.maxSteps,
        planStepId: prev.planStepId,
      },
      { bypassBudget: true },
    );
    if (!res.subagentId) {
      return { ok: false, error: res.error || 'Could not retry subagent' };
    }
    return { ok: true, subagentId: res.subagentId };
  }

  /**
   * Cancels all queued or running subagents immediately.
   */
  cancelAll(reason = 'Job cancelled'): void {
    this.jobCancelled = true;
    for (const id of this.orderedIds) {
      this.cancel(id, reason);
    }
  }

  private notifyWaiters(): void {
    for (const fn of Array.from(this.waiters)) {
      fn();
    }
  }

  private persistState(state: SubagentState): void {
    if (this.opts.persistToDb === false) return;
    dbRepo
      .upsertResearchJobSubagent({
        id: state.id,
        jobId: state.jobId,
        specialist: state.specialist,
        goal: state.goal,
        modelRole: state.modelRole,
        status: state.status,
        stepsUsed: state.stepsUsed,
        maxSteps: state.maxSteps,
        summary: state.summary ?? null,
        scratchpadKey: state.scratchpadKey ?? null,
        startedAt: state.startedAt ?? null,
        finishedAt: state.finishedAt ?? null,
        error: state.error ?? null,
      })
      .catch((err) => {
        console.warn(
          `[SubagentCoordinator] Failed to persist subagent ${state.id}:`,
          err instanceof Error ? err.message : err,
        );
      });
  }

  private emitBoardUpdate(): void {
    const items: SubagentBoardItem[] = this.orderedIds.map((id) => {
      const s = this.subagents.get(id)!;
      return {
        id: s.id,
        specialist: s.specialist,
        goal: s.goal,
        modelRole: s.modelRole,
        status: s.status,
        stepsUsed: s.stepsUsed,
        maxSteps: s.maxSteps,
        currentActivity: s.currentActivity,
        pagesRead: s.pagesRead,
        startedAt: s.startedAt,
        finishedAt: s.finishedAt,
        summary: s.summary,
        error: s.error,
      };
    });

    if (!this.boardBlockId) {
      this.boardBlockId = `ui_board_${crypto.randomBytes(5).toString('hex')}`;
      const block: UIBlock = {
        id: this.boardBlockId,
        type: 'ui',
        data: {
          kind: 'subagent_board',
          jobId: this.opts.jobId,
          maxConcurrency: this.opts.maxConcurrency,
          subagents: items,
        },
      };
      this.opts.session.emitBlock(block);
    } else {
      this.opts.session.updateBlock(this.boardBlockId, [
        {
          op: 'replace',
          path: '/data/subagents',
          value: items,
        },
      ]);
    }
    publishJobEvent(this.opts.jobId, 'subagent', {
      maxConcurrency: this.opts.maxConcurrency,
      subagents: items,
    });
  }

  private async runSubagentLifecycle(
    state: SubagentState,
    spec: SubagentSpec,
    controller: AbortController,
  ): Promise<void> {
    let acquired = false;
    let wallClockTimer: NodeJS.Timeout | null = null;
    let timedOutWallClock = false;
    try {
      await this.semaphore.acquire(controller.signal);
      acquired = true;

      if (controller.signal.aborted || this.jobCancelled) {
        if (state.status !== 'cancelled') {
          state.status = 'cancelled';
          state.finishedAt = new Date().toISOString();
        }
        return;
      }

      this.currentRunning++;
      if (this.currentRunning > this.peakConcurrent) {
        this.peakConcurrent = this.currentRunning;
      }

      // Enforce hard per-subagent wall-clock deadline so no churning subagent stalls synthesis
      if (this.opts.defaultTimeoutMs > 0) {
        wallClockTimer = setTimeout(() => {
          if (!controller.signal.aborted) {
            timedOutWallClock = true;
            controller.abort(
              new Error(
                `Subagent reached ${Math.round(this.opts.defaultTimeoutMs / 1000)}s wall-clock limit`,
              ),
            );
          }
        }, this.opts.defaultTimeoutMs);
      }

      state.status = 'running';
      state.startedAt = new Date().toISOString();
      state.currentActivity = 'Starting research';
      this.persistState(state);
      this.emitBoardUpdate();
      this.opts.onStateChange?.({ ...state });

      if (this.opts.subagentRunnerOverride) {
        const res = await this.opts.subagentRunnerOverride(
          { ...state },
          controller.signal,
        );
        if (controller.signal.aborted) {
          throw new Error('Cancelled');
        }
        if (res.chunks && res.chunks.length > 0) {
          this.opts.sourceRegistry.registerMany(res.chunks);
        }
        if (typeof res.pagesRead === 'number') state.pagesRead = res.pagesRead;
        if (typeof res.stepsUsed === 'number') state.stepsUsed = res.stepsUsed;
        const key = `subagent-${state.id}`;
        await this.opts.scratchpad.writeNote(key, res.summary, state.id, 'note');
        state.scratchpadKey = key;
        state.summary = res.summary;
      } else {
        await this.executeLeafLoop(state, spec, controller.signal);
      }

      if (
        !controller.signal.aborted &&
        (state.status as SubagentStatus) !== 'cancelled'
      ) {
        state.status = 'completed';
        state.currentActivity = 'Completed';
        state.finishedAt = new Date().toISOString();
      }
    } catch (err: any) {
      if (timedOutWallClock && state.summary) {
        // Preserve partial findings when hitting wall-clock limit cleanly
        state.status = 'completed';
        state.currentActivity = 'Completed (time limit)';
        state.finishedAt = new Date().toISOString();
      } else if (
        controller.signal.aborted ||
        (state.status as SubagentStatus) === 'cancelled'
      ) {
        state.status = 'cancelled';
        state.currentActivity = timedOutWallClock ? 'Timed out' : 'Cancelled';
        state.error =
          state.error ||
          (timedOutWallClock ? 'Reached wall-clock time limit' : 'Cancelled');
        state.finishedAt = state.finishedAt || new Date().toISOString();
      } else {
        state.status = 'failed';
        state.currentActivity = 'Failed';
        state.error = err instanceof Error ? err.message : String(err);
        state.finishedAt = new Date().toISOString();
      }
    } finally {
      if (wallClockTimer) clearTimeout(wallClockTimer);
      if (acquired) {
        this.currentRunning = Math.max(0, this.currentRunning - 1);
        this.semaphore.release();
      }
      this.persistState(state);
      this.emitBoardUpdate();
      this.opts.onStateChange?.({ ...state });
      this.notifyWaiters();
    }
  }

  /**
   * Builds a lightweight virtual SessionManager proxy so ActionRegistry search/scrape tools
   * can execute in parallel across subagents without mutating the parent session's blocks,
   * while feeding real-time activity strings into this subagent's swimlane.
   */
  private createVirtualSession(state: SubagentState): SessionManager {
    const blocks = new Map<string, any>();
    blocks.set(`virtual_${state.id}`, {
      id: `virtual_${state.id}`,
      type: 'research',
      data: { subSteps: [] },
    });

    const proxy: any = {
      id: `virtual_${state.id}`,
      getBlock: (id: string) => blocks.get(id),
      emitBlock: (b: any) => blocks.set(b.id, b),
      updateBlock: (_id: string, patch: any[]) => {
        for (const op of patch || []) {
          const val = op?.value;
          if (!val || typeof val !== 'object') continue;
          if (val.type === 'searching' && Array.isArray(val.searching)) {
            state.currentActivity = `Searching: ${val.searching.slice(0, 2).join(', ')}`;
            this.emitBoardUpdate();
          } else if (val.type === 'reading' && Array.isArray(val.reading)) {
            state.pagesRead += val.reading.length;
            state.currentActivity = `Reading ${val.reading.length} page${val.reading.length === 1 ? '' : 's'}`;
            this.emitBoardUpdate();
          } else if (val.type === 'upload_searching' && Array.isArray(val.queries)) {
            state.currentActivity = `Searching files: ${val.queries[0] || ''}`;
            this.emitBoardUpdate();
          }
        }
      },
      emit: () => undefined,
    };
    return proxy as SessionManager;
  }

  private async executeLeafLoop(
    state: SubagentState,
    spec: SubagentSpec,
    signal: AbortSignal,
  ): Promise<void> {
    const llm =
      state.specialist === 'fact_verifier'
        ? this.opts.verifierLlm
        : this.opts.subagentLlm;

    const allowedActionNames = new Set(SPECIALIST_TOOL_ALLOWLIST[state.specialist]);
    const activeSources =
      spec.sources && spec.sources.length > 0 ? spec.sources : this.opts.sources;

    // Build available ActionRegistry tools for this specialist
    const actionMode = this.opts.effort === 'fast' ? 'speed' : 'balanced';
    const hasNativeMcp =
      state.specialist === 'kb_and_mcp' &&
      Boolean(this.opts.nativeMcp && this.opts.nativeMcp.tools.length > 0);
    const actionTools: Tool[] = [];
    for (const name of allowedActionNames) {
      if (name === 'external_mcp_search' && hasNativeMcp) {
        // Native MCP tools replace the heuristic wrapper
        continue;
      }
      const action = ActionRegistry.get(name);
      if (!action) continue;
      // Allow web_search/scrape_url even if classifier skipped, unless source explicitly disabled
      const isSourceMatch =
        name === 'scrape_url' ||
        (name === 'web_search' && activeSources.includes('web')) ||
        (name === 'social_search' && activeSources.includes('discussions')) ||
        (name === 'academic_search' && activeSources.includes('academic')) ||
        (name === 'research_kb_search' && activeSources.includes('research_kb')) ||
        (name === 'external_mcp_search' && activeSources.includes('mcp')) ||
        (name === 'uploads_search' && this.opts.fileIds.length > 0);
      if (!isSourceMatch) continue;
      actionTools.push({
        name: action.name,
        description: action.getToolDescription({ mode: actionMode }),
        schema: action.schema,
      });
    }
    if (hasNativeMcp && this.opts.nativeMcp) {
      actionTools.push(...this.opts.nativeMcp.tools);
    }

    // Ensure at least web_search + scrape_url if specialist tools ended up empty
    if (actionTools.length === 0) {
      const fallbackWeb = ActionRegistry.get('web_search');
      if (fallbackWeb) {
        actionTools.push({
          name: fallbackWeb.name,
          description: fallbackWeb.getToolDescription({ mode: actionMode }),
          schema: fallbackWeb.schema,
        });
      }
      const fallbackScrape = ActionRegistry.get('scrape_url');
      if (fallbackScrape) {
        actionTools.push({
          name: fallbackScrape.name,
          description: fallbackScrape.getToolDescription({ mode: actionMode }),
          schema: fallbackScrape.schema,
        });
      }
    }

    const tools: Tool[] = [
      ...actionTools,
      {
        name: 'write_note',
        description:
          'Save your distilled research findings to the shared job scratchpad with [N] citations.',
        schema: writeNoteToolSchema,
      },
      ...(state.specialist === 'fact_verifier'
        ? [
            {
              name: 'list_notes',
              description: 'List existing scratchpad notes written by other subagents.',
              schema: listNotesToolSchema,
            },
            {
              name: 'read_note',
              description: 'Read a scratchpad note by key to inspect claims to verify.',
              schema: readNoteToolSchema,
            },
          ]
        : []),
      {
        name: 'done',
        description: 'Finish this subagent task and return your concise summary.',
        schema: doneToolSchema,
      },
    ];

    const virtualSession = this.createVirtualSession(state);
    const virtualBlockId = `virtual_${state.id}`;
    const today = new Date().toISOString().slice(0, 10);

    const messages: Message[] = [
      {
        role: 'system',
        content: `${SPECIALIST_SYSTEM_PROMPTS[state.specialist]}\nCurrent date: ${today}. You have at most ${state.maxSteps} tool steps. Be focused, concise, and avoid redundant queries.`,
      },
      {
        role: 'user',
        content: `Assigned Research Goal:\n${state.goal}`,
      },
    ];

    let wroteNoteKey: string | undefined;
    let finalSummary = '';
    const collectedSnippets: string[] = [];

    for (let step = 0; step < state.maxSteps; step++) {
      if (signal.aborted) {
        throw new Error('Cancelled');
      }

      state.stepsUsed = step + 1;
      state.currentActivity = `Step ${step + 1}/${state.maxSteps}: Thinking`;
      this.persistState(state);
      this.emitBoardUpdate();

      const resp = await llm.generateText({
        messages,
        tools,
        options: { temperature: 0.2 },
      });

      if (signal.aborted) {
        throw new Error('Cancelled');
      }

      const cleanContent = stripThinkingBlocks(resp.content || '').trim();
      const toolCalls: ToolCall[] = resp.toolCalls || [];

      messages.push({
        role: 'assistant',
        content: cleanContent,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });

      if (toolCalls.length === 0) {
        if (cleanContent) {
          finalSummary = cleanContent;
        }
        break;
      }

      let finished = false;
      for (const tc of toolCalls) {
        if (signal.aborted) throw new Error('Cancelled');

        if (tc.name === 'done') {
          const parsed = doneToolSchema.safeParse(tc.arguments || {});
          finalSummary =
            (parsed.success ? parsed.data.summary : cleanContent) ||
            finalSummary ||
            'Research subagent completed.';
          messages.push({
            role: 'tool',
            id: tc.id,
            name: tc.name,
            content: JSON.stringify({ ok: true }),
          });
          finished = true;
          continue;
        }

        if (tc.name === 'write_note') {
          const parsed = writeNoteToolSchema.safeParse(tc.arguments || {});
          const noteKey = parsed.success
            ? `${state.id}-${parsed.data.key}`
            : `subagent-${state.id}`;
          const noteContent = parsed.success
            ? parsed.data.content
            : String(tc.arguments?.content || cleanContent || '');
          const saved = await this.opts.scratchpad.writeNote(
            noteKey,
            noteContent,
            state.id,
            'note',
          );
          wroteNoteKey = saved.key;
          if (!finalSummary) {
            finalSummary = noteContent.slice(0, 600);
          }
          // Keep live summary updated so partial findings survive if wall-clock timeout hits
          state.scratchpadKey = saved.key;
          state.summary = noteContent.slice(0, 1200);
          messages.push({
            role: 'tool',
            id: tc.id,
            name: tc.name,
            content: JSON.stringify({ ok: true, key: saved.key }),
          });
          continue;
        }

        if (tc.name === 'list_notes') {
          messages.push({
            role: 'tool',
            id: tc.id,
            name: tc.name,
            content: JSON.stringify(this.opts.scratchpad.listNotes()),
          });
          continue;
        }

        if (tc.name === 'read_note') {
          const parsed = readNoteToolSchema.safeParse(tc.arguments || {});
          const entry = parsed.success
            ? await this.opts.scratchpad.readNote(parsed.data.key)
            : null;
          messages.push({
            role: 'tool',
            id: tc.id,
            name: tc.name,
            content: entry
              ? entry.content.slice(0, 8000)
              : JSON.stringify({ error: 'Note not found' }),
          });
          continue;
        }

        if (tc.name === 'scrape_url') {
          // Direct zero-LLM scrape via Scraper (Crawl4AI/Fetch) to avoid extractor LLM fan-out storms
          const rawUrls = Array.isArray(tc.arguments?.urls)
            ? tc.arguments.urls
            : typeof tc.arguments?.url === 'string'
              ? [tc.arguments.url]
              : [];
          const urls = rawUrls
            .filter((u: any) => typeof u === 'string' && /^https?:\/\//i.test(u.trim()))
            .slice(0, 3);
          state.currentActivity = `Reading ${urls.length} page${urls.length === 1 ? '' : 's'}`;
          this.emitBoardUpdate();

          const scrapedLines: string[] = [];
          await Promise.all(
            urls.map(async (url: string) => {
              try {
                const scraped = await Scraper.scrape(url);
                const text = (scraped.content || '').trim();
                if (!text) return;
                const excerpt = text.slice(0, 4500);
                const cid = this.opts.sourceRegistry.register({
                  content: excerpt,
                  metadata: {
                    title: scraped.title || url,
                    url,
                  },
                });
                state.pagesRead += 1;
                const line = `[${cid}] ${scraped.title || url} (${url}):\n${excerpt}`;
                scrapedLines.push(line);
                if (collectedSnippets.length < 12) {
                  collectedSnippets.push(`[${cid}] ${scraped.title || url}: ${excerpt.slice(0, 400)}`);
                }
              } catch (scrapeErr: any) {
                scrapedLines.push(
                  `Failed to scrape ${url}: ${scrapeErr instanceof Error ? scrapeErr.message : String(scrapeErr)}`,
                );
              }
            }),
          );
          if (collectedSnippets.length > 0 && !wroteNoteKey) {
            state.summary = `Partial findings (${collectedSnippets.length} sources):\n${collectedSnippets.slice(0, 5).join('\n')}`.slice(0, 1200);
          }
          messages.push({
            role: 'tool',
            id: tc.id,
            name: tc.name,
            content:
              scrapedLines.length > 0
                ? scrapedLines.join('\n\n---\n\n').slice(0, 12_000)
                : 'No content could be scraped from the provided URLs.',
          });
          continue;
        }

        // Native external MCP tool execution
        if (this.opts.nativeMcp?.hasTool(tc.name)) {
          try {
            state.currentActivity = `Calling ${tc.name}`;
            this.emitBoardUpdate();
            const res = await this.opts.nativeMcp.executeTool(
              tc.name,
              tc.arguments || {},
            );
            const citedIds: number[] = [];
            for (const chunk of res.chunks) {
              const cid = this.opts.sourceRegistry.register(chunk);
              citedIds.push(cid);
              const title = chunk.metadata?.title || `MCP ${cid}`;
              const excerpt = (chunk.content || '')
                .replace(/\s+/g, ' ')
                .slice(0, 900);
              const line = `[${cid}] ${title}: ${excerpt}`;
              if (collectedSnippets.length < 12) {
                collectedSnippets.push(line);
              }
            }
            if (collectedSnippets.length > 0 && !wroteNoteKey) {
              state.summary = `Partial findings (${collectedSnippets.length} sources):\n${collectedSnippets.slice(0, 5).join('\n')}`.slice(0, 1200);
            }
            const prefix =
              citedIds.length > 0
                ? `[Citation ${citedIds.map((id) => `[${id}]`).join(', ')}]\n`
                : '';
            messages.push({
              role: 'tool',
              id: tc.id,
              name: tc.name,
              content: `${prefix}${res.content}`.slice(0, 10_000),
            });
          } catch (mcpErr: any) {
            messages.push({
              role: 'tool',
              id: tc.id,
              name: tc.name,
              content: `MCP tool ${tc.name} failed: ${mcpErr?.message || String(mcpErr)}`,
            });
          }
          continue;
        }

        // Delegate to ActionRegistry search/KB/MCP action
        try {
          state.currentActivity = `Running ${tc.name}`;
          this.emitBoardUpdate();

          const out = await ActionRegistry.execute(tc.name, tc.arguments || {}, {
            llm,
            embedding: this.opts.embedding,
            session: virtualSession,
            ragActor: this.opts.ragActor,
            ragCollection: this.opts.ragCollection,
            researchBlockId: virtualBlockId,
            fileIds: this.opts.fileIds,
            mode: actionMode,
            domains: this.opts.domains,
          });

          if (out.type === 'search_results') {
            const formatted: string[] = [];
            for (const chunk of out.results || []) {
              const cid = this.opts.sourceRegistry.register(chunk);
              const title = chunk.metadata?.title || chunk.metadata?.url || `Source ${cid}`;
              const url = chunk.metadata?.url || '';
              const excerpt = (chunk.content || '').replace(/\s+/g, ' ').slice(0, 900);
              const line = `[${cid}] ${title}${url ? ` (${url})` : ''}: ${excerpt}`;
              formatted.push(line);
              if (collectedSnippets.length < 12) {
                collectedSnippets.push(line);
              }
            }
            if (collectedSnippets.length > 0 && !wroteNoteKey) {
              state.summary = `Partial findings (${collectedSnippets.length} sources):\n${collectedSnippets.slice(0, 5).join('\n')}`.slice(0, 1200);
            }
            if (tc.name === 'scrape_url') {
              state.pagesRead += (out.results || []).length;
            }
            messages.push({
              role: 'tool',
              id: tc.id,
              name: tc.name,
              content:
                formatted.length > 0
                  ? formatted.join('\n\n').slice(0, 10_000)
                  : 'No results found.',
            });
          } else {
            messages.push({
              role: 'tool',
              id: tc.id,
              name: tc.name,
              content: JSON.stringify(out),
            });
          }
        } catch (toolErr: any) {
          messages.push({
            role: 'tool',
            id: tc.id,
            name: tc.name,
            content: JSON.stringify({
              error: toolErr instanceof Error ? toolErr.message : String(toolErr),
            }),
          });
        }
      }

      if (finished) break;
    }

    if (!finalSummary) {
      finalSummary =
        collectedSnippets.length > 0
          ? `Collected ${collectedSnippets.length} findings:\n${collectedSnippets.slice(0, 5).join('\n')}`
          : 'Subagent reached step limit without additional findings.';
    }

    if (!wroteNoteKey) {
      const saved = await this.opts.scratchpad.writeNote(
        `subagent-${state.id}`,
        `# Goal: ${state.goal}\n\n${finalSummary}`,
        state.id,
        'note',
      );
      wroteNoteKey = saved.key;
    }

    state.scratchpadKey = wroteNoteKey;
    state.summary = finalSummary.slice(0, 1200);
  }
}

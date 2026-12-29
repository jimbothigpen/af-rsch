import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import SessionManager from '../src/lib/session';
import BaseLLM from '../src/lib/models/base/llm';
import BaseEmbedding from '../src/lib/models/base/embedding';
import type {
  GenerateTextInput,
  GenerateTextOutput,
  StreamTextOutput,
} from '../src/lib/models/types';
import {
  DeepResearchOrchestrator,
  JobScratchpad,
  SourceRegistry,
  SubagentCoordinator,
  getActiveJob,
  getEffortProfile,
  normalizeEffortMode,
  normalizeSourceUrl,
} from '../src/lib/agents/deep';
import {
  cancelSubagent,
  checkSubagents,
  listScratchpad,
  readScratchpad,
  renderUiBlock,
  writeScratchpad,
  type OrchestratorToolContext,
} from '../src/lib/agents/deep/orchestratorTools';
import {
  ROLE_DEFINITIONS,
  getWriterRoleForMode,
  resolveRoleLLMChain,
} from '../src/lib/models/roles';
import { runMigrations, resetMigrationsState } from '../src/lib/db/migrate';
import { closeDbConnections } from '../src/lib/db/client';
import dbRepo from '../src/lib/db/repository';
import Scraper from '../src/lib/scraper';
import ActionRegistry from '../src/lib/agents/search/researcher/actions/registry';
import {
  doneTool,
  listNotesTool,
  readNoteTool,
  scrapeUrlTool,
  searchActionTool,
  writeNoteTool,
  type SubagentToolContext,
} from '../src/lib/agents/deep/subagentTools';

afterEach(() => {
  vi.restoreAllMocks();
});

class MockPlannerLLM extends BaseLLM<Record<string, never>> {
  private turn = 0;
  public seenMessages: GenerateTextInput['messages'][] = [];
  constructor(
    private readonly handler: (
      turn: number,
      input: GenerateTextInput,
    ) => Promise<GenerateTextOutput> | GenerateTextOutput,
  ) {
    super({});
  }
  async generateText(input: GenerateTextInput): Promise<GenerateTextOutput> {
    this.seenMessages.push(input.messages.map((m) => ({ ...m })));
    return this.handler(this.turn++, input);
  }
  async *streamText(): AsyncGenerator<StreamTextOutput> {
    yield { contentChunk: '', toolCallChunk: [], done: true };
  }
  async generateObject<T>(): Promise<T> {
    return {} as T;
  }
  async *streamObject<T>(): AsyncGenerator<Partial<T>> {
    yield {};
  }
}

class MockEmbedding extends BaseEmbedding<Record<string, never>> {
  constructor() {
    super({});
  }
  async embedText(texts: string[]): Promise<number[][]> {
    return texts.map(() => [0.1, 0.2, 0.3]);
  }
  async embedChunks(chunks: Parameters<BaseEmbedding<Record<string, never>>['embedChunks']>[0]): Promise<number[][]> {
    return chunks.map(() => [0.1, 0.2, 0.3]);
  }
}

async function setupIsolatedSqlite() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-phase7-'));
  process.env.DATA_DIR = tmpDir;
  process.env.AF_RSCH_DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  await closeDbConnections();
  resetMigrationsState();
  await runMigrations();
  return tmpDir;
}

test('Phase 7: effort mode normalization, profiles, and deep role definitions', () => {
  assert.equal(normalizeEffortMode('speed'), 'fast');
  assert.equal(normalizeEffortMode('FAST'), 'fast');
  assert.equal(normalizeEffortMode('balanced'), 'balanced');
  assert.equal(normalizeEffortMode('quality'), 'quality');
  assert.equal(normalizeEffortMode('deep'), 'deep');
  assert.equal(normalizeEffortMode('unknown'), 'fast');

  assert.equal(getEffortProfile('fast').usePlanner, false);
  assert.equal(getEffortProfile('fast').maxSubagents, 0);
  assert.equal(getEffortProfile('balanced').maxSubagents, 2);
  assert.equal(getEffortProfile('quality').maxSubagents, 4);
  assert.equal(getEffortProfile('deep').maxSubagents, 8);
  assert.equal(getEffortProfile('deep').maxConcurrency, 4);
  assert.equal(getEffortProfile('deep', 2).maxConcurrency, 2);
  assert.equal(getEffortProfile('deep').allowApprovalGate, true);

  assert.equal(getWriterRoleForMode('fast'), 'writerSpeed');
  assert.equal(getWriterRoleForMode('speed'), 'writerSpeed');
  assert.equal(getWriterRoleForMode('balanced'), 'writerBalanced');
  assert.equal(getWriterRoleForMode('quality'), 'writerQuality');
  assert.equal(getWriterRoleForMode('deep'), 'writerQuality');

  const roleKeys = ROLE_DEFINITIONS.map((r) => r.key);
  assert.ok(roleKeys.includes('deepPlanner'));
  assert.ok(roleKeys.includes('deepSubagent'));
  assert.ok(roleKeys.includes('deepVerifier'));

  const dummyLlm = new MockPlannerLLM(() => ({ content: 'ok', toolCalls: [] }));
  const fallback = resolveRoleLLMChain(
    ['deepPlanner', 'deepSubagent'],
    dummyLlm,
  );
  assert.ok(fallback.llm);
});

test('Phase 7: SourceRegistry deduplicates canonical URLs and assigns deterministic [1..N] IDs', () => {
  const reg = new SourceRegistry();
  assert.equal(
    normalizeSourceUrl('https://Example.com/docs/intro/?utm_source=twitter&b=2&a=1#sec'),
    'https://example.com/docs/intro?a=1&b=2',
  );

  const id1 = reg.register({
    content: 'short snippet',
    metadata: {
      title: 'Intro',
      url: 'https://example.com/docs/intro/?utm_source=x#top',
    },
  });
  const id2 = reg.register({
    content: 'much longer scraped article text with full details',
    metadata: {
      title: 'Intro',
      url: 'https://example.com/docs/intro',
    },
  });
  const id3 = reg.register({
    content: 'second source',
    metadata: {
      title: 'Second',
      url: 'https://example.org/other',
    },
  });

  assert.equal(id1, 1);
  assert.equal(id2, 1);
  assert.equal(id3, 2);
  assert.equal(reg.size(), 2);
  assert.equal(
    reg.getByCitationId(1)?.content,
    'much longer scraped article text with full details',
  );
  const chunks = reg.toChunks();
  assert.ok(chunks[0]);
  assert.equal(chunks[0].metadata.citationId, 1);
  assert.ok(chunks[1]);
  assert.equal(chunks[1].metadata.citationId, 2);
});

test('Phase 7: JobScratchpad persists notes and overflows >64KB to blob storage', async () => {
  const tmpDir = await setupIsolatedSqlite();
  try {
    const jobId = 'job_scratch_test';
    const now = new Date().toISOString();
    await dbRepo.createResearchJob({
      id: jobId,
      chatId: 'chat_1',
      messageId: 'msg_1',
      status: 'running',
      effort: 'deep',
      query: 'test',
      configJson: {},
      sourceRegistryJson: [],
      createdAt: now,
      updatedAt: now,
    });

    const scratchpad = new JobScratchpad(jobId, { persistToDb: true });
    await scratchpad.writeNote('Key Findings', 'Claim A [1]', 'sub_1', 'note');
    await scratchpad.appendFinding('Key Findings', 'Claim B [2]', 'sub_2');

    const bigText = 'X'.repeat(70 * 1024);
    const bigEntry = await scratchpad.writeNote('raw-page', bigText, 'sub_1', 'raw_scrape');
    assert.ok(bigEntry.s3Key, 'Expected >64KB note to overflow into blob storage');

    // Hydrate via fresh JobScratchpad instance from DB + local blob store
    const reader = new JobScratchpad(jobId, { persistToDb: true });
    const loadedSmall = await reader.readNote('key-findings');
    assert.ok(loadedSmall?.content.includes('Claim A [1]'));
    assert.ok(loadedSmall?.content.includes('Claim B [2]'));

    const loadedBig = await reader.readNote('raw-page');
    assert.equal(loadedBig?.content.length, bigText.length);
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 7: SubagentCoordinator enforces concurrency semaphore, reactive wait(any), and cancellation', async () => {
  const session = SessionManager.createSession();
  const registry = new SourceRegistry();
  const scratchpad = new JobScratchpad('job_coord_test', { persistToDb: false });
  const dummyLlm = new MockPlannerLLM(() => ({ content: 'ok', toolCalls: [] }));

  const coord = new SubagentCoordinator({
    jobId: 'job_coord_test',
    effort: 'deep',
    maxConcurrency: 2,
    maxSubagents: 6,
    defaultMaxSteps: 4,
    defaultTimeoutMs: 5000,
    session,
    sourceRegistry: registry,
    scratchpad,
    subagentLlm: dummyLlm,
    verifierLlm: dummyLlm,
    embedding: new MockEmbedding(),
    sources: ['web'],
    fileIds: [],
    classification: {
      classification: {
        skipSearch: false,
        personalSearch: false,
        academicSearch: false,
        discussionSearch: false,
        showCalculationWidget: false,
      },
      standaloneFollowUp: 'test',
    },
    persistToDb: false,
    subagentRunnerOverride: async (state, signal) => {
      const delay = state.goal.includes('FAST')
        ? 40
        : state.goal.includes('SLOW')
          ? 2000
          : 120;
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delay);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(new Error('Aborted'));
          },
          { once: true },
        );
      });
      return {
        summary: `Findings for ${state.goal}`,
        chunks: [
          {
            content: `Evidence for ${state.goal}`,
            metadata: {
              title: state.goal,
              url: `https://example.com/${encodeURIComponent(state.goal)}`,
            },
          },
        ],
        pagesRead: 1,
        stepsUsed: 1,
      };
    },
  });

  // Spawn 4 subagents immediately (non-blocking) with maxConcurrency=2
  const s1 = coord.spawn({ specialist: 'web_researcher', goal: 'FAST-1' });
  const s2 = coord.spawn({ specialist: 'web_researcher', goal: 'SLOW-2' });
  const s3 = coord.spawn({ specialist: 'academic_analyst', goal: 'MED-3' });
  const s4 = coord.spawn({ specialist: 'kb_and_mcp', goal: 'MED-4' });

  assert.ok(s1.subagentId && s2.subagentId && s3.subagentId && s4.subagentId);

  // Reactive wait(any) returns as soon as FAST-1 finishes
  const anyRes = await coord.wait({ mode: 'any', timeoutMs: 2000 });
  assert.equal(anyRes.timedOut, false);
  assert.ok(anyRes.completedIds.includes(s1.subagentId));

  // Cancel the slow subagent mid-flight
  const cancelled = coord.cancel(s2.subagentId, 'Too slow');
  assert.equal(cancelled, true);

  // Wait for remaining subagents
  const allRes = await coord.wait({ mode: 'all', timeoutMs: 3000 });
  assert.equal(allRes.timedOut, false);

  // Verify concurrency cap was strictly respected
  assert.ok(
    coord.getPeakConcurrency() <= 2,
    `Expected peak concurrency <= 2, got ${coord.getPeakConcurrency()}`,
  );

  const byId = new Map(coord.getAllStates().map((s) => [s.id, s]));
  assert.equal(byId.get(s1.subagentId)?.status, 'completed');
  assert.equal(byId.get(s2.subagentId)?.status, 'cancelled');
  assert.equal(byId.get(s3.subagentId)?.status, 'completed');
  assert.equal(byId.get(s4.subagentId)?.status, 'completed');
  assert.equal(registry.size(), 3);

  // Retry cancelled subagent -> spawns fresh run bypassing budget
  const retryRes = coord.retry(s2.subagentId);
  assert.equal(retryRes.ok, true);
  assert.ok(retryRes.subagentId && retryRes.subagentId !== s2.subagentId);
  // Cancel retried slow subagent immediately so test finishes fast
  coord.cancel(retryRes.subagentId!, 'Done testing retry');

  // Verify subagent_board UI block was emitted
  const boardBlock = session
    .getAllBlocks()
    .find((b) => b.type === 'ui' && b.data.kind === 'subagent_board');
  assert.ok(boardBlock, 'Expected subagent_board UI block to be emitted');
});

test('Phase 7: DeepResearchOrchestrator supports plan approval gate, steering, auto-verifier, and DB persistence', async () => {
  const tmpDir = await setupIsolatedSqlite();
  try {
    const session = SessionManager.createSession();
    const jobId = 'job_orch_e2e';

    const plannerLlm = new MockPlannerLLM((turn) => {
      if (turn === 0) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_1',
              name: 'create_plan',
              arguments: {
                title: 'Distributed Cache Comparison',
                steps: [
                  {
                    id: 's1',
                    title: 'Research latency benchmarks',
                    specialist: 'web_researcher',
                  },
                  {
                    id: 's2',
                    title: 'Research failover architectures',
                    specialist: 'academic_analyst',
                  },
                ],
              },
            },
          ],
        };
      }
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_2',
              name: 'spawn_subagent',
              arguments: {
                specialist: 'web_researcher',
                goal: 'Latency benchmarks',
                planStepId: 's1',
              },
            },
            {
              id: 'tc_3',
              name: 'spawn_subagent',
              arguments: {
                specialist: 'academic_analyst',
                goal: 'Failover architectures',
                planStepId: 's2',
              },
            },
          ],
        };
      }
      if (turn === 2) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_4',
              name: 'wait_subagents',
              arguments: { mode: 'all' },
            },
          ],
        };
      }
      return {
        content: '',
        toolCalls: [
          {
            id: 'tc_5',
            name: 'finish_research',
            arguments: {
              synthesisOutline: '1. Benchmarks\n2. Failover\n3. Recommendation',
            },
          },
        ],
      };
    });

    const orchestrator = new DeepResearchOrchestrator();
    const runPromise = orchestrator.run(session, {
      jobId,
      chatId: 'chat_deep',
      messageId: 'msg_deep',
      query: 'Compare Redis Sentinel vs Valkey failover latency',
      standaloneQuery: 'Compare Redis Sentinel vs Valkey failover latency',
      chatHistory: [],
      effort: 'deep',
      sources: ['web', 'academic'],
      fileIds: [],
      classification: {
        classification: {
          skipSearch: false,
          personalSearch: false,
          academicSearch: true,
          discussionSearch: false,
          showCalculationWidget: false,
        },
        standaloneFollowUp: 'Compare Redis Sentinel vs Valkey failover latency',
      },
      plannerLlm,
      subagentLlm: plannerLlm,
      verifierLlm: plannerLlm,
      embedding: new MockEmbedding(),
      reviewPlanFirst: true,
      persistToDb: true,
      subagentRunnerOverride: async (state) => ({
        summary: `Verified notes for ${state.specialist}: ${state.goal} [1]`,
        chunks: [
          {
            content: `Primary source content for ${state.goal}`,
            metadata: {
              title: state.goal,
              url: `https://example.com/${state.specialist}`,
            },
          },
        ],
        pagesRead: 2,
        stepsUsed: 2,
      }),
    });

    // Wait briefly for job to pause at awaiting_approval
    await new Promise((r) => setTimeout(r, 60));
    const active = getActiveJob(jobId);
    assert.ok(active, 'Expected job to be registered while awaiting approval');

    // Inject a steering instruction and approve an edited plan
    active!.steer('Focus specifically on 2026 failover numbers');
    const approved = active!.approvePlan({
      title: 'Edited Cache Comparison Plan',
      steps: [
        {
          id: 's1',
          title: 'Research 2026 latency benchmarks',
          specialist: 'web_researcher',
          status: 'pending',
        },
        {
          id: 's2',
          title: 'Research failover architectures',
          specialist: 'academic_analyst',
          status: 'pending',
        },
      ],
    });
    assert.equal(approved, true);

    const result = await runPromise;
    assert.equal(result.status, 'completed');
    assert.equal(result.plan?.title, 'Edited Cache Comparison Plan');
    assert.equal(result.synthesisOutline, '1. Benchmarks\n2. Failover\n3. Recommendation');

    // Deep mode mandatory verifier should have run automatically
    assert.ok(
      result.subagents.some((s) => s.specialist === 'fact_verifier'),
      'Expected mandatory fact_verifier subagent in deep mode',
    );
    assert.ok(result.sources.length >= 2);
    assert.ok(result.scratchpadNotes.length >= 3);

    // Steering note should have reached planner messages
    const sawSteer = plannerLlm.seenMessages.some((msgs) =>
      msgs.some((m) => String(m.content || '').includes('2026 failover numbers')),
    );
    assert.equal(sawSteer, true);

    // Verify DB persistence
    const savedJob = await dbRepo.getResearchJob(jobId);
    assert.equal(savedJob?.status, 'completed');
    const savedSubs = await dbRepo.listResearchJobSubagents(jobId);
    assert.equal(savedSubs.length, 3);
    const savedArtifacts = await dbRepo.listResearchJobArtifacts(jobId);
    assert.ok(savedArtifacts.length >= 3);

    // Verify both plan and subagent_board UI blocks were emitted
    const blocks = session.getAllBlocks();
    assert.ok(blocks.some((b) => b.type === 'ui' && b.data.kind === 'plan'));
    assert.ok(blocks.some((b) => b.type === 'ui' && b.data.kind === 'subagent_board'));
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function subagentToolContext(
  overrides: Partial<SubagentToolContext> = {},
): SubagentToolContext {
  return {
    state: {
      id: 'sub_tools',
      specialist: 'web_researcher',
      goal: 'g',
      status: 'running',
      pagesRead: 0,
      stepsUsed: 1,
      maxSteps: 4,
    } as SubagentToolContext['state'],
    scratchpad: new JobScratchpad('job_tools', { persistToDb: false }),
    sourceRegistry: new SourceRegistry(),
    collectedSnippets: [],
    emitBoardUpdate: () => undefined,
    signal: new AbortController().signal,
    toolName: 'web_search',
    cleanContent: '',
    finalSummary: '',
    wroteNoteKey: undefined,
    actionConfig: {} as SubagentToolContext['actionConfig'],
    ...overrides,
  };
}

test('Phase 7: subagent done tool finishes with the given summary', () => {
  assert.deepEqual(doneTool({ summary: 'Found [1]' }, subagentToolContext()), {
    content: '{"ok":true}',
    finalSummary: 'Found [1]',
    finished: true,
  });
  assert.equal(
    doneTool({}, subagentToolContext()).finalSummary,
    'Research subagent completed.',
  );
});

test('Phase 7: subagent write_note tool saves the note and the live summary', async () => {
  const context = subagentToolContext();
  const result = await writeNoteTool({ key: 'facts', content: 'A [1]' }, context);
  assert.equal(result.wroteNoteKey, 'sub_tools-facts');
  assert.equal(result.finalSummary, 'A [1]');
  assert.equal(context.state.scratchpadKey, 'sub_tools-facts');
  assert.equal(context.state.summary, 'A [1]');
});

test('Phase 7: subagent list_notes tool lists the scratchpad', async () => {
  const context = subagentToolContext();
  await context.scratchpad.writeNote('facts', 'A', 'sub_tools', 'note');
  const listed = JSON.parse(listNotesTool({}, context).content);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].key, 'facts');
});

test('Phase 7: subagent read_note tool returns the note or an error', async () => {
  const context = subagentToolContext();
  await context.scratchpad.writeNote('facts', 'A', 'sub_tools', 'note');
  assert.equal((await readNoteTool({ key: 'facts' }, context)).content, 'A');
  assert.equal(
    (await readNoteTool({ key: 'none' }, context)).content,
    '{"error":"Note not found"}',
  );
});

test('Phase 7: subagent scrape_url tool registers the scraped page', async () => {
  vi.spyOn(Scraper, 'scrape').mockImplementation(async () => ({ title: 'Page', content: 'text' }));
  const context = subagentToolContext();
  const result = await scrapeUrlTool({ url: 'https://example.com/p' }, context);
  assert.equal(result.content, '[1] Page (https://example.com/p):\ntext');
  assert.equal(context.state.pagesRead, 1);
  assert.equal(context.sourceRegistry.size(), 1);
  assert.deepEqual(context.collectedSnippets, ['[1] Page: text']);
});

test('Phase 7: subagent search action tool cites results and reports failures', async () => {
  const execute = vi.spyOn(ActionRegistry, 'execute').mockImplementation(async () => ({
    type: 'search_results',
    results: [
      { content: 'hit', metadata: { title: 'S', url: 'https://example.com/s' } },
    ],
  }));
  const context = subagentToolContext();
  const result = await searchActionTool({ queries: ['q'] }, context);
  assert.equal(result.content, '[1] S (https://example.com/s): hit');
  assert.equal(context.state.currentActivity, 'Running web_search');
  assert.equal(context.collectedSnippets.length, 1);

  execute.mockImplementation(async () => {
    throw new Error('search down');
  });
  assert.equal(
    (await searchActionTool({}, context)).content,
    '{"error":"search down"}',
  );
});

function createToolTestContext(overrides?: Partial<OrchestratorToolContext>): {
  ctx: OrchestratorToolContext;
  session: SessionManager;
  registry: SourceRegistry;
  scratchpad: JobScratchpad;
  coordinator: SubagentCoordinator;
} {
  const session = SessionManager.createSession();
  const registry = new SourceRegistry();
  const scratchpad = new JobScratchpad('job_tools_test', { persistToDb: false });
  const dummyLlm = new MockPlannerLLM(() => ({ content: 'ok', toolCalls: [] }));
  const coordinator = new SubagentCoordinator({
    jobId: 'job_tools_test',
    effort: 'deep',
    maxConcurrency: 2,
    maxSubagents: 4,
    defaultMaxSteps: 3,
    defaultTimeoutMs: 5000,
    session,
    sourceRegistry: registry,
    scratchpad,
    subagentLlm: dummyLlm,
    verifierLlm: dummyLlm,
    embedding: new MockEmbedding(),
    sources: ['web'],
    fileIds: [],
    classification: {
      classification: {
        skipSearch: false,
        personalSearch: false,
        academicSearch: false,
        discussionSearch: false,
        showCalculationWidget: false,
      },
      standaloneFollowUp: 'test',
    },
    persistToDb: false,
    subagentRunnerOverride: async (state, signal) => {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 500);
        signal.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new Error('Aborted'));
        });
      });
      return {
        summary: `Summary for ${state.goal}`,
        chunks: [],
        pagesRead: 1,
        stepsUsed: 1,
      };
    },
  });

  const ctx: OrchestratorToolContext = {
    jobId: 'job_tools_test',
    session,
    coordinator,
    sourceRegistry: registry,
    scratchpad,
    getStatus: () => 'running',
    setStatus: () => {},
    getPlan: () => undefined,
    setPlan: () => {},
    emitOrUpdatePlanBlock: () => {},
    persistJob: async () => {},
    waitForPlanApproval: async () => true,
    setSynthesisOutline: () => {},
    setFinished: () => {},
    ...overrides,
  };

  return { ctx, session, registry, scratchpad, coordinator };
}

test('Phase 7: checkSubagents returns active states, remaining budget, and source count', async () => {
  const { ctx, registry, coordinator } = createToolTestContext();
  registry.register({
    content: 'Source A',
    metadata: { title: 'A', url: 'https://example.com/a' },
  });
  const spawned = coordinator.spawn({ specialist: 'web_researcher', goal: 'Check test' });
  const res = await checkSubagents({}, ctx);
  const parsed = JSON.parse(res.content);
  assert.equal(parsed.subagents.length, 1);
  assert.equal(parsed.subagents[0].id, spawned.subagentId);
  assert.equal(parsed.remainingBudget, 3);
  assert.equal(parsed.sourceCount, 1);
  coordinator.cancelAll('cleanup');
});

test('Phase 7: cancelSubagent cancels a running subagent and handles invalid args', async () => {
  const { ctx, coordinator } = createToolTestContext();
  const spawned = coordinator.spawn({ specialist: 'web_researcher', goal: 'Slow task' });
  const okRes = await cancelSubagent({ id: spawned.subagentId, reason: 'No longer needed' }, ctx);
  assert.deepEqual(JSON.parse(okRes.content), { cancelled: true });

  const badRes = await cancelSubagent({}, ctx);
  assert.deepEqual(JSON.parse(badRes.content), { cancelled: false });
});

test('Phase 7: listScratchpad lists saved notes metadata', async () => {
  const { ctx, scratchpad } = createToolTestContext();
  await scratchpad.writeNote('alpha-note', 'Alpha content', 'sub_1', 'note');
  const res = await listScratchpad({}, ctx);
  const parsed = JSON.parse(res.content);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].key, 'alpha-note');
});

test('Phase 7: readScratchpad returns note content or not-found error', async () => {
  const { ctx, scratchpad } = createToolTestContext();
  await scratchpad.writeNote('beta-note', 'Beta content', 'sub_1', 'note');
  const hit = await readScratchpad({ key: 'beta-note' }, ctx);
  assert.equal(hit.content, 'Beta content');

  const miss = await readScratchpad({ key: 'missing-note' }, ctx);
  assert.deepEqual(JSON.parse(miss.content), { error: 'Scratchpad note not found' });
});

test('Phase 7: writeScratchpad persists orchestrator draft note and rejects invalid args', async () => {
  const { ctx, scratchpad } = createToolTestContext();
  const okRes = await writeScratchpad({ key: 'gap-analysis', content: 'Need more data' }, ctx);
  assert.deepEqual(JSON.parse(okRes.content), { ok: true, key: 'gap-analysis' });
  const saved = await scratchpad.readNote('gap-analysis');
  assert.equal(saved?.content, 'Need more data');

  const badRes = await writeScratchpad({ key: 123 }, ctx);
  assert.deepEqual(JSON.parse(badRes.content), { error: 'Invalid write_scratchpad arguments' });
});

test('Phase 7: renderUiBlock emits valid UI block to session and rejects invalid block', async () => {
  const { ctx, session } = createToolTestContext();
  const okRes = await renderUiBlock(
    {
      block: {
        kind: 'diagram',
        title: 'Flow',
        code: 'graph TD; A-->B;',
      },
    },
    ctx,
  );
  const parsedOk = JSON.parse(okRes.content);
  assert.equal(parsedOk.ok, true);
  assert.equal(parsedOk.kind, 'diagram');
  assert.equal(session.getAllBlocks().length, 1);

  const badRes = await renderUiBlock({ block: { kind: 'unknown_kind' } }, ctx);
  const parsedBad = JSON.parse(badRes.content);
  assert.equal(parsedBad.ok, false);
  assert.ok(parsedBad.error);
});

test('Phase 7: DeepResearchOrchestrator delivers steering message to next step during run', async () => {
  const tmpDir = await setupIsolatedSqlite();
  try {
    const session = SessionManager.createSession();
    const jobId = 'job_orch_steer_live';
    let steered = false;

    const plannerLlm = new MockPlannerLLM((turn) => {
      if (turn === 0) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_s1',
              name: 'spawn_subagent',
              arguments: {
                specialist: 'web_researcher',
                goal: 'Initial research angle',
              },
            },
          ],
        };
      }
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_s2',
              name: 'wait_subagents',
              arguments: { mode: 'all' },
            },
          ],
        };
      }
      return {
        content: '',
        toolCalls: [
          {
            id: 'tc_s3',
            name: 'finish_research',
            arguments: { synthesisOutline: 'Steered outline' },
          },
        ],
      };
    });

    const orchestrator = new DeepResearchOrchestrator();
    const result = await orchestrator.run(session, {
      jobId,
      query: 'Compare cache failover',
      standaloneQuery: 'Compare cache failover',
      chatHistory: [],
      effort: 'balanced',
      sources: ['web'],
      fileIds: [],
      classification: {
        classification: {
          skipSearch: false,
          personalSearch: false,
          academicSearch: false,
          discussionSearch: false,
          showCalculationWidget: false,
        },
        standaloneFollowUp: 'Compare cache failover',
      },
      plannerLlm,
      subagentLlm: plannerLlm,
      verifierLlm: plannerLlm,
      embedding: new MockEmbedding(),
      persistToDb: false,
      subagentRunnerOverride: async (state) => {
        if (!steered) {
          steered = true;
          getActiveJob(jobId)?.steer('Include 2026 latency numbers');
        }
        return {
          summary: `Findings for ${state.goal}`,
          chunks: [
            {
              content: 'Source content',
              metadata: { title: 'Source', url: 'https://example.com/steer' },
            },
          ],
          pagesRead: 1,
          stepsUsed: 1,
        };
      },
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.synthesisOutline, 'Steered outline');
    assert.ok(plannerLlm.seenMessages.length >= 2);
    const reachedNextStep = plannerLlm.seenMessages
      .slice(1)
      .some((msgs) =>
        msgs.some((m) => String(m.content || '').includes('Include 2026 latency numbers')),
      );
    assert.equal(reachedNextStep, true);
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 7: DeepResearchOrchestrator ends run when plan is refused', async () => {
  const tmpDir = await setupIsolatedSqlite();
  try {
    const session = SessionManager.createSession();
    const jobId = 'job_orch_plan_refused';

    const plannerLlm = new MockPlannerLLM((turn) => {
      if (turn === 0) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_r1',
              name: 'create_plan',
              arguments: {
                title: 'Refused Plan',
                steps: [
                  {
                    id: 's1',
                    title: 'First step',
                    specialist: 'web_researcher',
                  },
                ],
              },
            },
          ],
        };
      }
      throw new Error('Planner should not be called after plan refusal');
    });

    const orchestrator = new DeepResearchOrchestrator();
    const runPromise = orchestrator.run(session, {
      jobId,
      query: 'Refused plan query',
      standaloneQuery: 'Refused plan query',
      chatHistory: [],
      effort: 'deep',
      sources: ['web'],
      fileIds: [],
      classification: {
        classification: {
          skipSearch: false,
          personalSearch: false,
          academicSearch: false,
          discussionSearch: false,
          showCalculationWidget: false,
        },
        standaloneFollowUp: 'Refused plan query',
      },
      plannerLlm,
      subagentLlm: plannerLlm,
      verifierLlm: plannerLlm,
      embedding: new MockEmbedding(),
      reviewPlanFirst: true,
      persistToDb: false,
    });

    await new Promise((r) => setTimeout(r, 60));
    const active = getActiveJob(jobId);
    assert.ok(active, 'Expected job to be registered while awaiting approval');
    active!.cancelJob('User rejected plan');

    const result = await runPromise;
    assert.equal(result.status, 'cancelled');
    assert.equal(result.cancelled, true);
    assert.equal(result.subagents.length, 0);
    assert.equal(plannerLlm.seenMessages.length, 1);
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 7: DeepResearchOrchestrator ends run with partial findings when time limit is reached', async () => {
  const tmpDir = await setupIsolatedSqlite();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 0 });
  try {
    const session = SessionManager.createSession();
    const jobId = 'job_orch_timeout';
    let turn2Started = false;

    const plannerLlm = new MockPlannerLLM((turn, input) => {
      if (turn === 0) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_t1',
              name: 'spawn_subagent',
              arguments: {
                specialist: 'web_researcher',
                goal: 'Gather initial source',
              },
            },
          ],
        };
      }
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [
            {
              id: 'tc_t2',
              name: 'wait_subagents',
              arguments: { mode: 'all' },
            },
          ],
        };
      }
      turn2Started = true;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({
            content: '',
            toolCalls: [
              {
                id: 'tc_t3',
                name: 'finish_research',
                arguments: { synthesisOutline: 'Should not finish after timeout' },
              },
            ],
          });
        }, 30_000);
        input.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('Aborted by timeout'));
          },
          { once: true },
        );
      });
    });

    const orchestrator = new DeepResearchOrchestrator();
    const runPromise = orchestrator.run(session, {
      jobId,
      query: 'Timeout test query',
      standaloneQuery: 'Timeout test query',
      chatHistory: [],
      effort: 'balanced',
      sources: ['web'],
      fileIds: [],
      classification: {
        classification: {
          skipSearch: false,
          personalSearch: false,
          academicSearch: false,
          discussionSearch: false,
          showCalculationWidget: false,
        },
        standaloneFollowUp: 'Timeout test query',
      },
      plannerLlm,
      subagentLlm: plannerLlm,
      verifierLlm: plannerLlm,
      embedding: new MockEmbedding(),
      maxDurationSeconds: 1,
      persistToDb: false,
      subagentRunnerOverride: async (state) => ({
        summary: `Partial findings for ${state.goal}`,
        chunks: [
          {
            content: 'Partial source content',
            metadata: { title: 'Partial Source', url: 'https://example.com/partial' },
          },
        ],
        pagesRead: 1,
        stepsUsed: 1,
      }),
    });

    // Drain microtasks and I/O until turn 2 (the slow model call) starts
    for (let i = 0; i < 200 && !turn2Started; i++) {
      await new Promise((r) => setImmediate(r));
      vi.advanceTimersByTime(5);
    }
    assert.equal(turn2Started, true, 'Expected turn 2 to start');

    // Advance past effectiveTotalDurationMs (15_000 ms)
    vi.advanceTimersByTime(15_500);
    await new Promise((r) => setImmediate(r));
    // Tick past 30_000 ms so an un-aborted model call would resolve and fail the assertion instead of hanging
    vi.advanceTimersByTime(15_500);

    const result = await runPromise;
    assert.equal(result.status, 'completed');
    assert.equal(result.cancelled, false);
    assert.equal(result.sources.length, 1);
    assert.equal(result.scratchpadNotes.length, 1);
    assert.equal(result.synthesisOutline, undefined);
  } finally {
    vi.useRealTimers();
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function orchestratorInput(
  jobId: string,
  plannerLlm: MockPlannerLLM,
): Parameters<DeepResearchOrchestrator['run']>[1] {
  return {
    jobId,
    query: 'Cache failover',
    standaloneQuery: 'Cache failover',
    chatHistory: [],
    effort: 'deep',
    sources: ['web'],
    fileIds: [],
    classification: {
      classification: {
        skipSearch: false,
        personalSearch: false,
        academicSearch: false,
        discussionSearch: false,
        showCalculationWidget: false,
      },
      standaloneFollowUp: 'Cache failover',
    },
    plannerLlm,
    subagentLlm: plannerLlm,
    verifierLlm: plannerLlm,
    embedding: new MockEmbedding(),
    persistToDb: false,
  };
}

const planCall = {
  id: 'tc_plan',
  name: 'create_plan',
  arguments: {
    title: 'Plan',
    steps: [{ id: 's1', title: 'First step', specialist: 'web_researcher' }],
  },
};
const spawnCall = {
  id: 'tc_spawn',
  name: 'spawn_subagent',
  arguments: { specialist: 'web_researcher', goal: 'Angle', planStepId: 's1' },
};

async function drainUntil(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) {
    await new Promise((r) => setImmediate(r));
  }
}

test('Phase 7: cancel while the model answers stops the run at once and starts no helper', async () => {
  const tmpDir = await setupIsolatedSqlite();
  try {
    let answer: (() => void) | undefined;
    let modelSignal: AbortSignal | undefined;
    let helpersStarted = 0;
    // A model that ignores the abort and still answers with tool calls.
    const plannerLlm = new MockPlannerLLM((_turn, input) => {
      modelSignal = input.signal;
      return new Promise<GenerateTextOutput>((resolve) => {
        answer = () => resolve({ content: '', toolCalls: [planCall, spawnCall] });
      });
    });

    const runPromise = new DeepResearchOrchestrator().run(SessionManager.createSession(), {
      ...orchestratorInput('job_cancel_answer', plannerLlm),
      subagentRunnerOverride: async () => {
        helpersStarted++;
        return { summary: 's', chunks: [], pagesRead: 0, stepsUsed: 1 };
      },
    });

    await drainUntil(() => Boolean(answer));
    getActiveJob('job_cancel_answer')!.cancelJob('stop');
    const abortedAtOnce = modelSignal?.aborted;
    answer!();

    const result = await runPromise;
    assert.equal(abortedAtOnce, true, 'Expected the model call to be aborted');
    assert.equal(result.status, 'cancelled');
    assert.equal(result.plan, undefined, 'Expected no tool call of the answer to run');
    assert.equal(result.subagents.length, 0);
    assert.equal(helpersStarted, 0);
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 7: time spent waiting for plan approval does not count for the time limit', async () => {
  const tmpDir = await setupIsolatedSqlite();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 0 });
  try {
    const jobId = 'job_slow_approval';
    let lastTurnStarted = false;
    let ended = false;
    const plannerLlm = new MockPlannerLLM((turn, input) => {
      if (turn === 0) return { content: '', toolCalls: [planCall] };
      if (turn === 1) return { content: '', toolCalls: [spawnCall] };
      if (turn === 2) {
        return {
          content: '',
          toolCalls: [{ id: 'tc_wait', name: 'wait_subagents', arguments: { mode: 'all' } }],
        };
      }
      // Never answers: only the time limit ends the run.
      lastTurnStarted = true;
      return new Promise<GenerateTextOutput>((_resolve, reject) => {
        input.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      });
    });

    const runPromise = new DeepResearchOrchestrator().run(SessionManager.createSession(), {
      ...orchestratorInput(jobId, plannerLlm),
      reviewPlanFirst: true,
      maxDurationSeconds: 15,
      subagentRunnerOverride: async (state) => ({
        summary: `Notes for ${state.goal}`,
        chunks: [
          { content: 'c', metadata: { title: 't', url: 'https://example.com/approval' } },
        ],
        pagesRead: 1,
        stepsUsed: 1,
      }),
    });
    void runPromise.finally(() => {
      ended = true;
    });

    await drainUntil(() => plannerLlm.seenMessages.length === 1);
    await drainUntil(() => false);
    vi.advanceTimersByTime(60_000);
    await drainUntil(() => ended);
    assert.equal(ended, false, 'A plan waiting for approval must not end the run');
    assert.equal(getActiveJob(jobId)!.approvePlan(), true);

    await drainUntil(() => lastTurnStarted);
    assert.equal(lastTurnStarted, true, 'Expected the research to run after approval');

    // The limit still applies to the time that is not spent waiting.
    vi.advanceTimersByTime(15_500);
    const result = await runPromise;
    assert.equal(result.status, 'completed');
    assert.equal(result.sources.length, 1);
  } finally {
    vi.useRealTimers();
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function createCoordinatorForRunnerTests(overrides: {
  subagentLlm: BaseLLM<Record<string, never>>;
  maxConcurrency?: number;
  defaultMaxSteps?: number;
  defaultTimeoutMs?: number;
}) {
  const session = SessionManager.createSession();
  const registry = new SourceRegistry();
  const scratchpad = new JobScratchpad('job_runner_test', { persistToDb: false });
  return {
    session,
    registry,
    scratchpad,
    coord: new SubagentCoordinator({
      jobId: 'job_runner_test',
      effort: 'balanced',
      maxConcurrency: overrides.maxConcurrency ?? 1,
      maxSubagents: 4,
      defaultMaxSteps: overrides.defaultMaxSteps ?? 3,
      defaultTimeoutMs: overrides.defaultTimeoutMs ?? 5000,
      session,
      sourceRegistry: registry,
      scratchpad,
      subagentLlm: overrides.subagentLlm,
      verifierLlm: overrides.subagentLlm,
      embedding: new MockEmbedding(),
      sources: ['web'],
      fileIds: [],
      classification: {
        classification: {
          skipSearch: false,
          personalSearch: false,
          academicSearch: false,
          discussionSearch: false,
          showCalculationWidget: false,
        },
        standaloneFollowUp: 'test',
      },
      persistToDb: false,
    }),
  };
}

test('Phase 7: SubagentCoordinator stops at step limit and saves collected findings', async () => {
  vi.spyOn(ActionRegistry, 'execute').mockImplementation(async () => ({
    type: 'search_results',
    results: [
      {
        content: 'Step limit finding',
        metadata: { title: 'Step Source', url: 'https://example.com/step' },
      },
    ],
  }));

  let turnCount = 0;
  const subagentLlm = new MockPlannerLLM(() => {
    turnCount += 1;
    return {
      content: '',
      toolCalls: [
        {
          id: `tc_step_${turnCount}`,
          name: 'web_search',
          arguments: { type: 'web_search', queries: [`query ${turnCount}`] },
        },
      ],
    };
  });

  const { coord } = createCoordinatorForRunnerTests({
    subagentLlm,
    defaultMaxSteps: 2,
  });

  const spawned = coord.spawn({
    specialist: 'web_researcher',
    goal: 'Hit step limit',
  });
  const res = await coord.wait({ ids: [spawned.subagentId], mode: 'all', timeoutMs: 3000 });
  const sub = res.subagents[0];
  assert.ok(sub);
  assert.equal(sub.status, 'completed');
  assert.equal(sub.stepsUsed, 2);
  assert.equal(turnCount, 2);
  assert.match(sub.summary || '', /Step Source/);
});

test('Phase 7: SubagentCoordinator cancels during a running tool and releases concurrency slot', async () => {
  let firstToolStarted = false;
  let callIndex = 0;
  vi.spyOn(ActionRegistry, 'execute').mockImplementation(async () => {
    callIndex += 1;
    if (callIndex === 1) {
      firstToolStarted = true;
      // Never resolves on its own; must be interrupted by runner signal
      return new Promise(() => {});
    }
    return {
      type: 'search_results',
      results: [
        {
          content: 'Second subagent result',
          metadata: { title: 'Second', url: 'https://example.com/second' },
        },
      ],
    };
  });

  let llmTurn = 0;
  const subagentLlm = new MockPlannerLLM(() => {
    llmTurn += 1;
    if (llmTurn <= 2) {
      return {
        content: '',
        toolCalls: [
          {
            id: `tc_tool_${llmTurn}`,
            name: 'web_search',
            arguments: { type: 'web_search', queries: ['q'] },
          },
        ],
      };
    }
    return {
      content: '',
      toolCalls: [
        {
          id: 'tc_done',
          name: 'done',
          arguments: { summary: 'Second completed [1]' },
        },
      ],
    };
  });

  const { coord } = createCoordinatorForRunnerTests({
    subagentLlm,
    maxConcurrency: 1,
    defaultMaxSteps: 4,
  });

  const first = coord.spawn({
    specialist: 'web_researcher',
    goal: 'First subagent hangs in tool',
  });

  for (let i = 0; i < 100 && !firstToolStarted; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(firstToolStarted, true);

  assert.equal(coord.cancel(first.subagentId), true);

  // If the semaphore was not released on cancel, this second subagent (maxConcurrency: 1) would deadlock
  const second = coord.spawn({
    specialist: 'web_researcher',
    goal: 'Second subagent runs after cancel',
  });

  const res = await coord.wait({ ids: [second.subagentId], mode: 'all', timeoutMs: 2000 });
  assert.equal(res.timedOut, false);
  const firstSub = res.subagents.find((s) => s.id === first.subagentId);
  const secondSub = res.subagents.find((s) => s.id === second.subagentId);
  assert.equal(firstSub?.status, 'cancelled');
  assert.equal(secondSub?.status, 'completed');
});

test('Phase 7: SubagentCoordinator keeps partial findings when time limit is reached', async () => {
  vi.spyOn(ActionRegistry, 'execute').mockImplementation(async () => ({
    type: 'search_results',
    results: [
      {
        content: 'Partial timeout finding',
        metadata: { title: 'Partial Source', url: 'https://example.com/partial-sub' },
      },
    ],
  }));

  const subagentLlm = new MockPlannerLLM(async (turn) => {
    if (turn === 0) {
      return {
        content: '',
        toolCalls: [
          {
            id: 'tc_p1',
            name: 'web_search',
            arguments: { type: 'web_search', queries: ['partial'] },
          },
        ],
      };
    }
    // Second turn stalls past defaultTimeoutMs
    await new Promise((r) => setTimeout(r, 400));
    return {
      content: '',
      toolCalls: [
        {
          id: 'tc_p2',
          name: 'done',
          arguments: { summary: 'Too late' },
        },
      ],
    };
  });

  const { coord } = createCoordinatorForRunnerTests({
    subagentLlm,
    defaultMaxSteps: 4,
    defaultTimeoutMs: 80,
  });

  const spawned = coord.spawn({
    specialist: 'web_researcher',
    goal: 'Time limit with partial findings',
  });
  const res = await coord.wait({ ids: [spawned.subagentId], mode: 'all', timeoutMs: 2000 });
  const sub = res.subagents[0];
  assert.ok(sub);
  assert.equal(sub.status, 'completed');
  assert.equal(sub.currentActivity, 'Completed (time limit)');
  assert.match(sub.summary || '', /Partial Source/);
});

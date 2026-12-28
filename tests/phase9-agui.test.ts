import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import z from 'zod';
import { EventType, type BaseEvent } from '@ag-ui/core';
import { EventEncoder } from '@ag-ui/encoder';
import { PROTOCOL_VERSION } from '@ag-ui/core';
import { runMigrations, resetMigrationsState } from '../src/lib/db/migrate';
import { closeDbConnections } from '../src/lib/db/client';
import ModelRegistry from '../src/lib/models/registry';
import SearchAgent from '../src/lib/agents/search';

function setupTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-phase9-'));
  process.env.DATA_DIR = dir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_BACKEND = 'none';
  process.env.S3_ENABLED = 'false';
  process.env.OIDC_ENABLED = 'false';
  process.env.API_KEY_REQUIRED = 'false';
  return dir;
}

test('Phase 9: ThinkingStreamSplitter handles chunk-split <think> tags cleanly', async () => {
  const { ThinkingStreamSplitter } = await import('../src/lib/agui');
  const splitter = new ThinkingStreamSplitter();

  const chunks = [
    '<thi',
    'nk>Planning ',
    'step 1</th',
    'ink>Final ',
    'answer.<think>Quick check</think> Done.',
  ];
  const out: { kind: 'reasoning' | 'text'; delta: string }[] = [];
  for (const c of chunks) {
    out.push(...splitter.push(c));
  }
  out.push(...splitter.flush());

  const reasoning = out
    .filter((p) => p.kind === 'reasoning')
    .map((p) => p.delta)
    .join('');
  const text = out
    .filter((p) => p.kind === 'text')
    .map((p) => p.delta)
    .join('');

  assert.equal(reasoning, 'Planning step 1Quick check');
  assert.equal(text, 'Final answer. Done.');
});

test('Phase 9: jsonSchemaToZodObject and parseAgUiRunInput normalize Tier 1 & Tier 2 inputs', async () => {
  const { jsonSchemaToZodObject, parseAgUiRunInput } = await import(
    '../src/lib/agui'
  );

  const zodObj = jsonSchemaToZodObject({
    type: 'object',
    properties: {
      theme: { type: 'string', enum: ['light', 'dark'], description: 'UI theme' },
      limit: { type: 'integer' },
      tags: { type: 'array', items: { type: 'string' } },
    },
    required: ['theme'],
  });
  const roundTripped = z.toJSONSchema(zodObj) as any;
  assert.deepEqual(roundTripped.required, ['theme']);
  assert.deepEqual(roundTripped.properties.theme.enum, ['light', 'dark']);
  assert.equal(roundTripped.properties.limit.type, 'integer');
  assert.equal(roundTripped.properties.tags.type, 'array');

  // Parse RunAgentInput with trailing frontend tool result + context + forwardedProps
  const parsed = parseAgUiRunInput(
    {
      threadId: 'thread-1',
      runId: 'run-2',
      messages: [
        { id: 'm1', role: 'user', content: 'Summarize my open dashboard filters' },
        {
          id: 'm2',
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'tc-1',
              type: 'function',
              function: { name: 'get_filters', arguments: '{}' },
            },
          ],
        },
        {
          id: 'm3',
          role: 'tool',
          toolCallId: 'tc-1',
          content: '{"region":"us-east","range":"7d"}',
        },
      ],
      context: [{ description: 'Active page', value: '/dashboard' }],
      tools: [{ name: 'get_filters', description: 'Reads filters' }],
      forwardedProps: {
        sources: ['web', 'research_kb'],
        disableTimeouts: true,
        reviewPlanFirst: true,
      },
    },
    'deep',
  );

  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.data.effort, 'deep');
  assert.equal(parsed.data.mode, 'research');
  assert.equal(parsed.data.hasTrailingToolResults, true);
  assert.equal(parsed.data.disableTimeouts, true);
  assert.equal(parsed.data.reviewPlanFirst, true);
  assert.ok(parsed.data.followUp.includes('Summarize my open dashboard filters'));
  assert.ok(parsed.data.followUp.includes('us-east'));
  assert.ok(parsed.data.systemInstructions.includes('/dashboard'));
  assert.deepEqual(parsed.data.sources, ['web', 'research_kb']);

  // Parse web-search preset
  const ws = parseAgUiRunInput(
    {
      threadId: 'thread-ws',
      runId: 'run-ws',
      messages: [{ id: 'u1', role: 'user', content: 'pgvector hnsw' }],
      forwardedProps: { limit: 15, summarize: false },
    },
    'web-search',
  );
  assert.equal(ws.ok, true);
  if (!ws.ok) return;
  assert.equal(ws.data.mode, 'web-search');
  assert.equal(ws.data.webSearchLimit, 15);
  assert.equal(ws.data.webSearchSummarize, false);
});

test('Phase 9: AgUiSessionBridge streams full Tier 1 lifecycle, subagents, reasoning, state deltas, and UI blocks', async () => {
  const { AgUiSessionBridge } = await import('../src/lib/agui');
  const events: BaseEvent[] = [];
  const encoder = new EventEncoder();

  const bridge = new AgUiSessionBridge({
    threadId: 'thr-1',
    runId: 'run-1',
    effort: 'deep',
    sources: ['web'],
    sessionId: 'sess-1',
    messageId: 'msg-1',
    enableInterrupts: false,
    emit: (ev) => {
      // Ensure every event encodes cleanly through @ag-ui/encoder SSE
      const sse = encoder.encodeSSE(ev);
      assert.ok(sse.startsWith('data: '));
      events.push(ev);
    },
  });

  bridge.start(true);

  // Plan block
  bridge.onSessionEvent('data', {
    type: 'block',
    block: {
      id: 'ui_plan_1',
      type: 'ui',
      data: {
        kind: 'plan',
        jobId: 'job_abc',
        title: 'Compare vector databases',
        effort: 'deep',
        status: 'running',
        awaitingApproval: false,
        steps: [{ id: 's1', title: 'Benchmark p95 latency', status: 'running' }],
      },
    },
  });

  // Subagent board -> running -> completed
  bridge.onSessionEvent('data', {
    type: 'block',
    block: {
      id: 'ui_board_1',
      type: 'ui',
      data: {
        kind: 'subagent_board',
        jobId: 'job_abc',
        maxConcurrency: 4,
        subagents: [
          {
            id: 'sa_1',
            specialist: 'web_researcher',
            goal: 'Gather pgvector benchmarks',
            modelRole: 'deepSubagent',
            status: 'running',
            stepsUsed: 1,
            maxSteps: 6,
            pagesRead: 0,
            startedAt: new Date().toISOString(),
          },
        ],
      },
    },
  });

  bridge.onSessionEvent('data', {
    type: 'updateBlock',
    blockId: 'ui_board_1',
    patch: [
      {
        op: 'replace',
        path: '/data',
        value: {
          kind: 'subagent_board',
          jobId: 'job_abc',
          maxConcurrency: 4,
          subagents: [
            {
              id: 'sa_1',
              specialist: 'web_researcher',
              goal: 'Gather pgvector benchmarks',
              modelRole: 'deepSubagent',
              status: 'completed',
              stepsUsed: 4,
              maxSteps: 6,
              pagesRead: 3,
              summary: 'Collected 2026 HNSW benchmarks',
              startedAt: new Date().toISOString(),
            },
          ],
        },
      },
    ],
  });

  // Sources block
  bridge.onSessionEvent('data', {
    type: 'block',
    block: {
      id: 'src_1',
      type: 'source',
      data: [
        {
          content: 'pgvector HNSW benchmark content',
          metadata: { title: 'pgvector Docs', url: 'https://github.com/pgvector/pgvector' },
        },
      ],
    },
  });

  bridge.onSessionEvent('data', { type: 'researchComplete' });

  // Streamed writer text with <think> + answer
  bridge.onSessionEvent('data', {
    type: 'block',
    block: { id: 'txt_1', type: 'text', data: '<think>Synthesizing benchmarks' },
  });
  bridge.onSessionEvent('data', {
    type: 'updateBlock',
    blockId: 'txt_1',
    patch: [
      {
        op: 'replace',
        path: '/data',
        value: '<think>Synthesizing benchmarks</think>pgvector delivers sub-10ms p95 [1].',
      },
    ],
  });

  // Rich Generative UI block
  bridge.onSessionEvent('data', {
    type: 'block',
    block: {
      id: 'ui_chart_1',
      type: 'ui',
      data: {
        kind: 'chart',
        chartType: 'bar',
        title: 'p95 Latency (ms)',
        xKey: 'db',
        series: [{ key: 'ms', label: 'ms' }],
        data: [{ db: 'pgvector', ms: 8 }],
      },
    },
  });

  bridge.onSessionEvent('end', {});

  const types = events.map((e) => e.type);
  assert.equal(types[0], EventType.RUN_STARTED);
  assert.ok(types.includes(EventType.STATE_SNAPSHOT));
  assert.ok(types.includes(EventType.STATE_DELTA));
  assert.ok(types.includes(EventType.ACTIVITY_SNAPSHOT));
  assert.ok(types.includes(EventType.SUBAGENT_STARTED));
  assert.ok(types.includes(EventType.SUBAGENT_FINISHED));
  assert.ok(types.includes(EventType.REASONING_START));
  assert.ok(types.includes(EventType.REASONING_MESSAGE_CONTENT));
  assert.ok(types.includes(EventType.REASONING_END));
  assert.ok(types.includes(EventType.TEXT_MESSAGE_START));
  assert.ok(types.includes(EventType.TEXT_MESSAGE_CONTENT));
  assert.ok(types.includes(EventType.TEXT_MESSAGE_END));
  assert.ok(types.includes(EventType.CUSTOM));
  assert.equal(types[types.length - 1], EventType.RUN_FINISHED);

  const textDeltas = events
    .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((e: any) => e.delta)
    .join('');
  assert.equal(textDeltas, 'pgvector delivers sub-10ms p95 [1].');

  const reasoningDeltas = events
    .filter((e) => e.type === EventType.REASONING_MESSAGE_CONTENT)
    .map((e: any) => e.delta)
    .join('');
  assert.equal(reasoningDeltas, 'Synthesizing benchmarks');
});

test('Phase 9: Tier 2 frontend tools handoff and HITL Plan Approval interrupt + resume', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();

  const {
    AgUiSessionBridge,
    runAgUiFrontendToolPass,
    getPendingAgUiInterrupt,
  } = await import('../src/lib/agui');
  const { registerActiveJob, unregisterActiveJob } = await import(
    '../src/lib/agents/deep/jobControl'
  );
  const { default: SessionManager } = await import('../src/lib/session');
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { GET: agUiGet, POST: agUiPost } = await import(
    '../src/app/api/ag-ui/route'
  );

  // 1. Tier 2B: Frontend tool pass invokes declared client tool
  const fakeLlm: any = {
    generateText: async () => ({
      content: '',
      toolCalls: [
        {
          id: 'tc_client_1',
          name: 'set_chart_filter',
          arguments: { metric: 'latency' },
        },
      ],
    }),
  };
  const pass = await runAgUiFrontendToolPass({
    llm: fakeLlm,
    tools: [
      {
        name: 'set_chart_filter',
        description: 'Updates chart metric in frontend UI',
        parameters: {
          type: 'object',
          properties: { metric: { type: 'string' } },
          required: ['metric'],
        },
      },
    ],
    followUp: 'Switch the chart to latency',
    chatHistory: [],
    systemInstructions: 'None',
  });
  assert.equal(pass.toolCalls.length, 1);
  assert.equal(pass.toolCalls[0].name, 'set_chart_filter');
  assert.deepEqual(pass.toolCalls[0].arguments, { metric: 'latency' });

  // 2. Auth scope checks & capability discovery
  const capRes = await agUiGet(new Request('http://localhost:3000/api/ag-ui'));
  assert.equal(capRes.status, 200);
  const capJson: any = await capRes.json();
  assert.equal(capJson.humanInTheLoop?.interrupts, true);
  assert.equal(capJson.tools?.clientProvided, true);
  assert.equal(capJson.multiAgent?.supported, true);
  assert.ok(Array.isArray(capJson.multiAgent?.subagents));

  const { token: scrapeOnly } = await createApiKey(
    { name: 'agui-scrape-only', scopes: ['scrape'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const { token: aguiToken, apiKey: aguiKey } = await createApiKey(
    { name: 'agui-allowed', scopes: ['agui'] },
    SYSTEM_ADMIN_ACTOR,
  );

  const forbidden = await agUiPost(
    new Request('http://localhost:3000/api/ag-ui', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${scrapeOnly}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        threadId: 't-forb',
        runId: 'r-forb',
        messages: [{ id: '1', role: 'user', content: 'hi' }],
      }),
    }),
  );
  assert.equal(forbidden.status, 403);

  // 3. Tier 2A: Plan Approval interrupt -> Resume via POST /api/ag-ui
  const session = SessionManager.createSession();
  const jobId = 'job_hitl_test';
  const interruptEvents: BaseEvent[] = [];
  let interruptedId = '';

  const bridge = new AgUiSessionBridge({
    threadId: 'thr-hitl',
    runId: 'run-hitl-1',
    effort: 'deep',
    sources: ['web'],
    sessionId: session.id,
    messageId: 'msg-hitl-1',
    enableInterrupts: true,
    emit: (ev) => interruptEvents.push(ev),
    onInterrupt: (id) => {
      interruptedId = id;
    },
  });

  bridge.start(true);
  bridge.onSessionEvent('data', {
    type: 'block',
    block: {
      id: 'ui_plan_hitl',
      type: 'ui',
      data: {
        kind: 'plan',
        jobId,
        title: 'HITL Test Plan',
        effort: 'deep',
        status: 'awaiting_approval',
        awaitingApproval: true,
        steps: [{ id: 's1', title: 'Step 1', status: 'pending' }],
      },
    },
  });

  assert.equal(interruptedId, `plan_approval:${jobId}`);
  assert.ok(getPendingAgUiInterrupt(interruptedId));
  const finishedEv = interruptEvents[interruptEvents.length - 1] as any;
  assert.equal(finishedEv.type, EventType.RUN_FINISHED);
  assert.equal(finishedEv.outcome.type, 'interrupt');
  assert.equal(finishedEv.outcome.interrupts[0].id, interruptedId);

  // Register a mock job controller that emits text + end when approved
  let approvedReceived = false;
  registerActiveJob({
    jobId,
    userId: `key:${aguiKey.id}`,
    approvePlan: () => {
      approvedReceived = true;
      setTimeout(() => {
        session.emitBlock({
          id: 'txt_resumed',
          type: 'text',
          data: 'Approved and synthesized.',
        });
        session.emit('end', {});
      }, 15);
      return true;
    },
    cancelJob: () => {},
    cancelSubagent: () => false,
    retrySubagent: () => ({ ok: false }),
    steer: () => {},
  });

  try {
    const resumeRes = await agUiPost(
      new Request('http://localhost:3000/api/ag-ui', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${aguiToken}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          threadId: 'thr-hitl',
          runId: 'run-hitl-2',
          messages: [{ id: 'u1', role: 'user', content: 'Run plan' }],
          resume: [
            {
              interruptId: interruptedId,
              status: 'resolved',
              payload: { approved: true },
            },
          ],
        }),
      }),
    );

    assert.equal(resumeRes.status, 200);
    const sseText = await resumeRes.text();
    assert.equal(approvedReceived, true);
    assert.ok(sseText.includes('"type":"RUN_STARTED"'));
    assert.ok(sseText.includes('Approved and synthesized.'));
    assert.ok(sseText.includes('"type":"RUN_FINISHED"'));
  } finally {
    unregisterActiveJob(jobId);
  }
});

test('Phase 9: A2UI v0.8 declarative surfaces over AG-UI and A2A (plans, subagents, visuals, web search, userAction)', async () => {
  const {
    A2UI_EXTENSION_URI,
    A2UI_MIME_TYPE,
    planToA2UISurface,
    subagentBoardToA2UISurface,
    richUIBlockToA2UISurface,
    webLookupToA2UISurface,
    toA2UIJsonl,
    parseA2UIUserAction,
  } = await import('../src/lib/a2ui');
  const { buildAgentCard, snapshotToA2ATask } = await import('../src/lib/a2a');
  const { AgUiSessionBridge } = await import('../src/lib/agui');

  // 1. Plan surface with awaitingApproval interactive Approve/Cancel buttons
  const planSurf = planToA2UISurface({
    kind: 'plan',
    jobId: 'job_a2ui_1',
    title: 'Evaluate A2UI',
    effort: 'deep',
    status: 'awaiting_approval',
    awaitingApproval: true,
    steps: [{ id: 's1', title: 'Inspect spec', status: 'pending' }],
  });
  assert.equal(planSurf.messages.length, 3);
  const compIds = (planSurf.messages[0] as any).surfaceUpdate.components.map(
    (c: any) => c.id,
  );
  assert.ok(compIds.includes('btn_approve'));
  assert.ok(compIds.includes('btn_cancel'));
  assert.equal((planSurf.messages[2] as any).beginRendering.root, 'root');
  assert.equal(toA2UIJsonl(planSurf.messages).split('\n').length, 3);

  // 2. Subagent board, rich UI blocks, and web lookup surfaces
  const boardSurf = subagentBoardToA2UISurface({
    kind: 'subagent_board',
    jobId: 'job_a2ui_1',
    maxConcurrency: 4,
    subagents: [
      {
        id: 'sa_1',
        specialist: 'web_researcher',
        goal: 'Check A2UI v0.8',
        modelRole: 'deepSubagent',
        status: 'completed',
        stepsUsed: 2,
        maxSteps: 6,
        pagesRead: 3,
      },
    ],
  });
  assert.equal((boardSurf.messages[2] as any).beginRendering.surfaceId, boardSurf.surfaceId);

  const tableSurf = richUIBlockToA2UISurface('tbl_1', {
    kind: 'comparison_table',
    title: 'Protocols',
    columns: [{ key: 'name', label: 'Protocol' }],
    rows: [{ name: 'AG-UI' }, { name: 'A2UI' }],
  });
  assert.ok(
    (tableSurf.messages[1] as any).dataModelUpdate.contents.some(
      (c: any) => c.key === 'tableJson',
    ),
  );

  const wsSurf = webLookupToA2UISurface({
    query: 'a2ui spec',
    overview: 'A2UI is a declarative JSON UI protocol.',
    results: [
      {
        rank: 1,
        title: 'A2UI Docs',
        url: 'https://a2ui.org',
        domain: 'a2ui.org',
        snippet: 'Declarative UI for agents',
        summary: 'Official A2UI spec',
      },
    ],
    suggestions: [],
    page: 1,
    totalReturned: 1,
    durationMs: 420,
    reranked: true,
    summarized: true,
    piiRedacted: false,
  });
  assert.equal(wsSurf.messages.length, 3);

  // 3. Parse A2UI userAction
  const ua = parseA2UIUserAction({
    userAction: {
      name: 'approve_plan',
      surfaceId: planSurf.surfaceId,
      context: { jobId: 'job_a2ui_1', approved: true },
    },
  });
  assert.equal(ua?.name, 'approve_plan');
  assert.equal(ua?.context.jobId, 'job_a2ui_1');

  // 4. A2A Agent Card extension + snapshotToA2ATask with includeA2UI
  const card = buildAgentCard('https://example.com');
  assert.ok(
    card.capabilities.extensions?.some((e: any) => e.uri === A2UI_EXTENSION_URI),
  );
  assert.ok(card.defaultOutputModes.includes(A2UI_MIME_TYPE));

  const taskWithA2UI = snapshotToA2ATask(
    {
      jobId: 'job_a2ui_1',
      status: 'completed',
      effort: 'deep',
      query: 'Evaluate A2UI',
      plan: { title: 'Evaluate A2UI', steps: [{ id: 's1', title: 'Done', status: 'completed' }] },
      subagents: [],
      sources: [],
      uiBlocks: [
        {
          kind: 'artifact',
          title: 'Checklist',
          artifactType: 'checklist',
          content: '- Ship A2UI',
        },
      ],
      report: 'Done.',
      updatedAt: new Date().toISOString(),
    } as any,
    { includeA2UI: true },
  );
  const a2uiArtifact = taskWithA2UI.artifacts?.find(
    (a) => a.artifactId === 'job_a2ui_1-a2ui-surfaces',
  );
  assert.ok(a2uiArtifact);
  assert.equal(a2uiArtifact!.parts[0].mimeType, A2UI_MIME_TYPE);

  // 5. AG-UI bridge emits CUSTOM a2ui.messages when enableA2UI is true
  const aguiEvents: BaseEvent[] = [];
  const bridge = new AgUiSessionBridge({
    threadId: 't-a2ui',
    runId: 'r-a2ui',
    effort: 'balanced',
    sources: ['web'],
    sessionId: 's-a2ui',
    messageId: 'm-a2ui',
    enableInterrupts: false,
    enableA2UI: true,
    emit: (e) => aguiEvents.push(e),
  });
  bridge.start(true);
  bridge.onSessionEvent('data', {
    type: 'block',
    block: {
      id: 'ui_diag_1',
      type: 'ui',
      data: {
        kind: 'diagram',
        title: 'Flow',
        code: 'flowchart LR\n  A-->B',
      },
    },
  });
  const a2uiCustom = aguiEvents.find(
    (e: any) => e.type === EventType.CUSTOM && e.name === 'a2ui.messages',
  ) as any;
  assert.ok(a2uiCustom);
  assert.equal(a2uiCustom.value.mimeType, A2UI_MIME_TYPE);
  assert.equal(a2uiCustom.value.messages.length, 3);
});

/** One chunk as text, `null` at end of stream; fails instead of hanging. */
async function nextChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('no chunk within 3s')), 3000);
  });
  try {
    const { value, done } = await Promise.race([reader.read(), late]);
    return done ? null : new TextDecoder().decode(value);
  } finally {
    clearTimeout(timer);
  }
}


test('Streams: AG-UI keeps its event bytes, sends keep-alives and ends when the client leaves', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-phase9-stream-'));
  process.env.DATA_DIR = tmpDir;
  process.env.AF_RSCH_DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  await closeDbConnections();
  resetMigrationsState();
  await runMigrations();
  try {
    t.mock.method(ModelRegistry.prototype, 'getActiveProviders', async () => [
      { id: 'p', chatModels: [{ key: 'm' }], embeddingModels: [{ key: 'e' }] },
    ] as any);
    t.mock.method(ModelRegistry.prototype, 'loadChatModel', async () => ({}) as any);
    t.mock.method(ModelRegistry.prototype, 'loadEmbeddingModel', async () => ({}) as any);
    let session: any;
    t.mock.method(SearchAgent.prototype, 'searchAsync', async (s: any) => {
      session = s;
    });
    const { createApiKey } = await import('../src/lib/auth/apiKeys');
    const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
    const { POST } = await import('../src/app/api/ag-ui/route');
    const { token } = await createApiKey(
      { name: 'agui-stream', scopes: ['agui'] },
      SYSTEM_ADMIN_ACTOR,
    );

    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    for (const leave of ['abort', 'cancel'] as const) {
      session = undefined;
      const now = Date.now(); // ticking the mocked timers moves the clock
      const client = new AbortController();
      const res = await POST(
        new Request('http://localhost:3000/api/ag-ui', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            threadId: `t-${leave}`,
            runId: `r-${leave}`,
            messages: [{ id: '1', role: 'user', content: 'hi' }],
          }),
          signal: client.signal,
        }),
      );
      assert.equal(res.headers.get('content-type'), 'text/event-stream');
      const reader = res.body!.getReader();
      assert.equal(
        await nextChunk(reader),
        `data: ${JSON.stringify({
          type: EventType.RUN_STARTED,
          timestamp: now,
          threadId: `t-${leave}`,
          runId: `r-${leave}`,
          protocolVersion: PROTOCOL_VERSION,
        })}\n\n`,
      );
      // Drain the start-up events until the run is quiet, then expect the keep-alive.
      while (!session) await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(15_000);
      let chunk = await nextChunk(reader);
      while (chunk?.startsWith('data: ')) chunk = await nextChunk(reader);
      assert.equal(chunk, ': heartbeat\n\n');
      assert.equal(session.emitter.listenerCount('data'), 1);
      if (leave === 'abort') {
        client.abort();
        // Events already queued stay readable; then the stream ends.
        let rest = await nextChunk(reader);
        while (rest?.startsWith('data: ')) rest = await nextChunk(reader);
        assert.equal(rest, null);
      } else {
        await reader.cancel();
      }
      assert.equal(session.emitter.listenerCount('data'), 0, `${leave} unsubscribes`);
    }
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Streams: AG-UI run 503 and 429 before the stream match MCP body and Cache-Control', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-phase9-refusal-'));
  process.env.DATA_DIR = tmpDir;
  process.env.AF_RSCH_DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  await closeDbConnections();
  resetMigrationsState();
  await runMigrations();
  const previous = {
    url: process.env.AF_KEYS_URL,
    token: process.env.AF_KEYS_INTROSPECT_TOKEN,
  };
  process.env.AF_KEYS_URL = 'https://keys.example.invalid';
  process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret';
  try {
    // 503: af-keys is down. 429: core throttles repeated use of a refused key.
    let down = true;
    t.mock.method(globalThis, 'fetch', async () =>
      down
        ? new Response('upstream down', { status: 503 })
        : Response.json({ active: true, kill_switch: true }),
    );
    const { POST: mcpPost } = await import('../src/app/api/mcp/route');
    const { POST: aguiPost } = await import('../src/app/api/ag-ui/route');
    for (const status of [503, 429]) {
      down = status === 503;
      const request = (path: string) =>
        new Request(`http://localhost:3000/api/${path}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer af_live_refusal_${path}_${status}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
      // Each route gets its own key; repeat until the throttle answers.
      const call = async (post: (req: Request) => Promise<Response>, path: string) => {
        let res = await post(request(path));
        for (let i = 0; i < 65 && res.status !== status; i += 1) {
          res = await post(request(path));
        }
        return res;
      };
      const mcp = await call(mcpPost, 'mcp');
      const agui = await call(aguiPost, 'ag-ui');
      assert.equal(mcp.status, status);
      assert.equal(agui.status, status);
      assert.equal(agui.headers.get('cache-control'), mcp.headers.get('cache-control'));
      assert.ok(agui.headers.get('retry-after'));
      assert.deepEqual(await agui.json(), await mcp.json());
    }
  } finally {
    for (const [name, value] of [
      ['AF_KEYS_URL', previous.url],
      ['AF_KEYS_INTROSPECT_TOKEN', previous.token],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

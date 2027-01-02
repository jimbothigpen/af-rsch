import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import z from 'zod';
import { EventType, type BaseEvent, type TextMessageContentEvent, type ReasoningMessageContentEvent, type RunFinishedEvent, type CustomEvent } from '@ag-ui/core';
import type { EventEmitter } from 'node:events';
import type { A2UISurfaceUpdateMessage, A2UIBeginRenderingMessage, A2UIDataModelUpdateMessage } from '../src/lib/a2ui';
import { EventEncoder } from '@ag-ui/encoder';

afterEach(() => {
  vi.restoreAllMocks();
});

test('SSE adoption: AG-UI routes preserve frames, heartbeat while quiet, and detach on cancellation', async () => {
const { createApiKey } = await import('../src/lib/auth/apiKeys');
const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
const { default: SessionManager } = await import('../src/lib/session');
const { registerPendingAgUiInterrupt } = await import('../src/lib/agui');
const { registerActiveJob, unregisterActiveJob } = await import('../src/lib/agents/deep/jobControl');
const { POST: presetPost } = await import('../src/app/api/ag-ui/[mode]/route');
setupTempEnv();
const { runMigrations } = await import('../src/lib/db/migrate');
await runMigrations();
const { token, apiKey } = await createApiKey({ name: 'sse-agui', scopes: ['rsch:research:run'] }, SYSTEM_ADMIN_ACTOR);
for (const mode of ['balanced', 'deep'] as const) {
const session = SessionManager.createSession();
const jobId = `sse-quiet-${mode}`;
registerPendingAgUiInterrupt({ interruptId: `plan_approval:${jobId}`, jobId, sessionId: session.id, threadId: 'sse-thread', messageId: 'sse-msg', effort: 'deep', sources: ['web'], createdAt: Date.now() });
registerActiveJob({ jobId, userId: `key:${apiKey.id}`, approvePlan: () => true, cancelJob: () => {}, cancelSubagent: () => false, retrySubagent: () => ({ ok: false }), steer: () => {} });
const abort = new AbortController();
try {
const req = new Request(`http://localhost/api/ag-ui/${mode}`, { method: 'POST', signal: abort.signal, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ threadId: 'sse-thread', runId: 'sse-run', messages: [{ id: 'u', role: 'user', content: 'resume' }], resume: [{ interruptId: `plan_approval:${jobId}`, status: 'resolved', payload: { approved: true } }] }) });
const res = await presetPost(req, { params: Promise.resolve({ mode }) });
assert.equal(res.status, 200);
const reader = res.body!.getReader();
const first = new TextDecoder().decode((await reader.read()).value);
const event = JSON.parse(first.slice(6));
assert.equal(event.type, 'RUN_STARTED');
assert.equal(first, `data: ${JSON.stringify(event)}\n\n`);
let heartbeat = '';
while (heartbeat !== ': heartbeat\n\n') {
heartbeat = new TextDecoder().decode((await reader.read()).value);
if (heartbeat.startsWith(':')) assert.equal(heartbeat, ': heartbeat\n\n');
}
assert.ok((session as unknown as { emitter: EventEmitter }).emitter.listenerCount('data') > 0);
if (mode === 'deep') {
abort.abort();
assert.equal((await reader.read()).done, true);
} else {
await reader.cancel();
}
assert.equal((session as unknown as { emitter: EventEmitter }).emitter.listenerCount('data'), 0);
} finally {
abort.abort();
unregisterActiveJob(jobId);
}
}
});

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
  const roundTripped = z.toJSONSchema(zodObj) as unknown as { required: string[]; properties: { theme: { enum: string[] }; limit: { type: string }; tags: { type: string } } };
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
    .map((e) => (e as TextMessageContentEvent | ReasoningMessageContentEvent).delta)
    .join('');
  assert.equal(textDeltas, 'pgvector delivers sub-10ms p95 [1].');

  const reasoningDeltas = events
    .filter((e) => e.type === EventType.REASONING_MESSAGE_CONTENT)
    .map((e) => (e as TextMessageContentEvent | ReasoningMessageContentEvent).delta)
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
  const { GET: agUiGet, POST: agUiPostRoute } = await import(
    '../src/app/api/ag-ui/[mode]/route'
  );
  const agUiPost = (req: Request) =>
    agUiPostRoute(req, { params: Promise.resolve({ mode: 'deep' }) });

  // 1. Tier 2B: Frontend tool pass invokes declared client tool
  const fakeLlm = {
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
    llm: fakeLlm as unknown as Parameters<typeof runAgUiFrontendToolPass>[0]['llm'],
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
  assert.ok(pass.toolCalls[0]);
  assert.equal(pass.toolCalls[0].name, 'set_chart_filter');
  assert.deepEqual(pass.toolCalls[0].arguments, { metric: 'latency' });

  // 2. Auth scope checks & capability discovery
  const capRes = await agUiGet(new Request('http://localhost:3000/api/ag-ui/deep'), {
    params: Promise.resolve({ mode: 'deep' }),
  });
  assert.equal(capRes.status, 200);
  const capJson: { humanInTheLoop?: { interrupts: boolean }; tools?: { clientProvided: boolean }; multiAgent?: { supported: boolean; subagents: unknown[] } } = await capRes.json();
  assert.equal(capJson.humanInTheLoop?.interrupts, true);
  assert.equal(capJson.tools?.clientProvided, true);
  assert.equal(capJson.multiAgent?.supported, true);
  assert.ok(Array.isArray(capJson.multiAgent?.subagents));

  const { token: scrapeOnly } = await createApiKey(
    { name: 'agui-scrape-only', scopes: ['rsch:search:read'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const { token: aguiToken, apiKey: aguiKey } = await createApiKey(
    { name: 'agui-allowed', scopes: ['rsch:research:run'] },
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
  const finishedEv = interruptEvents[interruptEvents.length - 1] as RunFinishedEvent & { outcome: { type: string; interrupts: { id: string }[] } }
  assert.equal(finishedEv.type, EventType.RUN_FINISHED);
  assert.equal(finishedEv.outcome.type, 'interrupt');
  assert.equal(finishedEv.outcome.interrupts[0]!.id, interruptedId);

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
  const compIds = (planSurf.messages[0] as A2UISurfaceUpdateMessage).surfaceUpdate.components.map(
    (c) => c.id,
  );
  assert.ok(compIds.includes('btn_approve'));
  assert.ok(compIds.includes('btn_cancel'));
  assert.equal((planSurf.messages[2] as A2UIBeginRenderingMessage).beginRendering.root, 'root');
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
  assert.equal((boardSurf.messages[2] as A2UIBeginRenderingMessage).beginRendering.surfaceId, boardSurf.surfaceId);

  const tableSurf = richUIBlockToA2UISurface('tbl_1', {
    kind: 'comparison_table',
    title: 'Protocols',
    columns: [{ key: 'name', label: 'Protocol' }],
    rows: [{ name: 'AG-UI' }, { name: 'A2UI' }],
  });
  assert.ok(
    (tableSurf.messages[1] as A2UIDataModelUpdateMessage).dataModelUpdate.contents.some(
      (c) => c.key === 'tableJson',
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

  // 4. A2A 1.0 Agent Card + snapshotToA2ATask with includeA2UI
  const card = buildAgentCard('https://example.com');
  assert.equal('extensions' in card.capabilities, false);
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
    } as unknown as Parameters<typeof snapshotToA2ATask>[0],
    { includeA2UI: true },
  );
  const a2uiArtifact = taskWithA2UI.artifacts?.find(
    (a) => a.artifactId === 'job_a2ui_1-a2ui-surfaces',
  );
  assert.ok(a2uiArtifact);
  assert.ok(a2uiArtifact?.parts[0]);
  assert.equal(a2uiArtifact.parts[0].mediaType, A2UI_MIME_TYPE);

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
    (e) => e.type === EventType.CUSTOM && (e as CustomEvent).name === 'a2ui.messages',
  ) as CustomEvent & { value: { mimeType: string; messages: unknown[] } };
  assert.ok(a2uiCustom);
  assert.equal(a2uiCustom.value.mimeType, A2UI_MIME_TYPE);
  assert.equal(a2uiCustom.value.messages.length, 3);
});

test('SSE adoption: OpenAI preserves bytes and DONE, heartbeats while quiet, and detaches on cancel or abort', { timeout: 25_000 }, async () => {
  setupTempEnv();
  process.env.REDIS_BACKEND = 'memory';
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { default: APISearchAgent } = await import('../src/lib/agents/search/api');
  const { createChatCompletionsHandler } = await import('@agent-fabric/core/protocol');
  const { authenticateProtocolRequest } = await import('../src/lib/protocol/auth');
  const { completeChat, streamChat } = await import('../src/lib/protocol/chat');
  const POST = createChatCompletionsHandler({
    authenticate: authenticateProtocolRequest,
    defaultModel: 'af-rsch-balanced',
    complete: completeChat,
    stream: streamChat,
  });
  const { token } = await createApiKey({ name: 'sse-openai', scopes: ['rsch:research:run', 'rsch:data:read'] }, SYSTEM_ADMIN_ACTOR);
  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation((async () => [{ id: 'mock', chatModels: [{ key: 'm' }], embeddingModels: [{ key: 'e' }] }]) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation((async () => ({})) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation((async () => ({})) as never);
  let session: import('../src/lib/session').default | undefined;
  vi.spyOn(APISearchAgent.prototype, 'searchAsync').mockImplementation(async (value: import('../src/lib/session').default) => {
    session = value;
    value.emit('data', { type: 'response', data: 'First\n"雪"' });
  });
  const request = (signal?: AbortSignal) => new Request('http://localhost/api/v1/chat/completions', {
    method: 'POST', signal,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'af-rsch-balanced', messages: [{ role: 'user', content: 'q' }], stream: true }),
  });
  for (const mode of ['cancel', 'abort', 'end'] as const) {
    const abort = new AbortController();
    const response = await POST(request(abort.signal));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = response.body!.getReader();
    try {
      const first = (await reader.read()).value!;
      const payload = JSON.parse(new TextDecoder().decode(first).slice(6));
      assert.match(payload.id, /^chatcmpl-[a-f0-9]{24}$/);
      assert.equal(typeof payload.created, 'number');
      const expected = {
        id: payload.id, object: 'chat.completion.chunk', created: payload.created, model: 'af-rsch-balanced',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'First\n"雪"' }, finish_reason: null }],
      };
      assert.deepEqual(first, new TextEncoder().encode(`data: ${JSON.stringify(expected)}\n\n`));
      assert.equal((session as unknown as { emitter: EventEmitter }).emitter.listenerCount('data'), 1);
      if (mode === 'cancel') {
        assert.deepEqual((await reader.read()).value, new TextEncoder().encode(': heartbeat\n\n'));
        const pending = reader.read();
        await reader.cancel();
        assert.equal((await pending).done, true);
      } else if (mode === 'abort') {
        const pending = reader.read();
        abort.abort();
        assert.equal((await pending).done, true);
      } else {
        session!.emit('end', {});
        const stop = { ...expected, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
        assert.deepEqual((await reader.read()).value, new TextEncoder().encode(`data: ${JSON.stringify(stop)}\n\n`));
        assert.deepEqual((await reader.read()).value, new TextEncoder().encode('data: [DONE]\n\n'));
        assert.equal((await reader.read()).done, true);
      }
      for (const event of ['data', 'end', 'error']) assert.equal((session as unknown as { emitter: EventEmitter }).emitter.listenerCount(event), 0);
    } finally {
      abort.abort();
      await reader.cancel();
    }
  }
  const calls = (APISearchAgent.prototype.searchAsync as import('vitest').MockedFunction<typeof APISearchAgent.prototype.searchAsync>).mock.calls.length;
  const aborted = new AbortController();
  aborted.abort();
  const response = await POST(request(aborted.signal));
  assert.equal(response.status, 500);
  const error = await response.json();
  assert.equal(error.error, 'internal_error');
  assert.equal(error.message, 'Internal error');
  assert.equal(typeof error.requestId, 'string');
  assert.ok(error.requestId);
  assert.equal((APISearchAgent.prototype.searchAsync as import('vitest').MockedFunction<typeof APISearchAgent.prototype.searchAsync>).mock.calls.length, calls);
});

test('SSE adoption: chat retains NDJSON bytes and detaches quiet streams on cancel or abort', { timeout: 10_000 }, async () => {
  setupTempEnv();
  process.env.REDIS_BACKEND = 'memory';
  const authMode = process.env.AUTH_MODE;
  const hostname = process.env.HOSTNAME;
  process.env.HOSTNAME = '127.0.0.1';
  process.env.AUTH_MODE = 'open-dev';
  onTestFinished(() => {
    if (hostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = hostname;
    if (authMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = authMode;
  });
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { default: SearchAgent } = await import('../src/lib/agents/search');
  const { POST } = await import('../src/app/api/chat-messages/route');
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation((async () => ({})) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation((async () => ({})) as never);
  let session: import('../src/lib/session').default | undefined;
  const block = { id: 'ndjson-block', type: 'text', data: 'First\n"雪"' };
  vi.spyOn(SearchAgent.prototype, 'searchAsync').mockImplementation(async (value: import('../src/lib/session').default) => {
    session = value;
    value.emit('data', { type: 'block', block });
  });
  for (const mode of ['cancel', 'abort', 'end'] as const) {
    const abort = new AbortController();
    const response = await POST(new Request('http://localhost/api/chat-messages', {
      method: 'POST', signal: abort.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { messageId: `ndjson-${mode}`, chatId: `ndjson-${mode}`, content: 'q' }, optimizationMode: 'balanced', chatModel: { providerId: 'mock', key: 'm' }, embeddingModel: { providerId: 'mock', key: 'e' } }),
    }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/x-ndjson');
    const reader = response.body!.getReader();
    try {
      assert.deepEqual((await reader.read()).value, new TextEncoder().encode(JSON.stringify({ type: 'block', block }) + '\n'));
      assert.equal((session as unknown as { emitter: EventEmitter }).emitter.listenerCount('data'), 1);
      const pending = reader.read();
      if (mode === 'end') {
        session!.emit('end', {});
        assert.deepEqual((await pending).value, new TextEncoder().encode('{"type":"messageEnd"}\n'));
        assert.equal((await reader.read()).done, true);
      } else {
        if (mode === 'abort') abort.abort();
        else await reader.cancel();
        assert.equal((await pending).done, true);
      }
      for (const event of ['data', 'end', 'error']) assert.equal((session as unknown as { emitter: EventEmitter }).emitter.listenerCount(event), 0);
    } finally {
      abort.abort();
      await reader.cancel();
    }
  }
});

test('AG-UI run failure sends a generic RUN_ERROR without database error text', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { dbRepo } = await import('../src/lib/db');
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { POST: postMode } = await import('../src/app/api/ag-ui/[mode]/route');
  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation((async () => [{ id: 'mock', chatModels: [{ key: 'm' }], embeddingModels: [{ key: 'e' }] }]) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation((async () => ({})) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation((async () => ({})) as never);
  const detail = 'relation "chats" does not exist at db-internal.example:5432';
  const write = vi.spyOn(dbRepo, 'ensureChatExists').mockRejectedValue(new Error(detail));
  const { token } = await createApiKey({ name: 'agui-db-error', scopes: ['rsch:research:run'] }, SYSTEM_ADMIN_ACTOR);

  const res = await postMode(
    new Request('http://localhost:3000/api/ag-ui/deep', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: 't-db-error', runId: 'r-db-error', messages: [{ id: 'u', role: 'user', content: 'hi' }] }),
    }),
    { params: Promise.resolve({ mode: 'deep' }) },
  );
  const body = await res.text();

  assert.equal(write.mock.calls.length, 1);
  const error = body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as { type: string; code?: string; message?: string })
    .find((event) => event.type === EventType.RUN_ERROR);
  assert.equal(error?.code, 'internal_error');
  for (const fragment of [detail, 'relation', 'chats', 'db-internal.example']) {
    assert.ok(!body.includes(fragment), `response leaks ${fragment}`);
  }
});

test('AG-UI database error before the stream returns a sanitized HTTP 500', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { dbRepo } = await import('../src/lib/db');
  const { POST: postMode } = await import('../src/app/api/ag-ui/[mode]/route');
  const detail = 'relation "chats" does not exist at db-internal.example:5432';
  const read = vi.spyOn(dbRepo, 'findChatById').mockRejectedValue(new Error(detail));
  const { token } = await createApiKey({ name: 'agui-prestream-error', scopes: ['rsch:research:run'] }, SYSTEM_ADMIN_ACTOR);

  const res = await postMode(
    new Request('http://localhost:3000/api/ag-ui/deep', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: 't-prestream', runId: 'r-prestream', messages: [{ id: 'u', role: 'user', content: 'hi' }] }),
    }),
    { params: Promise.resolve({ mode: 'deep' }) },
  );
  const body = await res.text();

  assert.equal(read.mock.calls.length, 1);
  assert.equal(res.status, 500);
  const json = JSON.parse(body);
  assert.equal(typeof json.requestId, 'string');
  assert.ok(json.requestId);
  assert.deepEqual(json, { error: 'internal_error', message: 'Internal error', requestId: json.requestId });
  for (const fragment of [detail, 'relation', 'chats', 'db-internal.example']) {
    assert.ok(!body.includes(fragment), `response leaks ${fragment}`);
  }
});

test('AG-UI body read failure returns a sanitized HTTP 500', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { POST: postMode } = await import('../src/app/api/ag-ui/[mode]/route');
  const detail = 'SQLITE_CANTOPEN: unable to open /srv/private/rsch.db';
  const { token } = await createApiKey({ name: 'agui-prestream-500', scopes: ['rsch:research:run'] }, SYSTEM_ADMIN_ACTOR);
  const bodyStream = new ReadableStream<Uint8Array>({
    pull() {
      throw new Error(detail);
    },
  });

  const res = await postMode(
    new Request('http://localhost:3000/api/ag-ui/deep', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: bodyStream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' }),
    { params: Promise.resolve({ mode: 'deep' }) },
  );
  const body = await res.text();

  assert.equal(res.status, 500);
  for (const fragment of [detail, 'SQLITE_CANTOPEN', '/srv/private']) {
    assert.ok(!body.includes(fragment), `response leaks ${fragment}`);
  }
  const json = JSON.parse(body);
  assert.equal(typeof json.requestId, 'string');
  assert.ok(json.requestId);
  assert.deepEqual(json, { error: 'internal_error', message: 'Internal error', requestId: json.requestId });
});

test('AG-UI thrown status before the stream preserves 429/503 with a sanitized body', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { dbRepo } = await import('../src/lib/db');
  const { POST: postMode } = await import('../src/app/api/ag-ui/[mode]/route');
  const { token } = await createApiKey({ name: 'agui-prestream-status', scopes: ['rsch:research:run'] }, SYSTEM_ADMIN_ACTOR);
  const detail = 'upstream db-internal.example refused';
  const read = vi.spyOn(dbRepo, 'findChatById');

  for (const status of [429, 503]) {
    read.mockRejectedValueOnce(Object.assign(new Error(detail), { status }));
    const res = await postMode(new Request('http://localhost:3000/api/ag-ui/deep', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: 't-status', runId: 'r-status', messages: [{ id: 'u', role: 'user', content: 'hi' }] }),
    }), { params: Promise.resolve({ mode: 'deep' }) });
    const body = await res.text();
    assert.equal(res.status, status);
    assert.ok(!body.includes(detail));
    assert.ok(!body.includes('db-internal.example'));
    const json = JSON.parse(body);
    assert.equal(json.error, 'internal_error');
    assert.equal(json.message, 'Internal error');
  }
  assert.equal(read.mock.calls.length, 2);
});

test('AG-UI auth 503 stays 503', async () => {
  setupTempEnv();
  const apiKeys = await import('../src/lib/auth/apiKeys');
  const { apiError } = await import('@agent-fabric/core/ops');
  const { POST: postMode } = await import('../src/app/api/ag-ui/[mode]/route');
  const auth = vi.spyOn(apiKeys, 'requireApiKeyOrSession').mockResolvedValue({
    ok: false,
    response: apiError(503, 'auth_unavailable', 'Authentication unavailable', { retryAfter: 7 }),
  });

  const res = await postMode(
    new Request('http://localhost:3000/api/ag-ui/deep', { method: 'POST' }),
    { params: Promise.resolve({ mode: 'deep' }) },
  );

  assert.equal(auth.mock.calls.length, 1);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('Retry-After'), '7');
  assert.match(await res.text(), /auth_unavailable/);
});

test('AG-UI failed sub-agent events do not carry its internal error text', async () => {
  const { AgUiSessionBridge } = await import('../src/lib/agui');
  const events: BaseEvent[] = [];
  const bridge = new AgUiSessionBridge({
    threadId: 'thr-sa',
    runId: 'run-sa',
    effort: 'deep',
    sources: ['web'],
    sessionId: 'sess-sa',
    messageId: 'msg-sa',
    enableInterrupts: false,
    enableA2UI: true,
    emit: (event) => events.push(event),
  });
  const detail = 'connect ECONNREFUSED db-internal.example:5432';
  bridge.start(true);
  bridge.onSessionEvent('data', {
    type: 'block',
    block: {
      id: 'ui_board_sa',
      type: 'ui',
      data: {
        kind: 'subagent_board',
        jobId: 'job-sa',
        maxConcurrency: 1,
        subagents: [
          { id: 'sub_1', specialist: 'web_researcher', goal: 'g', status: 'failed', stepsUsed: 1, maxSteps: 2, pagesRead: 0, error: detail },
        ],
      },
    },
  });
  bridge.onSessionEvent('end', {});

  const failed = events.find((e) => e.type === EventType.SUBAGENT_ERROR) as BaseEvent & { message?: string; code?: string };
  assert.equal(failed?.message, 'Subagent failed');
  assert.equal(failed?.code, 'failed');
  assert.ok(events.some((e) => e.type === EventType.ACTIVITY_SNAPSHOT));
  assert.ok(!JSON.stringify(events).includes('db-internal.example'));
});

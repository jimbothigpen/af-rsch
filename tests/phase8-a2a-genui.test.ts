import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractRichUIBlocksFromMarkdown,
  extractRichUIBlocksWithPlaceholders,
  publishJobEvent,
  subscribeJobEvents,
  validateRichUIBlock,
  getResearchJobSnapshot,
} from '../src/lib/agents/deep';
import { runWebLookup } from '../src/lib/search/webLookup';
import {
  buildAgentCard,
  mapJobStatusToA2AState,
  parseA2AMessageParams,
  snapshotToA2ATask,
} from '../src/lib/a2a';
import { runMigrations, resetMigrationsState } from '../src/lib/db/migrate';
import { closeDbConnections, getSqliteDb } from '../src/lib/db/client';
import { localUsers } from '../src/lib/db/schema.sqlite';
import dbRepo from '../src/lib/db/repository';
import { createApiKey } from '../src/lib/auth/apiKeys';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';
import { getSessionManager } from '../src/lib/auth/session';
import ModelRegistry from '../src/lib/models/registry';
import SearchAgent from '../src/lib/agents/search';
import APISearchAgent from '../src/lib/agents/search/api';

async function setupIsolatedSqlite() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-phase8-'));
  process.env.DATA_DIR = tmpDir;
  process.env.AF_RSCH_DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  await closeDbConnections();
  resetMigrationsState();
  await runMigrations();
  return tmpDir;
}

test('Phase 8: Rich Generative UI schema validation and markdown af-ui extraction', () => {
  const md = [
    'Here is a comparison of inference engines.',
    '```af-ui',
    JSON.stringify({
      kind: 'comparison_table',
      title: 'Serving Engines',
      columns: [
        { key: 'engine', label: 'Engine' },
        { key: 'tps', label: 'Tok/s', align: 'right' },
      ],
      rows: [
        { engine: 'vLLM', tps: 140 },
        { engine: 'SGLang', tps: 158 },
      ],
    }),
    '```',
    '',
    'And a chart + diagram + artifact:',
    '```af-ui',
    JSON.stringify({
      kind: 'chart',
      title: 'Throughput',
      chartType: 'horizontal_bar',
      unit: 'tok/s',
      series: [
        {
          name: 'RTX 5090',
          points: [
            { label: 'vLLM', value: 140 },
            { label: 'SGLang', value: 158 },
          ],
        },
      ],
    }),
    '```',
    '```af-ui',
    JSON.stringify({
      kind: 'diagram',
      title: 'Request Flow',
      diagramType: 'flowchart',
      code: 'flowchart LR\n  A["User"] --> B["Orchestrator"]',
    }),
    '```',
    '```af-ui',
    JSON.stringify({
      kind: 'artifact',
      title: 'Executive Brief',
      artifactType: 'brief',
      filename: 'brief.md',
      content: '# Summary\nSGLang leads on prefix caching.',
    }),
    '```',
    '```af-ui',
    '{"kind":"chart","title":"Broken"}',
    '```',
  ].join('\n');

  const { cleanedText, uiBlocks } = extractRichUIBlocksFromMarkdown(md);
  assert.equal(uiBlocks.length, 4);
  assert.deepEqual(
    uiBlocks.map((b) => b.kind),
    ['comparison_table', 'chart', 'diagram', 'artifact'],
  );
  assert.ok(cleanedText.includes('Here is a comparison'));
  // Invalid block is safely left untouched rather than crashing
  assert.ok(cleanedText.includes('"Broken"'));

  const bad = validateRichUIBlock({ kind: 'chart', title: 'Empty', series: [] });
  assert.equal(bad.ok, false);
});

test('Phase 8: Job event bus delivers monotonic deduplicated events', () => {
  const received: any[] = [];
  const unsub = subscribeJobEvents('job_evt_1', (e) => received.push(e));
  publishJobEvent('job_evt_1', 'status', { status: 'planning' });
  publishJobEvent('job_evt_1', 'subagent', { count: 2 });
  publishJobEvent('job_evt_1', 'completed', { status: 'completed' });
  unsub();
  publishJobEvent('job_evt_1', 'status', { status: 'ignored' });

  assert.equal(received.length, 3);
  assert.equal(received[0].type, 'status');
  assert.equal(received[1].type, 'subagent');
  assert.equal(received[2].type, 'completed');
  assert.ok(received[0].seq < received[1].seq && received[1].seq < received[2].seq);
});

test('Phase 8: A2A Agent Card, state mapping, message parsing, and /api/a2a + /api/jobs/[id]/stream', async () => {
  const tmpDir = await setupIsolatedSqlite();
  try {
    // 1. Agent card endpoints
    const { GET: getAgentCard } = await import(
      '../src/app/.well-known/agent.json/route'
    );
    const { GET: getAgentCardAlias } = await import(
      '../src/app/.well-known/agent-card.json/route'
    );
    const cardRes = await getAgentCard(
      new Request('https://research.example.test/.well-known/agent.json', {
        headers: {
          host: 'research.example.test',
          'x-forwarded-proto': 'https',
        },
      }),
    );
    assert.equal(cardRes.status, 200);
    const card = await cardRes.json();
    assert.equal(card.url, 'https://research.example.test/api/a2a');
    assert.equal(card.capabilities.streaming, true);
    assert.ok(card.skills.some((s: any) => s.id === 'deep_research'));

    const aliasRes = await getAgentCardAlias(
      new Request('https://research.example.test/.well-known/agent-card.json'),
    );
    assert.equal(aliasRes.status, 200);

    // 2. Helpers
    assert.equal(mapJobStatusToA2AState('awaiting_approval'), 'input-required');
    assert.equal(mapJobStatusToA2AState('cancelled'), 'canceled');
    assert.equal(mapJobStatusToA2AState('running'), 'working');

    const parsedParams = parseA2AMessageParams({
      message: {
        role: 'user',
        parts: [
          { kind: 'text', text: 'Compare Raft vs Paxos' },
          {
            kind: 'data',
            data: { effort: 'quality', maxDurationSeconds: 0, sources: ['web', 'academic'] },
          },
        ],
      },
      configuration: { blocking: true },
    });
    assert.equal(parsedParams.query, 'Compare Raft vs Paxos');
    assert.equal(parsedParams.effort, 'quality');
    assert.equal(parsedParams.disableTimeouts, true);
    assert.equal(parsedParams.blocking, true);
    assert.deepEqual(parsedParams.sources, ['web', 'academic']);

    // 3. Seed a completed research job and verify tasks/get, tasks/cancel, and /api/jobs/[id]/stream
    const jobId = 'job_a2a_seed';
    const now = new Date().toISOString();
    await dbRepo.createResearchJob({
      id: jobId,
      chatId: 'chat_a2a',
      messageId: 'msg_a2a',
      userId: 'u_a2a_owner',
      status: 'completed',
      effort: 'deep',
      query: 'Raft vs Paxos',
      configJson: {},
      planJson: { title: 'Consensus Plan', steps: [] },
      sourceRegistryJson: [
        { citationId: 1, title: 'Raft Paper', url: 'https://raft.github.io' },
      ],
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });
    await dbRepo.putResearchJobArtifact({
      id: 'art_rep_1',
      jobId,
      key: 'final_report',
      kind: 'draft',
      contentText: '# Raft vs Paxos\nRaft prioritizes understandability [1].',
      s3Key: null,
      createdBy: 'writer',
      createdAt: now,
    });
    await dbRepo.putResearchJobArtifact({
      id: 'art_ui_1',
      jobId,
      key: 'ui_blocks',
      kind: 'table',
      contentText: JSON.stringify([
        {
          kind: 'artifact',
          title: 'Summary',
          artifactType: 'brief',
          content: 'Raft brief',
        },
      ]),
      s3Key: null,
      createdBy: 'writer',
      createdAt: now,
    });

    const snap = await getResearchJobSnapshot(jobId);
    assert.ok(snap);
    const task = snapshotToA2ATask(snap!);
    assert.equal(task.status.state, 'completed');
    assert.equal(task.artifacts?.length, 3);

    // 4. Test POST /api/a2a scope check + tasks/get
    const { token: scrapeOnly } = await createApiKey(
      { name: 'scrape-only', scopes: ['scrape'] },
      SYSTEM_ADMIN_ACTOR,
    );
    const { token: a2aToken } = await createApiKey(
      { name: 'a2a-ok', scopes: ['a2a'] },
      { ...SYSTEM_ADMIN_ACTOR, userId: 'u_a2a_owner' },
    );
    const { POST: a2aPost } = await import('../src/app/api/a2a/route');

    const forbidden = await a2aPost(
      new Request('http://localhost:3000/api/a2a', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${scrapeOnly}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tasks/get',
          params: { id: jobId },
        }),
      }),
    );
    assert.equal(forbidden.status, 403);

    const getRes = await a2aPost(
      new Request('http://localhost:3000/api/a2a', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${a2aToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tasks/get',
          params: { id: jobId },
        }),
      }),
    );
    assert.equal(getRes.status, 200);
    const rpcJson = await getRes.json();
    assert.equal(rpcJson.result.id, jobId);
    assert.equal(rpcJson.result.status.state, 'completed');
    assert.equal(rpcJson.result.artifacts.length, 3);

    // 5. Verify GET /api/jobs/[id]/stream replays snapshot + done for completed job
    const { token: searchToken } = await createApiKey(
      { name: 'search-ok', scopes: ['search'] },
      { ...SYSTEM_ADMIN_ACTOR, userId: 'u_a2a_owner' },
    );
    const { GET: jobStreamGet } = await import(
      '../src/app/api/jobs/[id]/stream/route'
    );
    const streamRes = await jobStreamGet(
      new Request(`http://localhost:3000/api/jobs/${jobId}/stream`, {
        headers: { Authorization: `Bearer ${searchToken}` },
      }) as any,
      { params: Promise.resolve({ id: jobId }) },
    );
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    assert.ok(sseText.includes('event: snapshot'));
    assert.ok(sseText.includes('event: done'));
    assert.ok(sseText.includes(jobId));

    // 6. Verify MCP server exposes all 4 new af_rsch_deep_* tools + rsch_web_search
    const { MCP_TOOL_SCOPES } = await import('../src/lib/mcp/server');
    assert.ok(MCP_TOOL_SCOPES.rsch_research_start);
    assert.ok(MCP_TOOL_SCOPES.rsch_research_status);
    assert.ok(MCP_TOOL_SCOPES.rsch_research_result);
    assert.ok(MCP_TOOL_SCOPES.rsch_research_cancel);
    assert.ok(MCP_TOOL_SCOPES.rsch_web_search);
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 8: Inline UI placeholder extraction and direct Google-like web lookup (dedup + brief summary)', async () => {
  const md = [
    'Intro paragraph.',
    '```af-ui',
    JSON.stringify({
      kind: 'diagram',
      title: 'Flow',
      code: 'flowchart LR\n  A["In"] --> B["Out"]',
    }),
    '```',
    'Outro paragraph.',
  ].join('\n');

  let seq = 0;
  const { cleanedText, blocks } = extractRichUIBlocksWithPlaceholders(
    md,
    () => `ui_test_${++seq}`,
  );
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].id, 'ui_test_1');
  assert.ok(cleanedText.includes('<uiblock id="ui_test_1"></uiblock>'));
  assert.ok(cleanedText.indexOf('Intro') < cleanedText.indexOf('<uiblock'));
  assert.ok(cleanedText.indexOf('<uiblock') < cleanedText.indexOf('Outro'));

  // Test runWebLookup deduplication + brief summary + summarize=false
  const mockSearch = async () => ({
    results: [
      {
        title: 'PostgreSQL pgvector Docs',
        url: 'https://github.com/pgvector/pgvector?utm_source=test',
        content: 'Open-source vector similarity search for Postgres.',
        engines: ['google', 'tavily'],
      },
      {
        title: 'Duplicate pgvector',
        url: 'https://github.com/pgvector/pgvector/',
        content: 'Duplicate entry should be filtered.',
        engines: ['bing'],
      },
      {
        title: 'Qdrant Hybrid Search',
        url: 'https://qdrant.tech/articles/hybrid-search/',
        content: 'Dense + sparse BM25 retrieval in Qdrant.',
        engines: ['serper'],
      },
    ],
    suggestions: ['pgvector hnsw vs ivfflat'],
    piiRedacted: false,
  });

  const withSummary = await runWebLookup({
    query: 'pgvector vs qdrant',
    limit: 10,
    rerank: true,
    summarize: true,
    searchFn: mockSearch,
    rerankFn: async (_q, items, _getText, topN) => ({
      items: items.slice().reverse().slice(0, topN),
      reranked: true,
    }),
    summarizerFn: async () => ({
      overview: 'Results compare Qdrant hybrid dense/sparse search and pgvector for Postgres.',
      summaries: [
        'Qdrant guide on combining dense embeddings with sparse BM25 vectors.',
        'Official pgvector extension repository for Postgres vector search.',
      ],
    }),
  });

  assert.equal(withSummary.results.length, 2);
  assert.equal(withSummary.reranked, true);
  assert.equal(withSummary.summarized, true);
  assert.ok(withSummary.overview?.includes('pgvector'));
  // Reversed by mock reranker -> Qdrant is now rank 1, pgvector rank 2
  assert.equal(withSummary.results[0].rank, 1);
  assert.equal(withSummary.results[0].domain, 'qdrant.tech');
  assert.equal(withSummary.results[1].rank, 2);
  assert.equal(withSummary.results[1].domain, 'github.com');
  assert.ok(withSummary.results[1].summary?.includes('Official pgvector'));
  assert.deepEqual(withSummary.suggestions, ['pgvector hnsw vs ivfflat']);

  const rawOnly = await runWebLookup({
    query: 'pgvector vs qdrant',
    rerank: false,
    summarize: false,
    searchFn: mockSearch,
  });
  assert.equal(rawOnly.reranked, false);
  assert.equal(rawOnly.summarized, false);
  assert.equal(rawOnly.overview, null);
  assert.equal(rawOnly.results.length, 2);
});

test('Phase 8: computeRoleCallTimeoutMs gives generous writerQuality defaults and honors disableTimeouts', async () => {
  const { computeRoleCallTimeoutMs, DISABLED_CALL_TIMEOUT_MS } = await import(
    '../src/lib/models/roles'
  );

  assert.equal(computeRoleCallTimeoutMs('writerQuality'), 240_000);
  assert.equal(computeRoleCallTimeoutMs('writerBalanced'), 180_000);
  assert.equal(computeRoleCallTimeoutMs('deepPlanner'), 90_000);
  assert.equal(
    computeRoleCallTimeoutMs('writerQuality', 60_000, { disableTimeouts: true }),
    DISABLED_CALL_TIMEOUT_MS,
  );
  assert.equal(
    computeRoleCallTimeoutMs('deepSubagent', 45_000, { disableTimeouts: true }),
    DISABLED_CALL_TIMEOUT_MS,
  );
  assert.equal(
    computeRoleCallTimeoutMs('writerQuality', undefined, { timeoutMs: 300_000 }),
    300_000,
  );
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

const jobListeners = (jobId: string): number =>
  (globalThis as any).__afRschJobEmitter?.listenerCount(`job:${jobId}`) ?? 0;

test('Streams: a2a and job stream keep their event bytes, send keep-alives and end when the client leaves', async (t) => {
  const tmpDir = await setupIsolatedSqlite();
  try {
    const jobId = 'job_stream_quiet';
    const now = new Date().toISOString();
    await dbRepo.createResearchJob({
      id: jobId,
      chatId: 'chat_quiet',
      messageId: 'msg_quiet',
      userId: 'u_stream_owner',
      status: 'running',
      effort: 'deep',
      query: 'Quiet job',
      configJson: {},
      sourceRegistryJson: [],
      createdAt: now,
      updatedAt: now,
    });
    const { token } = await createApiKey(
      { name: 'stream-ok', scopes: ['search', 'a2a'] },
      { ...SYSTEM_ADMIN_ACTOR, userId: 'u_stream_owner' },
    );
    const { GET: jobStreamGet } = await import('../src/app/api/jobs/[id]/stream/route');
    const { POST: a2aPost } = await import('../src/app/api/a2a/route');
    const snapshot = (await getResearchJobSnapshot(jobId))!;

    const routes = [
      {
        first: `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`,
        open: (signal: AbortSignal) =>
          jobStreamGet(
            new Request(`http://localhost:3000/api/jobs/${jobId}/stream`, {
              headers: { Authorization: `Bearer ${token}` },
              signal,
            }) as any,
            { params: Promise.resolve({ id: jobId }) },
          ),
      },
      {
        first: `data: ${JSON.stringify({ jsonrpc: '2.0', id: 7, result: snapshotToA2ATask(snapshot, { includeA2UI: false }) })}\n\n`,
        open: (signal: AbortSignal) =>
          a2aPost(
            new Request('http://localhost:3000/api/a2a', {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tasks/resubscribe', params: { id: jobId } }),
              signal,
            }),
          ),
      },
    ];

    t.mock.timers.enable({ apis: ['setInterval'] });
    for (const route of routes) {
      for (const leave of ['abort', 'cancel'] as const) {
        const client = new AbortController();
        const res = await route.open(client.signal);
        assert.match(res.headers.get('content-type')!, /^text\/event-stream/);
        const reader = res.body!.getReader();
        assert.equal(await nextChunk(reader), route.first);
        t.mock.timers.tick(15_000);
        assert.equal(await nextChunk(reader), ': heartbeat\n\n');
        assert.equal(jobListeners(jobId), 1);
        if (leave === 'abort') {
          client.abort();
          assert.equal(await nextChunk(reader), null);
        } else {
          await reader.cancel();
        }
        assert.equal(jobListeners(jobId), 0, `${leave} unsubscribes`);
      }
    }
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/** Replaces model loading so a route reaches its stream without a provider. */
function stubModels(t: import('node:test').TestContext) {
  t.mock.method(ModelRegistry.prototype, 'getActiveProviders', async () => [
    { id: 'p', chatModels: [{ key: 'm' }], embeddingModels: [{ key: 'e' }] },
  ] as any);
  t.mock.method(ModelRegistry.prototype, 'loadChatModel', async () => ({}) as any);
  t.mock.method(ModelRegistry.prototype, 'loadEmbeddingModel', async () => ({}) as any);
}

test('Streams: chat completions keeps its chunk bytes, sends keep-alives and ends when the client leaves', async (t) => {
  const tmpDir = await setupIsolatedSqlite();
  try {
    stubModels(t);
    let session: any;
    t.mock.method(APISearchAgent.prototype, 'searchAsync', async (s: any) => {
      session = s;
    });
    const { token } = await createApiKey(
      { name: 'completions-ok', scopes: ['openai'] },
      SYSTEM_ADMIN_ACTOR,
    );
    const { POST } = await import('../src/app/api/v1/chat/completions/route');
    t.mock.timers.enable({ apis: ['setInterval'] });
    const client = new AbortController();
    const res = await POST(
      new Request('http://localhost:3000/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        signal: client.signal,
      }) as any,
    );
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    session.emit('data', { type: 'response', data: 'Hello' });
    const chunk = (await nextChunk(reader))!;
    const { id, created } = JSON.parse(chunk.slice('data: '.length));
    assert.equal(
      chunk,
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: 'af-rsch-balanced',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' }, finish_reason: null }],
      })}\n\n`,
    );
    t.mock.timers.tick(15_000);
    assert.equal(await nextChunk(reader), ': heartbeat\n\n');
    client.abort();
    assert.equal(await nextChunk(reader), null);
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Streams: /api/chat sends JSON lines labelled as NDJSON, with keep-alive, and ends when the client leaves', async (t) => {
  const tmpDir = await setupIsolatedSqlite();
  try {
    stubModels(t);
    let session: any;
    t.mock.method(SearchAgent.prototype, 'searchAsync', async (s: any) => {
      session = s;
    });
    process.env.AUTH_MODE = 'local';
    process.env.AUTH_SESSION_SECRET = 'test-session-secret-for-the-ndjson-stream-test';
    const at = new Date();
    await getSqliteDb().insert(localUsers).values({
      id: 'lines-user',
      username: 'lines-user',
      passwordHash: 'scrypt$16384$8$1$00$00',
      role: 'user',
      isActive: true,
      sessionVersion: 1,
      tenantId: 'default',
      createdAt: at,
      updatedAt: at,
    });
    const { setCookie } = await getSessionManager().create({
      sub: 'lines-user',
      tenantId: 'default',
      authMethod: 'local',
      roles: ['user'],
    });
    const { POST } = await import('../src/app/api/chat/route');
    t.mock.timers.enable({ apis: ['setInterval'] });
    const client = new AbortController();
    const res = await POST(
      new Request('http://localhost:3000/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          cookie: setCookie.split(';')[0]!,
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({
          message: { messageId: 'm-lines', chatId: 'chat-lines', content: 'hi' },
          optimizationMode: 'fast',
          chatModel: { providerId: 'p', key: 'm' },
          embeddingModel: { providerId: 'p', key: 'e' },
        }),
        signal: client.signal,
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
    const reader = res.body!.getReader();
    session.emit('data', { type: 'researchComplete' });
    assert.equal(await nextChunk(reader), '{"type":"researchComplete"}\n');
    t.mock.timers.tick(15_000);
    assert.match((await nextChunk(reader))!, /^\{"type":"keepalive","ts":\d+\}\n$/);
    client.abort();
    assert.equal(await nextChunk(reader), null);
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

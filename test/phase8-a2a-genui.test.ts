import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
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
  mapJobStatusToA2AState,
  parseA2AMessageParams,
  snapshotToA2ATask,
} from '../src/lib/a2a';
import { runMigrations, resetMigrationsState } from '../src/lib/db/migrate';
import { closeDbConnections } from '../src/lib/db/client';
import dbRepo from '../src/lib/db/repository';
import { createApiKey } from '../src/lib/auth/apiKeys';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';

afterEach(() => {
  vi.restoreAllMocks();
});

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
  const received: Parameters<Parameters<typeof subscribeJobEvents>[1]>[0][] = [];
  const unsub = subscribeJobEvents('job_evt_1', (e) => received.push(e));
  publishJobEvent('job_evt_1', 'status', { status: 'planning' });
  publishJobEvent('job_evt_1', 'subagent', { count: 2 });
  publishJobEvent('job_evt_1', 'completed', { status: 'completed' });
  unsub();
  publishJobEvent('job_evt_1', 'status', { status: 'ignored' });

  assert.equal(received.length, 3);
  assert.equal(received[0]!.type, 'status');
  assert.equal(received[1]!.type, 'subagent');
  assert.equal(received[2]!.type, 'completed');
  assert.ok(received[0]!.seq < received[1]!.seq && received[1]!.seq < received[2]!.seq);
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
    assert.ok(card.skills.some((s: { id: string }) => s.id === 'deep_research'));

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
      chatId: null,
      messageId: null,
      userId: null,
      createdBy: 'u_a2a_owner',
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
      { name: 'scrape-only', scopes: ['rsch:search:read'] },
      SYSTEM_ADMIN_ACTOR,
    );
    const { token: a2aToken } = await createApiKey(
      { name: 'a2a-ok', scopes: ['rsch:research:run'] },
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
      { name: 'search-ok', scopes: ['rsch:search:read'] },
      { ...SYSTEM_ADMIN_ACTOR, userId: 'u_a2a_owner' },
    );
    const { GET: jobStreamGet } = await import(
      '../src/app/api/jobs/[id]/stream/route'
    );
    const streamRes = await jobStreamGet(
      new Request(`http://localhost:3000/api/jobs/${jobId}/stream`, {
        headers: { Authorization: `Bearer ${searchToken}` },
      }) as import('next/server').NextRequest,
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
  assert.ok(blocks[0]);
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
  assert.ok(withSummary.results[0]);
  assert.equal(withSummary.results[0].rank, 1);
  assert.equal(withSummary.results[0].domain, 'qdrant.tech');
  assert.ok(withSummary.results[1]);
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

describe('Phase 8: SSE routes preserve frames and clean up quiet subscriptions', () => {
  let tmpDir: string;
  let POST: typeof import('../src/app/api/a2a/route').POST;
  let GET: typeof import('../src/app/api/jobs/[id]/stream/route').GET;
  let token: string;

  beforeAll(async () => {
    tmpDir = await setupIsolatedSqlite();
    ({ POST } = await import('../src/app/api/a2a/route'));
    ({ GET } = await import('../src/app/api/jobs/[id]/stream/route'));
    ({ token } = await createApiKey(
      { name: 'sse-routes', scopes: ['rsch:research:run', 'rsch:search:read'] },
      { ...SYSTEM_ADMIN_ACTOR, userId: 'u_sse_owner' },
    ));
  });

  afterAll(async () => {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const decoder = new TextDecoder();
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('quiet stream did not close')), 500);
        }),
      ]);
    } finally {
      clearTimeout(timer!);
    }
  };
  for (const route of ['a2a', 'jobs'] as const) {
    for (const scenario of ['terminal', 'heartbeat', 'abort', 'cancel', 'pre-abort'] as const) {
      test(`${route}: ${scenario}`, async () => {
        const jobId = `job_sse_${route}_${scenario}`;
        const now = new Date().toISOString();
        await dbRepo.createResearchJob({
          id: jobId,
          chatId: `chat_${jobId}`,
          messageId: `msg_${jobId}`,
          userId: 'u_sse_owner',
          status: scenario === 'terminal' ? 'completed' : 'running',
          effort: 'deep',
          query: 'Isolated SSE test',
          configJson: {},
          sourceRegistryJson: [],
          createdAt: now,
          updatedAt: now,
        });
        const snapshot = await getResearchJobSnapshot(jobId);
        const abort = new AbortController();
        const intervals: ReturnType<typeof setInterval>[] = [];
        const ticks: (() => void)[] = [];
        const originalSetInterval = globalThis.setInterval;
        vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, ms: number) => {
          assert.equal(ms, 15_000);
          ticks.push(callback);
          const timer = originalSetInterval(callback, ms);
          intervals.push(timer);
          return timer;
        }) as never);
        if (scenario === 'pre-abort') abort.abort();
        let response: Response | undefined;
        try {
          response = route === 'a2a'
            ? await POST(new Request('http://localhost:3000/api/a2a', {
                method: 'POST',
                signal: abort.signal,
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tasks/resubscribe', params: { id: jobId } }),
              }))
            : await GET(new Request(`http://localhost:3000/api/jobs/${jobId}/stream`, {
                signal: abort.signal,
                headers: { Authorization: `Bearer ${token}` },
              }) as import('next/server').NextRequest, { params: Promise.resolve({ id: jobId }) });
          assert.equal(response.status, 200);
          assert.match(response.headers.get('content-type')!, /^text\/event-stream/);
          assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');
          const initial = route === 'a2a'
            ? `data: ${JSON.stringify({ jsonrpc: '2.0', id: 42, result: snapshotToA2ATask(snapshot!) })}\n\n`
            : `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
          if (scenario === 'terminal') {
            assert.equal(await bounded(response.text()), initial + (route === 'jobs'
              ? `event: done\ndata: ${JSON.stringify({ jobId, status: 'completed' })}\n\n`
              : ''));
            return;
          }
          const emitter = (globalThis as typeof globalThis & { __afRschJobEmitter: import('node:events').EventEmitter }).__afRschJobEmitter;
          if (scenario === 'pre-abort') {
            assert.equal(await bounded(response.text()), '');
            assert.equal(emitter.listenerCount(`job:${jobId}`), 0);
            return;
          }
          assert.equal(emitter.listenerCount(`job:${jobId}`), 1);
          const reader = response.body!.getReader();
          assert.equal(decoder.decode((await bounded(reader.read())).value), initial);
          if (scenario === 'heartbeat') {
            assert.equal(ticks.length, 1);
            const heartbeat = reader.read();
            assert.ok(ticks[0]);
            ticks[0]();
            assert.equal(decoder.decode((await bounded(heartbeat)).value), ': heartbeat\n\n');
            const env = publishJobEvent(jobId, 'status', { status: 'running', text: 'one\ntwo' });
            const expected = route === 'jobs'
              ? `event: status\ndata: ${JSON.stringify(env)}\n\n`
              : `data: ${JSON.stringify({ jsonrpc: '2.0', id: 42, result: {
                  kind: 'status-update', taskId: jobId, contextId: jobId, final: false,
                  status: { state: 'working', timestamp: env.timestamp, message: {
                    kind: 'message', role: 'agent', parts: [{ kind: 'data', data: { event: 'status', ...env.data }, mimeType: 'application/json' }],
                  } },
                } })}\n\n`;
            assert.equal(decoder.decode((await bounded(reader.read())).value), expected);
          }
          const pending = reader.read();
          if (scenario === 'cancel') {
            reader.releaseLock();
            await assert.rejects(pending, TypeError);
            await bounded(response.body!.cancel());
          } else {
            abort.abort();
            assert.equal((await bounded(pending)).done, true);
          }
          assert.equal(emitter.listenerCount(`job:${jobId}`), 0);
          publishJobEvent(jobId, 'status', { status: 'ignored' });
        } finally {
          abort.abort();
          for (const timer of intervals) clearInterval(timer);
          (globalThis as typeof globalThis & { __afRschJobEmitter: import('node:events').EventEmitter }).__afRschJobEmitter?.removeAllListeners(`job:${jobId}`);
          vi.restoreAllMocks();
        }
      });
    }
  }

  test('a2a: DB error in getResearchJobSnapshot on terminal event closes stream without unhandled rejection', async () => {
    const jobId = 'job_sse_a2a_db_error';
    const now = new Date().toISOString();
    await dbRepo.createResearchJob({
      id: jobId,
      chatId: `chat_${jobId}`,
      messageId: `msg_${jobId}`,
      userId: 'u_sse_owner',
      status: 'running',
      effort: 'deep',
      query: 'Isolated SSE DB error test',
      configJson: {},
      sourceRegistryJson: [],
      createdAt: now,
      updatedAt: now,
    });
    const snapshot = await getResearchJobSnapshot(jobId);
    const abort = new AbortController();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      const response = await POST(
        new Request('http://localhost:3000/api/a2a', {
          method: 'POST',
          signal: abort.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 99,
            method: 'tasks/resubscribe',
            params: { id: jobId },
          }),
        }),
      );
      assert.equal(response.status, 200);
      const emitter = (globalThis as typeof globalThis & { __afRschJobEmitter: import('node:events').EventEmitter }).__afRschJobEmitter;
      assert.equal(emitter.listenerCount(`job:${jobId}`), 1);
      const reader = response.body!.getReader();
      const initial = `data: ${JSON.stringify({ jsonrpc: '2.0', id: 99, result: snapshotToA2ATask(snapshot!) })}\n\n`;
      assert.equal(decoder.decode((await bounded(reader.read())).value), initial);

      vi.spyOn(dbRepo, 'getResearchJob').mockImplementation(async () => {
        throw new Error('DB connection lost');
      });

      const env = publishJobEvent(jobId, 'completed', {});
      const terminalChunk = decoder.decode((await bounded(reader.read())).value);
      const expectedFallback = `data: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        result: {
          kind: 'status-update',
          taskId: jobId,
          contextId: jobId,
          final: true,
          status: {
            state: 'completed',
            timestamp: env.timestamp,
          },
        },
      })}\n\n`;
      assert.equal(terminalChunk, expectedFallback);
      assert.equal((await bounded(reader.read())).done, true);
      assert.equal(emitter.listenerCount(`job:${jobId}`), 0);
      assert.equal(rejections.length, 0);
    } finally {
      process.off('unhandledRejection', onRejection);
      abort.abort();
      (globalThis as typeof globalThis & { __afRschJobEmitter: import('node:events').EventEmitter }).__afRschJobEmitter?.removeAllListeners(`job:${jobId}`);
      vi.restoreAllMocks();
    }
  });
});

test('Phase 8: AG-UI GET and POST auth refusals match MCP with no-store', async () => {
  const tmpDir = await setupIsolatedSqlite();
  const previous = {
    AF_KEYS_URL: process.env.AF_KEYS_URL,
    AF_KEYS_INTROSPECT_TOKEN: process.env.AF_KEYS_INTROSPECT_TOKEN,
    MCP_ENABLED: process.env.MCP_ENABLED,
  };
  process.env.AF_KEYS_URL = 'https://phase8-af-keys.invalid';
  process.env.AF_KEYS_INTROSPECT_TOKEN = 'phase8-auth-parity';
  process.env.MCP_ENABLED = 'true';
  const { GET, POST } = await import('../src/app/api/ag-ui/route');
  const { POST: mcpPost } = await import('../src/app/api/mcp/route');
  let calls = 0;
  let upstreamStatus = 503;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: unknown) => {
    assert.equal(String(input), 'https://phase8-af-keys.invalid/api/keys/introspect');
    calls += 1;
    return upstreamStatus === 503
      ? new Response('private upstream detail', { status: 503, headers: { 'retry-after': '9' } })
      : Response.json({ active: true, kill_switch: true });
  });
  const request = (method: 'GET' | 'POST', token: string) => new Request('http://localhost:3000/api/ag-ui', {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: '{}' } : {}),
  });
  const mcpRequest = (token: string) => new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  const check = async (response: Response, status: number, error: string) => {
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('retry-after')!, /^[1-9]\d*$/);
    const body = await response.json();
    assert.equal(body.error, error);
    assert.equal(typeof body.message, 'string');
    assert.ok(body.message.length > 0);
    assert.ok(!body.message.includes('private upstream detail'));
    return body;
  };
  try {
    const unavailableToken = 'af_live_phase8_unavailable';
    const expected = await check(await mcpPost(mcpRequest(unavailableToken)), 503, 'auth_unavailable');
    for (const method of ['GET', 'POST'] as const) {
      const response = await (method === 'GET' ? GET : POST)(request(method, unavailableToken));
      assert.equal(response.headers.get('retry-after'), '9');
      assert.deepEqual(await check(response, 503, 'auth_unavailable'), expected);
    }
    upstreamStatus = 200;
    const throttleToken = 'af_live_phase8_throttle';
    let throttled: Response | undefined;
    for (let i = 0; i < 65; i += 1) {
      const response = await GET(request('GET', throttleToken));
      if (response.status === 429) {
        throttled = response;
        break;
      }
      assert.equal(response.status, 403);
    }
    assert.ok(throttled, 'expected shared introspection client RPM limit');
    const callsBefore = calls;
    const throttledBody = await check(throttled, 429, 'rate_limited');
    assert.deepEqual(await check(await POST(request('POST', throttleToken)), 429, 'rate_limited'), throttledBody);
    assert.deepEqual(await check(await mcpPost(mcpRequest(throttleToken)), 429, 'rate_limited'), throttledBody);
    assert.equal(calls, callsBefore);
  } finally {
    vi.restoreAllMocks();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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

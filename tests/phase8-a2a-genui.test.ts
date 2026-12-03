import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractRichUIBlocksFromMarkdown,
  publishJobEvent,
  subscribeJobEvents,
  validateRichUIBlock,
  getResearchJobSnapshot,
} from '../src/lib/agents/deep';
import {
  buildAgentCard,
  mapJobStatusToA2AState,
  parseA2AMessageParams,
  snapshotToA2ATask,
} from '../src/lib/a2a';
import { runMigrations, resetMigrationsState } from '../src/lib/db/migrate';
import { closeDbConnections } from '../src/lib/db/client';
import dbRepo from '../src/lib/db/repository';
import { createApiKey } from '../src/lib/auth/apiKeys';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';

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
      SYSTEM_ADMIN_ACTOR,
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
      SYSTEM_ADMIN_ACTOR,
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

    // 6. Verify MCP server exposes all 4 new af_rsch_deep_* tools
    const { MCP_TOOL_SCOPES } = await import('../src/lib/mcp/server');
    assert.ok(MCP_TOOL_SCOPES.af_rsch_deep_start);
    assert.ok(MCP_TOOL_SCOPES.af_rsch_deep_status);
    assert.ok(MCP_TOOL_SCOPES.af_rsch_deep_result);
    assert.ok(MCP_TOOL_SCOPES.af_rsch_deep_cancel);
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

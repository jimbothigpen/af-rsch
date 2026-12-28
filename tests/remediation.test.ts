import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logAuditEvent } from '../src/lib/audit/logger';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-remediation-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

test('embeddings: batch size 16 and 90s default timeout fallback', async () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src/lib/rag/embeddings.ts'),
    'utf8',
  );

  assert.match(src, /const EMBED_BATCH_SIZE = 16;/);
  const fallbacks = src.match(/t\.timeoutMs \|\| (\d+)/g) || [];
  assert.equal(fallbacks.length, 2, 'expected 2 timeout fallback occurrences');
  for (const f of fallbacks) {
    assert.ok(
      f.endsWith('|| 90000'),
      `expected 90000 fallback timeout, got ${f}`,
    );
  }
});

test('mcp server: all 13 tools declare expected annotations, scopes, and strict schemas', async () => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');

  const expected: Record<
    string,
    { readOnly: boolean; destructive?: boolean; scopes: string[] }
  > = {
    rsch_research_search: { readOnly: true, scopes: ['search'] },
    rsch_web_search: { readOnly: true, scopes: ['search'] },
    rsch_research_status: { readOnly: true, scopes: ['search'] },
    rsch_research_result: { readOnly: true, scopes: ['search'] },
    rsch_rag_search: { readOnly: true, scopes: ['rag:read'] },
    rsch_rag_list_collections: { readOnly: true, scopes: ['rag:read'] },
    rsch_rag_get_document: { readOnly: true, scopes: ['rag:read'] },
        rsch_rag_delete_document: {
      readOnly: false,
      destructive: true,
      scopes: ['rag:write'],
    },
    rsch_rag_create_collection: {
      readOnly: false,
      scopes: ['rag:write'],
    },
    rsch_rag_store: { readOnly: false, scopes: ['rag:write'] },
    rsch_rag_ingest_url: {
      readOnly: false,
      scopes: ['rag:write', 'scrape'],
    },
    rsch_research_start: { readOnly: false, scopes: ['search'] },
    rsch_research_cancel: { readOnly: false, scopes: ['search'] },
    rsch_web_fetch: { readOnly: false, scopes: ['scrape'] },
  };

  const tools = createAfRschMcpTools({ actor: SYSTEM_ADMIN_ACTOR });
  assert.equal(tools.length, 14);
  assert.equal(tools.length, Object.keys(expected).length);

  for (const tool of tools) {
    const want = expected[tool.name];
    assert.ok(want, `unexpected tool ${tool.name}`);
    assert.equal(
      tool.annotations.readOnlyHint,
      want.readOnly,
      `${tool.name} readOnlyHint`,
    );
    assert.equal(
      tool.annotations.destructiveHint ?? false,
      Boolean(want.destructive),
      `${tool.name} destructiveHint`,
    );
    assert.deepEqual(tool.scopes, want.scopes, `${tool.name} scopes`);
  }
});

test('audit logger: structured JSON via console.info without secrets', async () => {
  const lines: string[] = [];
  const original = console.info;
  console.info = (...args: unknown[]) => {
    lines.push(String(args[0]));
  };
  try {
    logAuditEvent({
      actor: { id: 'user-1', username: 'alice', role: 'admin' },
      authMethod: 'oidc_session',
      resource: '/api/admin/roles',
      action: 'update',
      summary: 'Updated model role configuration',
      outcome: 'success',
    });
    logAuditEvent({
      actor: null,
      authMethod: 'api_key',
      resource: '/api/rag/documents',
      action: 'create',
      summary: 'Stored note "demo"',
      outcome: 'failure',
    });
    logAuditEvent({
      actor: 'service-account',
      authMethod: 'local',
      resource: '/api/keys',
      action: 'create',
      summary: 'Created API key "ci"',
      outcome: 'success',
    });
  } finally {
    console.info = original;
  }

  assert.equal(lines.length, 3);
  const parsed = lines.map((l) => JSON.parse(l));
  for (const record of parsed) {
    assert.equal(record.type, 'audit');
    assert.ok(typeof record.timestamp === 'string');
    assert.ok(!Number.isNaN(Date.parse(record.timestamp)));
    assert.ok(['success', 'failure', 'denied'].includes(record.outcome));
    assert.ok(typeof record.actor === 'string');
    assert.ok(typeof record.authMethod === 'string');
    assert.ok(typeof record.resource === 'string');
    assert.ok(typeof record.action === 'string');
    assert.ok(typeof record.summary === 'string');
  }
  for (const l of lines) {
    assert.ok(!/af_rsch_live_/.test(l));
  }
  assert.equal(parsed[0].actor, 'user-1');
  assert.equal(parsed[1].actor, 'anonymous');
  assert.equal(parsed[2].actor, 'service-account');
  assert.equal(parsed[0].outcome, 'success');
  assert.equal(parsed[1].outcome, 'failure');
});

test('admin roles test route passes >= 4 docs to reranker', async () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src/app/api/admin/roles/test/route.ts'),
    'utf8',
  );
  const start = src.indexOf("role === 'reranker'");
  assert.ok(start > 0);
  const end = src.indexOf("role === 'pii_guard'");
  const body = src.slice(start, end);
  assert.match(body, /rerankDocuments\(/);
  const call = body.slice(body.indexOf('rerankDocuments('));
  assert.match(call, /'relevant doc'/);
  assert.match(call, /'other doc'/);
  assert.match(call, /'third candidate'/);
  assert.match(call, /'fourth candidate'/);
});

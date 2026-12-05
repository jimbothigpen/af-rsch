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

test('mcp server: all 14 tools declare expected annotations', async () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src/lib/mcp/server.ts'),
    'utf8',
  );

  const tools: Record<string, { readOnly: boolean; destructive?: boolean }> = {
    af_rsch_search: { readOnly: true },
    af_rsch_web_search: { readOnly: true },
    af_rsch_deep_status: { readOnly: true },
    af_rsch_deep_result: { readOnly: true },
    af_rsch_rag_search: { readOnly: true },
    af_rsch_rag_list_collections: { readOnly: true },
    af_rsch_rag_get_document: { readOnly: true },
    af_rsch_list_models: { readOnly: true },
    af_rsch_rag_delete_document: { readOnly: false, destructive: true },
    af_rsch_rag_store: { readOnly: false },
    af_rsch_rag_ingest_url: { readOnly: false },
    af_rsch_deep_start: { readOnly: false },
    af_rsch_deep_cancel: { readOnly: false },
    af_rsch_scrape: { readOnly: false },
  };

  assert.equal(Object.keys(tools).length, 14);

  for (const [tool, expected] of Object.entries(tools)) {
    const toolStart = src.indexOf(`'${tool}',\n    {`);
    assert.ok(toolStart > 0, `tool ${tool} registerTool block not found`);
    const nextTool = src.slice(toolStart + 1).indexOf('server.registerTool(');
    const body =
      nextTool === -1
        ? src.slice(toolStart)
        : src.slice(toolStart, toolStart + 1 + nextTool);

    if (expected.readOnly && expected.destructive === undefined) {
      assert.match(
        body,
        /annotations:\s*\{\s*readOnlyHint:\s*true\s*\}/,
        `${tool} should declare readOnlyHint: true`,
      );
    } else if (expected.destructive) {
      assert.match(
        body,
        /annotations:\s*\{\s*readOnlyHint:\s*false,\s*destructiveHint:\s*true\s*\}/,
        `${tool} should declare readOnlyHint: false, destructiveHint: true`,
      );
    } else {
      assert.match(
        body,
        /annotations:\s*\{\s*readOnlyHint:\s*false\s*\}/,
        `${tool} should declare readOnlyHint: false`,
      );
    }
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
  const end = src.indexOf("role === 'piiGuard'");
  const body = src.slice(start, end);
  assert.match(body, /rerankDocuments\(/);
  const call = body.slice(body.indexOf('rerankDocuments('));
  assert.match(call, /'relevant doc'/);
  assert.match(call, /'other doc'/);
  assert.match(call, /'third candidate'/);
  assert.match(call, /'fourth candidate'/);
});

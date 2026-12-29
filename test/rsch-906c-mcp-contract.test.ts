import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lintTools } from '@agent-fabric/core/contract';

afterEach(() => {
  vi.restoreAllMocks();
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-906c-test-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

function mcpRequest(body: unknown, token: string): Request {
  return new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

test('rsch-906c: all MCP tools declare destructiveHint and idempotentHint and pass annotation lint', async () => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const tools = createAfRschMcpTools({
    actor: {
      userId: 'u-lint',
      groups: [],
      role: 'user',
      oidcEnabled: true,
    },
  });

  assert.equal(tools.length, 14);
  for (const tool of tools) {
    assert.equal(
      typeof tool.annotations.readOnlyHint,
      'boolean',
      `${tool.name} readOnlyHint must be boolean`,
    );
    assert.equal(
      typeof tool.annotations.destructiveHint,
      'boolean',
      `${tool.name} destructiveHint must be boolean`,
    );
    assert.equal(
      typeof tool.annotations.idempotentHint,
      'boolean',
      `${tool.name} idempotentHint must be boolean`,
    );
  }

  const del = tools.find((t) => t.name === 'rsch_rag_delete_document');
  assert.ok(del, 'rsch_rag_delete_document must exist');
  assert.equal(del.annotations.readOnlyHint, false);
  assert.equal(del.annotations.destructiveHint, true);
  assert.equal(del.annotations.idempotentHint, true);

  const annotationFindings = lintTools(tools, 'rsch').filter(
    (f) => f.rule === 'annotations',
  );
  // These three write (fetch and store, start or cancel a job) but are open to
  // rsch:search:read keys, so readOnlyHint stays false. Any other finding fails.
  assert.deepEqual(
    annotationFindings.map((f) => `${f.tool}: ${f.message}`),
    ['rsch_web_fetch', 'rsch_research_start', 'rsch_research_cancel'].map(
      (name) => `${name}: readOnlyHint is false but the tool needs only a read scope`,
    ),
  );
});

test('rsch-906c: POST /api/mcp returns contract { error, message } on refusals', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();

  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { POST } = await import('../src/app/api/mcp/route');

  const { token } = await createApiKey(
    { name: 'rag-read-only', scopes: ['rsch:rag:read'], rateLimitRpm: 1000 },
    SYSTEM_ADMIN_ACTOR,
  );

  // Scope refusal -> { error: 'forbidden', message }
  const forbiddenRes = await POST(
    mcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'rsch_rag_store',
          arguments: { title: 'Blocked', markdown: 'Should fail' },
        },
      },
      token,
    ),
  );
  assert.equal(forbiddenRes.status, 200);
  const forbiddenJson = await forbiddenRes.json();
  assert.equal(forbiddenJson.result?.isError, true);
  const forbiddenErr = JSON.parse(
    String(forbiddenJson.result?.content?.[0]?.text ?? '{}'),
  );
  assert.equal(forbiddenErr.error, 'forbidden');
  assert.equal(typeof forbiddenErr.message, 'string');
  assert.match(forbiddenErr.message, /rsch:rag:write/);

  // Tool PublicError refusal -> { error: 'not_found', message }
  const notFoundRes = await POST(
    mcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'rsch_rag_get_document',
          arguments: { id: 'nonexistent-doc-id' },
        },
      },
      token,
    ),
  );
  assert.equal(notFoundRes.status, 200);
  const notFoundJson = await notFoundRes.json();
  assert.equal(notFoundJson.result?.isError, true);
  const notFoundErr = JSON.parse(
    String(notFoundJson.result?.content?.[0]?.text ?? '{}'),
  );
  assert.equal(notFoundErr.error, 'not_found');
  assert.equal(notFoundErr.message, 'not found');
});

test('rsch-906c: POST /api/mcp uses createScopeMatcher({ service: "rsch" }) so plain "admin" is refused', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();

  const { connectDb, getSqliteDb } = await import('../src/lib/db/client');
  const { apiKeys } = await import('../src/lib/db/schema.sqlite');
  const { createApiKey, generateApiKeyToken, hashApiKey } = await import(
    '../src/lib/auth/apiKeys'
  );
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { POST } = await import('../src/app/api/mcp/route');

  await connectDb();
  const db = getSqliteDb();

  const insertRawKey = async (name: string, scopes: string[]) => {
    const token = generateApiKeyToken();
    const now = new Date();
    await db.insert(apiKeys).values({
      id: crypto.randomUUID(),
      userId: null,
      name,
      keyPrefix: token.slice(0, 12),
      keyHash: hashApiKey(token),
      scopes,
      rateLimitRpm: 1000,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    return token;
  };

  const plainAdminToken = await insertRawKey('plain-admin', ['admin']);
  const { token: rschAdminToken } = await createApiKey(
    { name: 'rsch-admin', scopes: ['rsch:admin'], rateLimitRpm: 1000 },
    SYSTEM_ADMIN_ACTOR,
  );

  // Plain 'admin' must NOT satisfy 'rsch:rag:read' under service: 'rsch'
  const deniedRes = await POST(
    mcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'rsch_rag_list_collections',
          arguments: {},
        },
      },
      plainAdminToken,
    ),
  );
  assert.equal(deniedRes.status, 200);
  const deniedJson = await deniedRes.json();
  assert.equal(deniedJson.result?.isError, true);
  const deniedErr = JSON.parse(
    String(deniedJson.result?.content?.[0]?.text ?? '{}'),
  );
  assert.equal(deniedErr.error, 'forbidden');

  // 'rsch:admin' MUST satisfy 'rsch:rag:read'
  const allowedRes = await POST(
    mcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'rsch_rag_list_collections',
          arguments: {},
        },
      },
      rschAdminToken,
    ),
  );
  assert.equal(allowedRes.status, 200);
  const allowedJson = await allowedRes.json();
  assert.notEqual(allowedJson.result?.isError, true);
});

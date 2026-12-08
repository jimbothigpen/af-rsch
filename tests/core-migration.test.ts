import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CsrfError,
  DEFAULT_TENANT_ID,
  assertCsrf,
  createActor,
  normalizeTenantId,
} from '@agent-fabric/core/auth';
import { closeDbConnections, getSqliteDb, getSqliteInstance } from '../src/lib/db/client';
import { runMigrations } from '../src/lib/db/migrate';
import { apiKeys } from '../src/lib/db/schema.sqlite';
import { listAuditLogs, writeAuditLog } from '../src/lib/audit/logger';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-core-migration-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

let migrations: Promise<void> | null = null;
async function ensureDb(): Promise<void> {
  if (!migrations) migrations = runMigrations();
  await migrations;
}

function mcpRpc(token: string, method: string, params: unknown): Request {
  return new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

after(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('af_live_* keys introspect centrally, merge additive local grants, and inherit the central tenant', async () => {
  await ensureDb();
  const { authenticateApiKey, hashApiKey } = await import('../src/lib/auth/apiKeys');

  const token = 'af_live_additive';
  await getSqliteDb()
    .insert(apiKeys)
    .values({
      id: 'localkey-additive',
      userId: null,
      name: 'local-grants',
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes: ['rag:read'],
      rateLimitRpm: 60,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date().toISOString(),
      tenantId: 'default',
    });

  process.env.AF_KEYS_URL = 'https://af-keys.example';
  process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret';

  const calls: { url: string; authorization?: string; body?: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      authorization: headers.authorization,
      body: init?.body ? JSON.parse(init.body) : undefined,
    });
    return new Response(
      JSON.stringify({
        active: true,
        grants: ['search'],
        subject: 'central-subject',
        tenant_id: 'acme',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const req = new Request('http://localhost:3000/api/mcp', {
      headers: { authorization: `Bearer ${token}` },
    });
    const res = await authenticateApiKey(req, ['search', 'rag:read']);
    assert.ok(res.ok, 'central key should authenticate');
    if (res.ok) {
      assert.equal(res.actor.tenantId, 'acme');
      assert.ok(res.apiKey.scopes.includes('search'), 'central grant preserved');
      assert.ok(res.apiKey.scopes.includes('rag:read'), 'local grant added');
    }

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://af-keys.example/api/keys/introspect');
    assert.equal(calls[0].authorization, 'Bearer introspect-secret');
    assert.deepEqual(calls[0].body, { token });
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
});

test('central killSwitch=true wins over additive local grants', async () => {
  await ensureDb();
  const { authenticateApiKey, hashApiKey } = await import('../src/lib/auth/apiKeys');

  const token = 'af_live_killswitch';
  await getSqliteDb()
    .insert(apiKeys)
    .values({
      id: 'localkey-killswitch',
      userId: null,
      name: 'local-grants-still-active',
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes: ['search', 'rag:write'],
      rateLimitRpm: 60,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date().toISOString(),
      tenantId: 'default',
    });

  process.env.AF_KEYS_URL = 'https://af-keys.example';
  process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret';

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ active: false, kill_switch: true }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;

  try {
    const req = new Request('http://localhost:3000/api/mcp', {
      headers: { authorization: `Bearer ${token}` },
    });
    const res = await authenticateApiKey(req, ['search']);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 403);
      assert.match(res.error, /kill-switch/);
    }
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
});

test('Actor tenantId defaults to "default" and propagates through createActor/normalizeTenantId/audit_logs', async () => {
  await ensureDb();
  const { SYSTEM_ADMIN_ACTOR, actorFromAuth } = await import('../src/lib/rag/service');
  const { createApiKey } = await import('../src/lib/auth/apiKeys');

  assert.equal(DEFAULT_TENANT_ID, 'default');
  assert.equal(normalizeTenantId(undefined), 'default');
  assert.equal(normalizeTenantId(null), 'default');
  assert.equal(normalizeTenantId(''), 'default');
  assert.equal(normalizeTenantId('  acme  '), 'acme');
  assert.equal(SYSTEM_ADMIN_ACTOR.tenantId, 'default');

  const actor = createActor({
    subject: 'user-1',
    authMethod: 'oidc_session',
    roles: ['admin'],
  });
  assert.equal(actor.tenantId, 'default');

  const nullTenant = actorFromAuth({
    user: { id: 'user-1', groups: [], role: 'user', tenantId: null },
    oidcEnabled: true,
  });
  assert.equal(nullTenant.tenantId, 'default');

  const acmeTenant = actorFromAuth({
    user: { id: 'user-1', groups: [], role: 'user', tenantId: 'acme' },
    oidcEnabled: true,
  });
  assert.equal(acmeTenant.tenantId, 'acme');

  const { apiKey } = await createApiKey(
    { name: 'tenant-key', scopes: ['search'] },
    { ...SYSTEM_ADMIN_ACTOR, tenantId: 'acme' },
  );
  assert.equal(apiKey.tenantId, 'acme');
});

test('assertCsrf rejects mismatched Origin for cookie mutations and Bearer API keys bypass', async () => {
  const { SESSION_COOKIE_NAME, enforceCsrf } = await import('../src/lib/auth/session');

  const cookieMutation = new Request('http://localhost:3000/api/admin/roles', {
    method: 'POST',
    headers: {
      cookie: `${SESSION_COOKIE_NAME}=session-token`,
      origin: 'https://evil.example.com',
    },
  });

  assert.throws(
    () => assertCsrf(cookieMutation, { sessionCookieName: SESSION_COOKIE_NAME }),
    CsrfError,
  );
  const rejected = enforceCsrf(cookieMutation);
  assert.ok(rejected, 'cookie mutation with cross-site Origin should be rejected');
  assert.equal(rejected?.status, 403);

  const bearer = new Request('http://localhost:3000/api/admin/roles', {
    method: 'POST',
    headers: {
      cookie: `${SESSION_COOKIE_NAME}=session-token`,
      origin: 'https://evil.example.com',
      authorization: 'Bearer af_rsch_live_xyz123',
    },
  });
  assert.doesNotThrow(() =>
    assertCsrf(bearer, { sessionCookieName: SESSION_COOKIE_NAME }),
  );
  assert.equal(enforceCsrf(bearer), null, 'Bearer-authenticated requests bypass CSRF');

  const sameOrigin = new Request('http://localhost:3000/api/admin/roles', {
    method: 'POST',
    headers: {
      cookie: `${SESSION_COOKIE_NAME}=session-token`,
      origin: 'http://localhost:3000',
    },
  });
  assert.equal(enforceCsrf(sameOrigin), null, 'same-origin mutations are allowed');

  const noCookie = new Request('http://localhost:3000/api/admin/roles', {
    method: 'POST',
  });
  assert.equal(enforceCsrf(noCookie), null, 'cookie-less mutations are allowed');
});

test('POST /api/auth/logout succeeds; GET and DELETE return 405 with Allow: POST', async () => {
  const { POST, GET, DELETE } = await import('../src/app/api/auth/logout/route');
  const { NextRequest } = await import('next/server');

  const post = await POST(
    new NextRequest('http://localhost:3000/api/auth/logout', { method: 'POST' }),
  );
  assert.equal(post.status, 200);
  assert.deepEqual(await post.json(), { ok: true });

  const get = await GET();
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');

  const del = await DELETE();
  assert.equal(del.status, 405);
  assert.equal(del.headers.get('allow'), 'POST');
});

test('audit_logs table migrates and writeAuditLog persists rows in SQLite', async () => {
  await ensureDb();
  const sqlite = getSqliteInstance();

  const table = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='audit_logs'")
    .get();
  assert.ok(table, 'audit_logs table should exist after migration');

  const cols = (sqlite.prepare('PRAGMA table_info(audit_logs)').all() as { name: string }[]).map(
    (c) => c.name,
  );
  for (const expected of [
    'id',
    'actor',
    'auth_method',
    'resource_type',
    'resource_id',
    'action',
    'summary',
    'detail',
    'tenant_id',
    'created_at',
  ]) {
    assert.ok(cols.includes(expected), `audit_logs missing column ${expected}`);
  }

  const row = await writeAuditLog({
    actor: 'user-7',
    authMethod: 'api_key',
    resourceType: 'mcp:af_rsch_search',
    resourceId: null,
    action: 'call',
    summary: 'MCP tool af_rsch_search succeeded',
    detail: { tool: 'af_rsch_search', outputChars: 123 },
  });
  assert.ok(row, 'writeAuditLog should persist and return the row');
  assert.equal(row.tenantId, 'default');

  const logs = await listAuditLogs(10);
  const found = logs.find(
    (l) => l.action === 'call' && l.resourceType === 'mcp:af_rsch_search',
  );
  assert.ok(found, 'audit row should be readable back');
  assert.equal(found.tenantId, 'default');
  assert.equal(found.actor, 'user-7');
  assert.equal(found.authMethod, 'api_key');
  assert.equal(found.summary, 'MCP tool af_rsch_search succeeded');
  assert.equal(found.detail, '{"tool":"af_rsch_search","outputChars":123}');
});

test('POST /api/mcp: GET/DELETE return 405 with Allow: POST; resources expose SEP-2640 skills', async () => {
  await ensureDb();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { POST, GET, DELETE } = await import('../src/app/api/mcp/route');

  const { token } = await createApiKey(
    { name: 'mcp-skills', scopes: ['search'], rateLimitRpm: 1000 },
    SYSTEM_ADMIN_ACTOR,
  );

  const get = await GET();
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');

  const del = await DELETE();
  assert.equal(del.status, 405);
  assert.equal(del.headers.get('allow'), 'POST');

  const listRes = await POST(mcpRpc(token, 'resources/list', {}));
  assert.equal(listRes.status, 200);
  const listBody: any = await listRes.json();
  const uris = (listBody.result.resources as Array<{ uri: string }>).map((r) => r.uri);
  assert.ok(uris.includes('skill://index.json'), 'index exposed in resources/list');
  assert.ok(uris.includes('skill://af-rsch-search/SKILL.md'), 'skill body exposed in resources/list');

  const indexRes = await POST(mcpRpc(token, 'resources/read', { uri: 'skill://index.json' }));
  assert.equal(indexRes.status, 200);
  const indexBody: any = await indexRes.json();
  const indexEntry = indexBody.result.contents[0];
  assert.equal(indexEntry.uri, 'skill://index.json');
  assert.equal(indexEntry.mimeType, 'application/json');
  const index = JSON.parse(indexEntry.text) as Array<{ name: string; description: string; uri: string }>;
  assert.ok(index.some((e) => e.name === 'af-rsch-search'), 'index lists af-rsch-search');

  const skillRes = await POST(
    mcpRpc(token, 'resources/read', { uri: 'skill://af-rsch-search/SKILL.md' }),
  );
  assert.equal(skillRes.status, 200);
  const skillBody: any = await skillRes.json();
  const skillEntry = skillBody.result.contents[0];
  assert.equal(skillEntry.uri, 'skill://af-rsch-search/SKILL.md');
  assert.equal(skillEntry.mimeType, 'text/markdown');
  assert.match(skillEntry.text, /# af-rsch-search/);
});

test('GET /api/health and GET /api/ready return service: af-rsch', async () => {
  await ensureDb();
  const { GET: healthGet } = await import('../src/app/api/health/route');
  const { GET: readyGet } = await import('../src/app/api/ready/route');

  const health = healthGet();
  assert.equal(health.status, 200);
  const healthBody: any = await health.json();
  assert.equal(healthBody.service, 'af-rsch');
  assert.equal(healthBody.status, 'ok');

  const ready = await readyGet();
  const readyBody: any = await ready.json();
  assert.equal(readyBody.service, 'af-rsch');
  assert.ok(['ready', 'not_ready'].includes(readyBody.status));
});

test('suite icons exist', () => {
  const files = [
    'public/favicon.svg',
    'public/icons/icon-192.png',
    'public/icons/icon-512.png',
    'public/manifest.json',
  ];
  for (const file of files) {
    assert.ok(fs.existsSync(path.join(process.cwd(), file)), `${file} should exist`);
  }
});
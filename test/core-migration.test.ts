import type { GenerateTextOutput, StreamTextOutput } from '@agent-fabric/models';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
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

afterEach(() => {
  vi.restoreAllMocks();
});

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

afterAll(async () => {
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
      scopes: ['rsch:rag:read'],
      rateLimitRpm: 60,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      tenantId: 'acme',
    });

  process.env.AF_KEYS_URL = 'https://af-keys.example';
  process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret';

  const calls: { url: string; authorization?: string; body?: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      authorization: headers.authorization,
      body: init?.body ? JSON.parse(init?.body as string) : undefined,
    });
    return new Response(
      JSON.stringify({
        active: true,
        // The shape af-keys answers to a credential bound to af-rsch.
        serviceGrants: { 'af-rsch': ['rsch:search:read'] },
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
    const res = await authenticateApiKey(req, ['rsch:search:read', 'rsch:rag:read']);
    assert.ok(res.ok, 'central key should authenticate');
    if (res.ok) {
      assert.equal(res.actor.tenantId, 'acme');
      assert.ok(res.apiKey.scopes.includes('rsch:search:read'), 'central grant preserved');
      assert.ok(res.apiKey.scopes.includes('rsch:rag:read'), 'local grant added');
    }

    assert.equal(calls.length, 1);
    assert.ok(calls[0]);
    assert.equal(calls[0].url, 'https://af-keys.example/api/keys/introspect');
    assert.equal(calls[0].authorization, 'Bearer introspect-secret');
    // af-keys takes the service from the introspection credential, not the body.
    assert.deepEqual(calls[0].body, { token });
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
});

test('canonical af-keys scopes expand for local, central, MCP, AG-UI, and A2A authentication', async () => {
  await ensureDb();
  const { authenticateApiKey, expandScopes, hashApiKey, hasScopes } = await import(
    '../src/lib/auth/apiKeys'
  );

  assert.deepEqual(expandScopes(['rsch:rag:write', 'custom:scope']), [
    'rsch:rag:write',
    'rsch:rag:read',
    'custom:scope',
  ]);
  assert.ok(hasScopes(['rsch:search:read'], ['rsch:search:read']).ok);
  assert.ok(hasScopes(['rsch:research:run'], ['rsch:research:run', 'rsch:search:read']).ok);
  assert.ok(hasScopes(['rsch:*'], ['rsch:admin', 'rsch:rag:write']).ok);

  const localToken = 'af_rsch_live_canonical_local';
  await getSqliteDb().insert(apiKeys).values({
    id: 'canonical-local',
    userId: null,
    name: 'canonical-local',
    keyPrefix: localToken.slice(0, 18),
    keyHash: hashApiKey(localToken),
    scopes: ['rsch:research:run'],
    rateLimitRpm: 1000,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    tenantId: 'default',
  });

  const localAuth = await authenticateApiKey(
    new Request('http://localhost/api/mcp', { headers: { authorization: `Bearer ${localToken}` } }),
    ['rsch:search:read', 'rsch:research:run'],
  );
  assert.ok(localAuth.ok);
  if (localAuth.ok) assert.ok(localAuth.apiKey.scopes.includes('rsch:research:run'));

  const { POST: mcpPost } = await import('../src/app/api/mcp/route');
  const mcpResponse = await mcpPost(mcpRpc(localToken, 'tools/list', {}));
  assert.equal(mcpResponse.status, 200);

  const { authorizeAgUiRequest } = await import('../src/lib/agui');
  const aguiAuth = await authorizeAgUiRequest(
    new Request('http://localhost/api/ag-ui', { headers: { authorization: `Bearer ${localToken}` } }),
  );
  assert.ok(aguiAuth.ok);

  const { POST: a2aPost } = await import('../src/app/api/a2a/route');
  const badA2aRequest = () =>
    new Request('http://localhost/api/a2a', {
      method: 'POST',
      headers: { authorization: `Bearer ${localToken}`, 'content-type': 'application/json' },
      body: 'not json',
    });
  // A body that names no custom skill or method is the Assistant's, which needs data:read.
  assert.equal((await a2aPost(badA2aRequest())).status, 403);
  await getSqliteDb()
    .update(apiKeys)
    .set({ scopes: ['rsch:research:run', 'rsch:data:read'] })
    .where(eq(apiKeys.id, 'canonical-local'));
  assert.equal((await a2aPost(badA2aRequest())).status, 400);

  process.env.AF_KEYS_URL = 'https://af-keys.example';
  process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret-scopes';
  const originalFetch = globalThis.fetch;
  const canonicalScopes = [
    ['rsch:search:read', ['rsch:search:read']],
    ['rsch:rag:read', ['rsch:rag:read']],
    ['rsch:rag:write', ['rsch:rag:write', 'rsch:rag:read']],
    ['rsch:research:run', ['rsch:research:run', 'rsch:search:read']],
    ['rsch:admin', ['rsch:admin']],
  ] as const;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== 'https://af-keys.example/api/keys/introspect') {
      return originalFetch(input, init);
    }
    const { token } = JSON.parse(init?.body as string);
    const scope = token.slice('af_live_canonical_'.length).replaceAll('_', ':');
    return new Response(JSON.stringify({ active: true, scopes: [scope] }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    for (const [canonical, required] of canonicalScopes) {
      const auth = await authenticateApiKey(
        new Request('http://localhost/api/mcp', {
          headers: { authorization: `Bearer af_live_canonical_${canonical.replaceAll(':', '_')}` },
        }),
        [...required],
      );
      assert.ok(auth.ok, `${canonical} should grant ${required.join(', ')}`);
      if (auth.ok) {
        for (const scope of required) assert.ok(auth.apiKey.scopes.includes(scope));
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
});

test('expandScopes: rsch:admin and wildcards grant every scope, preserving the original grant', async () => {
  const { expandScopes, API_KEY_SCOPES, hasScopes } = await import(
    '../src/lib/auth/apiKeys'
  );
  for (const grant of ['rsch:admin', 'rsch:*', '*']) {
    const expanded = expandScopes([grant]);
    assert.ok(expanded.includes(grant), `${grant} must preserve the original grant`);
    for (const scope of API_KEY_SCOPES) {
      assert.ok(expanded.includes(scope), `${grant} must grant ${scope}`);
    }
  }
  assert.ok(hasScopes(['rsch:admin'], ['rsch:search:read', 'rsch:rag:write']).ok);
  assert.deepEqual(expandScopes(['rsch:rag:read']), ['rsch:rag:read']);
  assert.ok(!expandScopes(['rsch:search:read']).includes('rsch:admin'));
});

test('POST /api/mcp accepts an rsch:admin key on rsch_research_search (createMcpHandler parity)', async () => {
  await ensureDb();
  const { hashApiKey } = await import('../src/lib/auth/apiKeys');
  const { POST } = await import('../src/app/api/mcp/route');
  const BaseLLM = (await import('../src/lib/models/base/llm')).default;
  const BaseEmbedding = (await import('../src/lib/models/base/embedding')).default;
  const ModelRegistry = (await import('../src/lib/models/registry')).default;
  const APISearchAgent = (await import('../src/lib/agents/search/api')).default;

  class MockLLM extends BaseLLM<Record<string, unknown>> {
    constructor() {
      super({});
    }
    async generateText(): Promise<GenerateTextOutput> {
      return { content: '', toolCalls: [], additionalInfo: {} };
    }
    async *streamText(): AsyncGenerator<StreamTextOutput> {
      yield { contentChunk: 'answer', toolCallChunk: [], done: false };
      yield { contentChunk: '', toolCallChunk: [], done: true };
    }
    async generateObject<T>(): Promise<T> {
      return {} as T;
    }
    async *streamObject<T>(): AsyncGenerator<Partial<T>> {
      yield {} as Partial<T>;
    }
  }
  class MockEmbedding extends BaseEmbedding<Record<string, unknown>> {
    constructor() {
      super({});
    }
    async embedText(): Promise<number[][]> {
      return [[0.1]];
    }
    async embedChunks(): Promise<number[][]> {
      return [[0.1]];
    }
  }

  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation(async () => [
    {
      id: 'mock',
      name: 'mock',
      chatModels: [{ key: 'm' }],
      embeddingModels: [{ key: 'e' }],
    },
  ] as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation(async () => new MockLLM());
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation(async () => new MockEmbedding());
  vi.spyOn(APISearchAgent.prototype, 'searchAsync').mockImplementation(async (session) => {
    session.emit('data', { type: 'response', data: 'answer' });
    session.emit('data', { type: 'searchResults', data: [] });
    session.emit('end', {});
  });

  for (const grant of ['rsch:admin']) {
    const token = `af_rsch_live_${grant}`;
    await getSqliteDb()
      .insert(apiKeys)
      .values({
        id: `mcp-grant-${grant}`,
        userId: null,
        name: `mcp-${grant}`,
        keyPrefix: token.slice(0, 18),
        keyHash: hashApiKey(token),
        scopes: [grant],
        rateLimitRpm: 1000,
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        tenantId: 'default',
      });

    const res = await POST(
      mcpRpc(token, 'tools/call', {
        name: 'rsch_research_search',
        arguments: { query: 'hello', mode: 'fast', sources: ['web'], format: 'full' },
      }),
    );
    assert.equal(res.status, 200, `${grant} key must pass the rsch_research_search scope gate`);
    const body: { result: { content: { text: string }[] } } = await res.json();
    assert.ok(body.result.content, `${grant} key should return tool result content`);
    const text = body.result.content[0]!.text;
    assert.ok(!/Missing required scope/i.test(text), `${grant} key must not hit createMcpHandler scope rejection`);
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
      scopes: ['rsch:search:read', 'rsch:rag:write'],
      rateLimitRpm: 60,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      tenantId: 'default',
    });

  process.env.AF_KEYS_URL = 'https://af-keys.example';
  process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret-killswitch';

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
    const res = await authenticateApiKey(req, ['rsch:search:read']);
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
    { name: 'tenant-key', scopes: ['rsch:search:read'] },
    { ...SYSTEM_ADMIN_ACTOR, tenantId: 'acme' },
  );
  assert.equal(apiKey.tenantId, 'acme');
});

test('assertCsrf rejects mismatched Origin for cookie mutations; Bearer API keys without a cookie bypass', async () => {
  const { SESSION_COOKIE_NAME, enforceCsrf } = await import('../src/lib/auth/session');

  const cookieMutation = new Request('http://localhost:3000/api/model-roles', {
    method: 'PUT',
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

  const bearer = new Request('http://localhost:3000/api/model-roles', {
    method: 'PUT',
    headers: {
      cookie: `${SESSION_COOKIE_NAME}=session-token`,
      origin: 'https://evil.example.com',
      authorization: 'Bearer af_rsch_live_xyz123',
    },
  });
  assert.throws(
    () => assertCsrf(bearer, { sessionCookieName: SESSION_COOKIE_NAME }),
    CsrfError,
  );
  assert.equal(enforceCsrf(bearer)?.status, 403, 'a session cookie is origin-checked despite Bearer');

  const bearerOnly = new Request('http://localhost:3000/api/model-roles', {
    method: 'PUT',
    headers: {
      origin: 'https://evil.example.com',
      authorization: 'Bearer af_rsch_live_xyz123',
    },
  });
  assert.equal(enforceCsrf(bearerOnly), null, 'Bearer without a session cookie bypasses CSRF');

  const sameOrigin = new Request('http://localhost:3000/api/model-roles', {
    method: 'PUT',
    headers: {
      cookie: `${SESSION_COOKIE_NAME}=session-token`,
      origin: 'http://localhost:3000',
    },
  });
  assert.equal(enforceCsrf(sameOrigin), null, 'same-origin mutations are allowed');

  const noCookie = new Request('http://localhost:3000/api/model-roles', {
    method: 'PUT',
  });
  assert.equal(enforceCsrf(noCookie), null, 'cookie-less mutations are allowed');
});

test('POST /api/auth/logout succeeds; GET and DELETE return 405 with Allow: POST', async () => {
  const { POST, GET, DELETE } = await import('../src/app/api/auth/logout/route');
  const { NextRequest } = await import('next/server');

  const post = await POST(
    new NextRequest('http://localhost:3000/api/auth/logout', { method: 'POST' }),
  );
  assert.equal(post.status, 204);

  const get = await GET(
    new NextRequest('http://localhost:3000/api/auth/logout', { method: 'GET' }),
  );
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');

  const del = await DELETE(
    new NextRequest('http://localhost:3000/api/auth/logout', {
      method: 'DELETE',
    }),
  );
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
    resourceType: 'mcp:rsch_research_search',
    resourceId: null,
    action: 'call',
    summary: 'MCP tool rsch_research_search succeeded',
    detail: { tool: 'rsch_research_search', outputChars: 123 },
  });
  assert.ok(row, 'writeAuditLog should persist and return the row');
  assert.equal(row.tenantId, 'default');

  const logs = await listAuditLogs(10);
  const found = logs.find(
    (l) => l.action === 'call' && l.resourceType === 'mcp:rsch_research_search',
  );
  assert.ok(found, 'audit row should be readable back');
  assert.equal(found.tenantId, 'default');
  assert.equal(found.actor, 'user-7');
  assert.equal(found.authMethod, 'api_key');
  assert.equal(found.summary, 'MCP tool rsch_research_search succeeded');
  assert.equal(found.detail, '{"tool":"rsch_research_search","outputChars":123}');
});

test('POST /api/mcp: GET/DELETE return 405 with Allow: POST; resources expose SEP-2640 skills', async () => {
  await ensureDb();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { POST, GET, DELETE } = await import('../src/app/api/mcp/route');

  const { token } = await createApiKey(
    { name: 'mcp-skills', scopes: ['rsch:search:read'], rateLimitRpm: 1000 },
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
  const listBody: { result: { resources: { uri: string }[] } } = await listRes.json();
  const uris = (listBody.result.resources as Array<{ uri: string }>).map((r) => r.uri);
  assert.ok(uris.includes('skill://index.json'), 'index exposed in resources/list');
  assert.ok(uris.includes('skill://af-rsch-search/SKILL.md'), 'skill body exposed in resources/list');

  const indexRes = await POST(mcpRpc(token, 'resources/read', { uri: 'skill://index.json' }));
  assert.equal(indexRes.status, 200);
  const indexBody: { result: { contents: { uri: string; mimeType: string; text: string }[] } } = await indexRes.json();
  const indexEntry = indexBody.result.contents[0]!;
  assert.equal(indexEntry.uri, 'skill://index.json');
  assert.equal(indexEntry.mimeType, 'application/json');
  const index = JSON.parse(indexEntry.text) as Array<{ name: string; description: string; uri: string }>;
  assert.ok(index.some((e) => e.name === 'af-rsch-search'), 'index lists af-rsch-search');

  const skillRes = await POST(
    mcpRpc(token, 'resources/read', { uri: 'skill://af-rsch-search/SKILL.md' }),
  );
  assert.equal(skillRes.status, 200);
  const skillBody: { result: { contents: { uri: string; mimeType: string; text: string }[] } } = await skillRes.json();
  const skillEntry = skillBody.result.contents[0]!;
  assert.equal(skillEntry.uri, 'skill://af-rsch-search/SKILL.md');
  assert.equal(skillEntry.mimeType, 'text/markdown');
  assert.match(skillEntry.text, /# af-rsch-search/);
});

test('POST /api/mcp: embedded af-rsch skills carry valid SEP-2640 YAML frontmatter', async () => {
  await ensureDb();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { POST } = await import('../src/app/api/mcp/route');
  // js-yaml is present in node_modules (transitive); it ships no typings here.
  const requireFromRoot = createRequire(path.resolve(process.cwd(), 'package.json'));
  const { load: loadYaml } = requireFromRoot('js-yaml') as {
    load: (source: string) => unknown;
  };

  const { token } = await createApiKey(
    {
      name: 'mcp-skills-frontmatter',
      scopes: ['rsch:search:read', 'rsch:rag:read', 'rsch:rag:write'],
      rateLimitRpm: 1000,
    },
    SYSTEM_ADMIN_ACTOR,
  );

  const indexRes = await POST(mcpRpc(token, 'resources/read', { uri: 'skill://index.json' }));
  assert.equal(indexRes.status, 200);
  const indexBody: { result: { contents: { uri: string; mimeType: string; text: string }[] } } = await indexRes.json();
  const index = JSON.parse(indexBody.result.contents[0]!.text) as Array<{
    name: string;
    description: string;
  }>;
  assert.deepEqual(
    index.map((e) => e.name).sort(),
    ['af-rsch-deep-research', 'af-rsch-rag', 'af-rsch-search', 'rag-corpus-ingest'],
    'index lists the four embedded af-rsch skills',
  );

  for (const entry of index) {
    const skillRes = await POST(
      mcpRpc(token, 'resources/read', { uri: `skill://${entry.name}/SKILL.md` }),
    );
    assert.equal(skillRes.status, 200);
    const skillBody: { result: { contents: { uri: string; mimeType: string; text: string }[] } } = await skillRes.json();
    const text: string = skillBody.result.contents[0]!.text;

    const match = /^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/.exec(text);
    assert.ok(match, `${entry.name}: body must start with a leading --- frontmatter block`);
    const block = match[1];
    assert.ok(block);
    assert.ok(
      Buffer.byteLength(block, 'utf8') <= 65536,
      `${entry.name}: frontmatter block must be <= 65536 bytes`,
    );

    // Default js-yaml load rejects duplicate keys, so this is the strict check.
    const meta = loadYaml(block);
    assert.ok(
      meta !== null && typeof meta === 'object' && !Array.isArray(meta),
      `${entry.name}: frontmatter must be a YAML mapping`,
    );
    const fm = meta as Record<string, unknown>;
    assert.equal(typeof fm.name, 'string', `${entry.name}: name must be a string`);
    assert.ok((fm.name as string).length > 0, `${entry.name}: name must be non-empty`);
    assert.equal(fm.name, entry.name, `${entry.name}: frontmatter name must equal skill name`);
    assert.equal(typeof fm.description, 'string', `${entry.name}: description must be a string`);
    assert.ok(
      (fm.description as string).length > 0,
      `${entry.name}: description must be non-empty`,
    );
    assert.equal(
      fm.description,
      entry.description,
      `${entry.name}: frontmatter description must equal catalog description`,
    );
  }
});

test('POST /api/mcp: per-skill scopes filter SEP-2640 skills/list and skills/get', async () => {
await ensureDb();
const { createApiKey } = await import('../src/lib/auth/apiKeys');
const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
const { POST } = await import('../src/app/api/mcp/route');

const { token } = await createApiKey(
{ name: 'mcp-skills-rag', scopes: ['rsch:rag:read'], rateLimitRpm: 1000 },
SYSTEM_ADMIN_ACTOR,
);

const listRes = await POST(mcpRpc(token, 'skills/list', {}));
assert.equal(listRes.status, 200);
const listBody: { result: { skills: { uri: string; frontmatter: { name: string; description: string } }[] } } = await listRes.json();
const names = (listBody.result.skills as Array<{ frontmatter: { name: string } }>).map(
(s) => s.frontmatter.name,
);
assert.deepEqual(names, ['af-rsch-rag'], 'only skills covered by the key scopes are listed');

const allowed = await POST(mcpRpc(token, 'skills/get', { name: 'af-rsch-rag' }));
assert.equal(allowed.status, 200);
const allowedBody: { result: { skill: { frontmatter: { name: string } } } } = await allowed.json();
assert.equal(allowedBody.result.skill.frontmatter.name, 'af-rsch-rag');

const denied = await POST(
mcpRpc(token, 'skills/get', { uri: 'skill://af-rsch-search/SKILL.md' }),
);
const deniedBody: { result?: unknown; error?: unknown } = await denied.json();
assert.equal(deniedBody.result, undefined, 'unscoped skill is not readable');
assert.ok(deniedBody.error, 'unscoped skills/get returns a JSON-RPC error');
});

test('POST /api/mcp: rag-corpus-ingest is listed/readable with rag:write and hidden without it', async () => {
await ensureDb();
const { createApiKey } = await import('../src/lib/auth/apiKeys');
const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
const { POST } = await import('../src/app/api/mcp/route');

const { token } = await createApiKey(
{ name: 'mcp-skills-ingest', scopes: ['rsch:rag:write'], rateLimitRpm: 1000 },
SYSTEM_ADMIN_ACTOR,
);

const listRes = await POST(mcpRpc(token, 'skills/list', {}));
assert.equal(listRes.status, 200);
const listBody: { result: { skills: { uri: string; frontmatter: { name: string; description: string } }[] } } = await listRes.json();
const ingest = (listBody.result.skills as Array<{
frontmatter: { name: string; description: string };
}>).find((s) => s.frontmatter.name === 'rag-corpus-ingest');
assert.ok(ingest, 'rag-corpus-ingest is listed with rag:write');
assert.match(ingest.frontmatter.description, /bulk/i);

const getRes = await POST(mcpRpc(token, 'skills/get', { name: 'rag-corpus-ingest' }));
assert.equal(getRes.status, 200);
const getBody: { result: { skill: { uri: string; frontmatter: { name: string }; resources: { uri: string }[] } } } = await getRes.json();
const skillEntry = getBody.result.skill;
assert.equal(skillEntry.frontmatter.name, 'rag-corpus-ingest');
assert.ok(
skillEntry.resources.some(
(r: { uri: string }) => r.uri === 'skill://rag-corpus-ingest/SKILL.md',
),
'skill manifests its SKILL.md body',
);

const bodyRes = await POST(
mcpRpc(token, 'resources/read', { uri: 'skill://rag-corpus-ingest/SKILL.md' }),
);
assert.equal(bodyRes.status, 200);
const bodyBody: { result: { contents: { text: string; mimeType: string }[] } } = await bodyRes.json();
const body: string = bodyBody.result.contents[0]!.text;
assert.equal(bodyBody.result.contents[0]!.mimeType, 'text/markdown');
assert.match(body, /# rag-corpus-ingest/);
assert.match(body, /rsch_rag_list_collections/);
assert.match(body, /rsch_rag_create_collection/);
assert.match(body, /rsch_rag_ingest_url/);
assert.match(body, /rsch_rag_store/);
assert.match(body, /idempotencyKey/);
assert.match(body, /rsch_rag_search/);
assert.match(body, /rsch_rag_get_document/);
assert.match(body, /offsetChars.*maxChars/);

const { token: readToken } = await createApiKey(
{ name: 'mcp-skills-ingest-read', scopes: ['rsch:rag:read'], rateLimitRpm: 1000 },
SYSTEM_ADMIN_ACTOR,
);
const hiddenList = await POST(mcpRpc(readToken, 'skills/list', {}));
const hiddenNames = (await hiddenList.json()).result.skills.map(
(s: { frontmatter: { name: string } }) => s.frontmatter.name,
);
assert.ok(!hiddenNames.includes('rag-corpus-ingest'), 'hidden without rag:write');
const denied = await POST(
mcpRpc(readToken, 'skills/get', { name: 'rag-corpus-ingest' }),
);
const deniedBody: { result?: unknown; error?: unknown } = await denied.json();
assert.equal(deniedBody.result, undefined, 'unreadable without rag:write');
assert.ok(deniedBody.error, 'unscoped skills/get returns a JSON-RPC error');
});

test('POST /api/mcp: full-scope key lists all four SEP-2640 skills and skills/get returns each', async () => {
await ensureDb();
const { createApiKey } = await import('../src/lib/auth/apiKeys');
const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
const { POST } = await import('../src/app/api/mcp/route');

const { token } = await createApiKey(
{ name: 'mcp-skills-all', scopes: ['rsch:search:read', 'rsch:rag:read', 'rsch:rag:write'], rateLimitRpm: 1000 },
SYSTEM_ADMIN_ACTOR,
);

const listRes = await POST(mcpRpc(token, 'skills/list', {}));
assert.equal(listRes.status, 200);
const listBody: { result: { skills: { uri: string; frontmatter: { name: string; description: string } }[] } } = await listRes.json();
const entries = listBody.result.skills as Array<{
uri: string;
frontmatter: { name: string; description: string };
}>;
assert.deepEqual(
entries.map((e) => e.frontmatter.name).sort(),
['af-rsch-deep-research', 'af-rsch-rag', 'af-rsch-search', 'rag-corpus-ingest'],
'all four embedded skills are listed for a full-scope key',
);

for (const entry of entries) {
const name = entry.frontmatter.name;
const getRes = await POST(mcpRpc(token, 'skills/get', { name }));
assert.equal(getRes.status, 200, `${name}: skills/get returns 200`);
const getBody: { result: { skill: { uri: string; frontmatter: { name: string }; resources: { uri: string }[] } } } = await getRes.json();
assert.equal(getBody.result.skill.uri, entry.uri, `${name}: skills/get uri matches list`);
assert.equal(getBody.result.skill.frontmatter.name, name);
assert.ok(
getBody.result.skill.resources.some(
(r: { uri: string }) => r.uri === `skill://${name}/SKILL.md`,
),
`${name}: skills/get manifests SKILL.md`,
);
}
});

test('GET /api/health and GET /api/ready return service: af-rsch', async () => {
  await ensureDb();
  const { GET: healthGet } = await import('../src/app/api/health/route');
  const { GET: readyGet } = await import('../src/app/api/ready/route');

  const health = await healthGet();
  assert.equal(health.status, 200);
  const healthBody: { service: string; status: string } = await health.json();
  assert.equal(healthBody.service, 'af-rsch');
  assert.equal(healthBody.status, 'ok');

  const ready = await readyGet();
  const readyBody: { service: string; status: string; checks: Record<string, { status: string; durationMs: number }> } = await ready.json();
  assert.equal(readyBody.service, 'af-rsch');
  assert.ok(['ready', 'degraded', 'not_ready'].includes(readyBody.status));
  for (const name of ['database', 'migrations', 'redis', 'storage', 'searxng']) {
    assert.ok(readyBody.checks[name], `missing check: ${name}`);
    assert.ok(
      ['ok', 'error'].includes(readyBody.checks[name].status),
      `bad status for ${name}`,
    );
  }
  assert.equal(typeof readyBody.checks.database!.durationMs, 'number');
});

test('suite icons exist', () => {
  const files = [
    'public/favicon.svg',
    'public/icons/icon-192.png',
    'public/icons/icon-512.png',
    'src/app/manifest.ts',
  ];
  for (const file of files) {
    assert.ok(fs.existsSync(path.join(process.cwd(), file)), `${file} should exist`);
  }
});
// af-core keeps one af-keys client (with its cache) per configuration.
let mockClients = 0;

type IntrospectUpstream = (input: string, init?: RequestInit) => Response | Promise<Response>;

async function withIntrospectUpstream<T>(
  upstream: IntrospectUpstream,
  fn: () => Promise<T>,
): Promise<T> {
  process.env.AF_KEYS_URL = 'https://af-keys.example';
  process.env.AF_KEYS_INTROSPECT_TOKEN = `introspect-secret-${++mockClients}`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) !== 'https://af-keys.example/api/keys/introspect') {
      return originalFetch(input, init);
    }
    return upstream(String(input), init);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
}

function assertRetryAfter(res: Response, status: number): void {
  assert.equal(res.status, status);
  const retryAfter = res.headers.get('retry-after');
  assert.ok(
    retryAfter && /^[1-9]\d*$/.test(retryAfter),
    `Retry-After must be a positive integer of seconds, got ${retryAfter}`,
  );
}

function aguiDiscoveryRequest(token: string): Request {
  return new Request('http://localhost:3000/api/ag-ui', {
    headers: { authorization: `Bearer ${token}` },
  });
}

const MCP_INITIALIZE = {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'introspection-test', version: '1' },
};

test('central introspection timeout maps to 503 + Retry-After at MCP and AG-UI', async () => {
  await ensureDb();
  const { POST } = await import('../src/app/api/mcp/route');
  const { GET: aguiGet } = await import('../src/app/api/ag-ui/route');
  const token = 'af_live_introspect_timeout';

  await withIntrospectUpstream(
    () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    },
    async () => {
      assertRetryAfter(await POST(mcpRpc(token, 'initialize', MCP_INITIALIZE)), 503);
      assertRetryAfter(await aguiGet(aguiDiscoveryRequest(token)), 503);
    },
  );
});

test('central introspection 5xx maps to 503 + Retry-After at MCP and AG-UI', async () => {
  await ensureDb();
  const { POST } = await import('../src/app/api/mcp/route');
  const { GET: aguiGet } = await import('../src/app/api/ag-ui/route');
  const token = 'af_live_introspect_5xx';

  await withIntrospectUpstream(
    () => new Response('upstream down', { status: 503 }),
    async () => {
      assertRetryAfter(await POST(mcpRpc(token, 'initialize', MCP_INITIALIZE)), 503);
      assertRetryAfter(await aguiGet(aguiDiscoveryRequest(token)), 503);
    },
  );
});

// Core contract: af-keys' own 429 is an unavailable result (upstream_throttled),
// which maps to 503 + Retry-After. Core returns 429 only for its client-side
// per-key throttle (`throttled: true`). That path is NOT tested here: the repo
// builds a new af-keys client per call, so its per-client throttle cannot trip
// across requests.
test('af-keys upstream 429 maps to 503 + Retry-After at MCP and AG-UI', async () => {
  await ensureDb();
  const { POST } = await import('../src/app/api/mcp/route');
  const { GET: aguiGet } = await import('../src/app/api/ag-ui/route');
  const token = 'af_live_introspect_upstream_429';

  await withIntrospectUpstream(
    () =>
      new Response('slow down', {
        status: 429,
        headers: { 'retry-after': '7' },
      }),
    async () => {
      assertRetryAfter(await POST(mcpRpc(token, 'initialize', MCP_INITIALIZE)), 503);
      assertRetryAfter(await aguiGet(aguiDiscoveryRequest(token)), 503);
    },
  );
});

test('local per-key rate limit at MCP is unchanged: 401, no Retry-After, not forwarded as 429', async () => {
  await ensureDb();
  const { hashApiKey } = await import('../src/lib/auth/apiKeys');
  const { POST } = await import('../src/app/api/mcp/route');
  const token = 'localkey-rate-limit-unchanged';

  await getSqliteDb()
    .insert(apiKeys)
    .values({
      id: 'localkey-rate-limit-unchanged',
      userId: null,
      name: 'rate-limit-unchanged',
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes: ['rsch:search:read'],
      rateLimitRpm: 1,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      tenantId: 'default',
    });

  assert.equal((await POST(mcpRpc(token, 'initialize', MCP_INITIALIZE))).status, 200);
  const limited = await POST(mcpRpc(token, 'initialize', MCP_INITIALIZE));
  assert.equal(limited.status, 401);
  assert.equal(limited.headers.get('retry-after'), null);
});

test('POST /api/mcp: unknown API key gets 401 with no tool or skill access', async () => {
  await ensureDb();
  const { POST } = await import('../src/app/api/mcp/route');

  const initRes = await POST(mcpRpc('not-a-real-key-ea38a876', 'initialize', MCP_INITIALIZE));
  assert.equal(initRes.status, 401);
  const skillsRes = await POST(mcpRpc('not-a-real-key-ea38a876', 'skills/list', {}));
  assert.equal(skillsRes.status, 401);
  assert.equal((await skillsRes.json()).result, undefined);
});

test('revoked central key stays 401 at MCP and AG-UI', async () => {
  await ensureDb();
  const { POST } = await import('../src/app/api/mcp/route');
  const { GET: aguiGet } = await import('../src/app/api/ag-ui/route');
  const token = 'af_live_introspect_revoked';

  await withIntrospectUpstream(
    () =>
      new Response(JSON.stringify({ active: false, inactive_reason: 'revoked' }), {
        headers: { 'content-type': 'application/json' },
      }),
    async () => {
      assert.equal((await POST(mcpRpc(token, 'initialize', MCP_INITIALIZE))).status, 401);
      assert.equal((await aguiGet(aguiDiscoveryRequest(token))).status, 401);
    },
  );
});

test('valid central key still authenticates at MCP and AG-UI', async () => {
  await ensureDb();
  const { POST } = await import('../src/app/api/mcp/route');
  const { GET: aguiGet } = await import('../src/app/api/ag-ui/route');
  const token = 'af_live_introspect_valid';

  await withIntrospectUpstream(
    () =>
      new Response(JSON.stringify({ active: true, scopes: ['rsch:search:read'], subject: 'central-valid' }), {
        headers: { 'content-type': 'application/json' },
      }),
    async () => {
      assert.equal((await POST(mcpRpc(token, 'initialize', MCP_INITIALIZE))).status, 200);
      assert.equal((await aguiGet(aguiDiscoveryRequest(token))).status, 200);
    },
  );
});

test('central kill-switch gives 403 without Retry-After at MCP and AG-UI', async () => {
  await ensureDb();
  const { POST } = await import('../src/app/api/mcp/route');
  const { GET: aguiGet } = await import('../src/app/api/ag-ui/route');
  const token = 'af_live_introspect_kill_switch';

  await withIntrospectUpstream(
    () =>
      new Response(JSON.stringify({ active: true, kill_switch: true }), {
        headers: { 'content-type': 'application/json' },
      }),
    async () => {
      const mcp = await POST(mcpRpc(token, 'initialize', MCP_INITIALIZE));
      assert.equal(mcp.status, 403);
      assert.equal(mcp.headers.get('retry-after'), null);
      const body = (await mcp.json()) as { error?: unknown; message?: unknown };
      assert.equal(typeof body.error, 'string');
      assert.equal(typeof body.message, 'string');

      const agui = await aguiGet(aguiDiscoveryRequest(token));
      assert.equal(agui.status, 403);
      assert.equal(agui.headers.get('retry-after'), null);
    },
  );
});

test('disabled central identity (bound local user inactive) gives 403 at MCP and AG-UI', async () => {
  await ensureDb();
  const { hashApiKey } = await import('../src/lib/auth/apiKeys');
  const { getLocalUserStore } = await import('../src/lib/auth/local');
  const { POST } = await import('../src/app/api/mcp/route');
  const { GET: aguiGet } = await import('../src/app/api/ag-ui/route');

  const store = await getLocalUserStore();
  assert.ok(store, 'local user store must be available');
  const user = await store!.createUser({
    username: 'disabled-identity-user',
    passwordHash: 'not-a-real-password-hash',
    role: 'user',
    isActive: false,
  });

  const token = 'af_live_introspect_disabled_identity';
  await getSqliteDb()
    .insert(apiKeys)
    .values({
      id: 'localkey-disabled-identity',
      userId: null,
      createdBy: user.id,
      name: 'disabled-identity',
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes: ['rsch:search:read'],
      rateLimitRpm: 60,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      tenantId: 'default',
    });

  await withIntrospectUpstream(
    () =>
      new Response(JSON.stringify({ active: true, scopes: ['rsch:search:read'], subject: 'central-disabled' }), {
        headers: { 'content-type': 'application/json' },
      }),
    async () => {
      assert.equal((await POST(mcpRpc(token, 'initialize', MCP_INITIALIZE))).status, 403);
      assert.equal((await aguiGet(aguiDiscoveryRequest(token))).status, 403);
    },
  );
});

test('AG-UI 503 is cache-control no-store with machine-readable error auth_unavailable (same as MCP)', async () => {
  await ensureDb();
  const { POST } = await import('../src/app/api/mcp/route');
  const { GET: aguiGet } = await import('../src/app/api/ag-ui/route');
  const token = 'af_live_introspect_body_parity';

  await withIntrospectUpstream(
    () => new Response('upstream down', { status: 503 }),
    async () => {
      const agui = await aguiGet(aguiDiscoveryRequest(token));
      assertRetryAfter(agui, 503);
      assert.equal(agui.headers.get('cache-control'), 'no-store');
      const aguiBody = (await agui.json()) as { error?: unknown; message?: unknown };
      assert.equal(aguiBody.error, 'auth_unavailable');
      assert.equal(typeof aguiBody.message, 'string');

      const { POST: aguiPost } = await import('../src/app/api/ag-ui/route');
      const run = await aguiPost(
        new Request('http://localhost/api/ag-ui', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: '{}',
        }),
      );
      assertRetryAfter(run, 503);
      assert.equal(((await run.json()) as { error?: unknown }).error, 'auth_unavailable');

      const mcp = await POST(mcpRpc(token, 'initialize', MCP_INITIALIZE));
      assertRetryAfter(mcp, 503);
      const mcpBody = (await mcp.json()) as { error?: unknown };
      assert.equal(mcpBody.error, 'auth_unavailable');
    },
  );
});

test('stored API key rights migration (SQLite): exact-fit, admin, already-new, active abort without writes, revoked/expired drop+log', async () => {
  const { closeDbConnections, getSqliteInstance } = await import('../src/lib/db/client');
  const { resetMigrationsState, runMigrations } = await import('../src/lib/db/migrate');
  const { logger } = await import('../src/lib/logger');

  const runWithTempSqlite = async (
    seedKeys: Array<{
      id: string;
      name: string;
      scopes: string[];
      revokedAt?: number | null;
      expiresAt?: number | null;
    }>,
    fn: (db: ReturnType<typeof getSqliteInstance>) => Promise<void>,
  ) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-key-mig-sqlite-'));
    const prevDataDir = process.env.DATA_DIR;
    const prevBackend = process.env.DB_BACKEND;
    process.env.DATA_DIR = dir;
    process.env.DB_BACKEND = 'sqlite';
    try {
      resetMigrationsState();
      await closeDbConnections();
      await runMigrations();

      const sqlite = getSqliteInstance();
      sqlite.prepare("DELETE FROM ran_migrations WHERE id = 'af_rsch_0020_api_key_rights'").run();
      sqlite.prepare('DELETE FROM api_keys').run();

      const now = Date.now();
      const insert = sqlite.prepare(
        `INSERT INTO api_keys (id, name, key_hash, key_prefix, scopes, revoked_at, expires_at, tenant_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'default', ?, ?)`,
      );
      for (const k of seedKeys) {
        insert.run(
          k.id,
          k.name,
          `hash_${k.id}`,
          `af_rsch_pref_${k.id}`,
          JSON.stringify(k.scopes),
          k.revokedAt ?? null,
          k.expiresAt ?? null,
          now,
          now,
        );
      }

      resetMigrationsState();
      await fn(sqlite);
    } finally {
      await closeDbConnections();
      process.env.DATA_DIR = prevDataDir;
      process.env.DB_BACKEND = prevBackend;
      resetMigrationsState();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const getScopes = (sqlite: ReturnType<typeof getSqliteInstance>, id: string): string[] => {
    const row = sqlite.prepare('SELECT scopes FROM api_keys WHERE id = ?').get(id) as { scopes: string };
    return JSON.parse(row.scopes);
  };

  // 1. Each old name alone on active keys: only rag:read and admin succeed; the other 6 stop without writing
  for (const unmappable of ['search', 'scrape', 'rag:write', 'openai', 'a2a', 'agui']) {
    await runWithTempSqlite(
      [
        { id: 'k-valid', name: 'valid-rag-read', scopes: ['rag:read'] },
        { id: 'k-bad', name: `bad-${unmappable}`, scopes: [unmappable] },
      ],
      async (sqlite) => {
        await assert.rejects(
          () => runMigrations(),
          (err: Error) => {
            assert.match(err.message, /k-bad/);
            assert.match(err.message, new RegExp(`bad-${unmappable}`));
            assert.match(err.message, new RegExp(unmappable));
            assert.doesNotMatch(err.message, /af_rsch_pref_/);
            assert.doesNotMatch(err.message, /hash_k-bad/);
            assert.match(err.message, /revoke it or give it other rights, then start again/i);
            return true;
          },
        );
        // Nothing written to k-valid either
        assert.deepEqual(getScopes(sqlite, 'k-valid'), ['rag:read']);
        assert.deepEqual(getScopes(sqlite, 'k-bad'), [unmappable]);
      },
    );
  }

  // 2. Live sets + already-new + revoked with admin+partial + mixed revoked/expired
  await runWithTempSqlite(
    [
      { id: 'k-rag-read', name: 'rag-read', scopes: ['rag:read'] },
      { id: 'k-admin', name: 'admin-only', scopes: ['admin'] },
      {
        id: 'k-live-full',
        name: 'live-full',
        scopes: ['search', 'scrape', 'openai', 'a2a', 'agui', 'rag:read', 'rag:write'],
      },
      {
        id: 'k-live-all-admin',
        name: 'live-all-admin',
        scopes: ['search', 'scrape', 'rag:read', 'rag:write', 'openai', 'a2a', 'agui', 'admin'],
      },
      {
        id: 'k-revoked-admin-partial',
        name: 'revoked-admin-partial',
        scopes: ['admin', 'search'],
        revokedAt: Date.now() - 1000,
      },
      {
        id: 'k-revoked-mixed',
        name: 'revoked-mixed',
        scopes: ['search', 'scrape', 'openai'],
        revokedAt: Date.now() - 1000,
      },
      {
        id: 'k-expired-mixed',
        name: 'expired-mixed',
        scopes: ['rag:read', 'agui'],
        expiresAt: Date.now() - 1000,
      },
      {
        id: 'k-already-new',
        name: 'already-new',
        scopes: ['rsch:search:read', 'rsch:rag:write'],
      },
    ],
    async (sqlite) => {
      const warnSpy = vi.spyOn(logger, 'warn');
      await runMigrations();

      assert.deepEqual(getScopes(sqlite, 'k-rag-read'), ['rsch:rag:read']);
      assert.deepEqual(getScopes(sqlite, 'k-admin'), ['rsch:admin']);
      assert.deepEqual(getScopes(sqlite, 'k-live-full').sort(), ['rsch:rag:write', 'rsch:research:run']);
      assert.deepEqual(getScopes(sqlite, 'k-live-all-admin'), ['rsch:admin']);
      assert.deepEqual(getScopes(sqlite, 'k-revoked-admin-partial'), ['rsch:admin']);
      assert.deepEqual(getScopes(sqlite, 'k-revoked-mixed'), ['rsch:search:read']);
      assert.deepEqual(getScopes(sqlite, 'k-expired-mixed'), ['rsch:rag:read']);
      assert.deepEqual(getScopes(sqlite, 'k-already-new'), ['rsch:search:read', 'rsch:rag:write']);

      // Logged once per dropped key, never on revoked-admin-partial
      assert.equal(warnSpy.mock.calls.length, 2);
      // Re-running migration does not log again
      warnSpy.mockClear();
      resetMigrationsState();
      await runMigrations();
      assert.equal(warnSpy.mock.calls.length, 0);
    },
  );

  // 3. Mixed active set stops without writing anything
  await runWithTempSqlite(
    [
      { id: 'k-ok', name: 'ok-key', scopes: ['search', 'scrape'] },
      { id: 'k-mixed-active', name: 'mixed-active', scopes: ['search', 'scrape', 'openai'] },
    ],
    async (sqlite) => {
      await assert.rejects(() => runMigrations(), /k-mixed-active.*mixed-active/);
      assert.deepEqual(getScopes(sqlite, 'k-ok'), ['search', 'scrape']);
      assert.deepEqual(getScopes(sqlite, 'k-mixed-active'), ['search', 'scrape', 'openai']);
    },
  );
});

test(
  'stored API key rights migration (PostgreSQL): exact-fit, admin, active abort without writes, revoked drop+log',
  { skip: !process.env.TEST_POSTGRES_URL },
  async () => {
    const pgUrl = process.env.TEST_POSTGRES_URL!;
    const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
    const { closeDbConnections, getPgPool } = await import('../src/lib/db/client');
    const { resetMigrationsState, runMigrations } = await import('../src/lib/db/migrate');
    const { logger } = await import('../src/lib/logger');

    const prevEnv = {
      DATA_DIR: process.env.DATA_DIR,
      DB_BACKEND: process.env.DB_BACKEND,
      DATABASE_URL: process.env.DATABASE_URL,
      DB_SSL: process.env.DB_SSL,
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-key-mig-pg-'));
    process.env.DATA_DIR = dir;
    process.env.DB_BACKEND = 'postgres';
    process.env.DATABASE_URL = pgUrl;
    process.env.DB_SSL = 'disable';
    getBootstrapConfig(true);

    try {
      resetMigrationsState();
      await closeDbConnections();
      await runMigrations();
      const pool = getPgPool();

      const idOk = '00000000-0000-4000-8000-000000000001';
      const idMixedActive = '00000000-0000-4000-8000-000000000002';
      const idLive = '00000000-0000-4000-8000-000000000003';
      const idAllAdmin = '00000000-0000-4000-8000-000000000004';
      const idRevokedAdmin = '00000000-0000-4000-8000-000000000005';
      const idRevokedMixed = '00000000-0000-4000-8000-000000000006';

      await pool.query("DELETE FROM ran_migrations WHERE id = 'af_rsch_0020_api_key_rights'");
      await pool.query('DELETE FROM api_keys');
      await pool.query(
        `INSERT INTO api_keys (id, name, key_hash, key_prefix, scopes, revoked_at, tenant_id)
         VALUES
           ($1, 'pg-ok', 'h1', 'p1', '["search","scrape"]'::jsonb, NULL, 'default'),
           ($2, 'pg-mixed-active', 'h2', 'p2', '["search","scrape","openai"]'::jsonb, NULL, 'default')`,
        [idOk, idMixedActive],
      );

      resetMigrationsState();
      await assert.rejects(() => runMigrations(), (err: Error) => {
        assert.match(err.message, new RegExp(idMixedActive));
        assert.match(err.message, /pg-mixed-active/);
        assert.doesNotMatch(err.message, /\bp2\b/);
        assert.doesNotMatch(err.message, /\bh2\b/);
        assert.match(err.message, /revoke it or give it other rights, then start again/i);
        return true;
      });

      // Neither row modified on rollback
      const { rows: afterFail } = await pool.query('SELECT id::text, scopes FROM api_keys ORDER BY id');
      assert.deepEqual(afterFail.find((r) => r.id === idOk)?.scopes, ['search', 'scrape']);
      assert.deepEqual(afterFail.find((r) => r.id === idMixedActive)?.scopes, ['search', 'scrape', 'openai']);

      // Now replace with valid + revoked mixed keys and migrate
      await pool.query('DELETE FROM api_keys');
      await pool.query(
        `INSERT INTO api_keys (id, name, key_hash, key_prefix, scopes, revoked_at, tenant_id)
         VALUES
           ($1, 'pg-live', 'h3', 'p3', '["search","scrape","openai","a2a","agui","rag:read","rag:write"]'::jsonb, NULL, 'default'),
           ($2, 'pg-all-admin', 'h4', 'p4', '["search","scrape","rag:read","rag:write","openai","a2a","agui","admin"]'::jsonb, NULL, 'default'),
           ($3, 'pg-revoked-admin', 'h5', 'p5', '["admin","search"]'::jsonb, NOW(), 'default'),
           ($4, 'pg-revoked-mixed', 'h6', 'p6', '["search","scrape","openai"]'::jsonb, NOW(), 'default')`,
        [idLive, idAllAdmin, idRevokedAdmin, idRevokedMixed],
      );

      const warnSpy = vi.spyOn(logger, 'warn');
      resetMigrationsState();
      await runMigrations();

      const { rows: afterPass } = await pool.query('SELECT id::text, scopes FROM api_keys');
      assert.deepEqual(afterPass.find((r) => r.id === idLive)?.scopes.sort(), ['rsch:rag:write', 'rsch:research:run']);
      assert.deepEqual(afterPass.find((r) => r.id === idAllAdmin)?.scopes, ['rsch:admin']);
      assert.deepEqual(afterPass.find((r) => r.id === idRevokedAdmin)?.scopes, ['rsch:admin']);
      assert.deepEqual(afterPass.find((r) => r.id === idRevokedMixed)?.scopes, ['rsch:search:read']);
      assert.equal(warnSpy.mock.calls.length, 1);
    } finally {
      await closeDbConnections();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      getBootstrapConfig(true);
      resetMigrationsState();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

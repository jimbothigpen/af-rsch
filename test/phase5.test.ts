import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import 'node:http';
import { mockSafeFetchTransport } from './mockSafeFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-phase5-test-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.SCRAPER_ALLOW_INTERNAL_URLS = 'true';

function mcpRequest(
  body: unknown,
  token?: string,
  headers: Record<string, string> = {},
): Request {
  return new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test('Phase 5: API key creation, scopes, revocation, expiry, and rate limits', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();

  const {
    createApiKey,
    authenticateApiKey,
    revokeOrDeleteApiKey,
  } = await import('../src/lib/auth/apiKeys');

  const { listApiKeys } = await import('../src/lib/auth/apiKeys');
  const listed = async (actor: Parameters<typeof listApiKeys>[1], all = false) => {
    const url = `http://localhost:3000/api/keys${all ? '?all=true' : ''}`;
    const res = await listApiKeys(new Request(url), actor);
    return ((await res.json()) as { items: { id: string }[] }).items;
  };

  const alice = {
    userId: 'u-alice',
    groups: ['dev'],
    role: 'user' as const,
    oidcEnabled: true,
  };
  const bob = {
    userId: 'u-bob',
    groups: ['ops'],
    role: 'user' as const,
    oidcEnabled: true,
  };
  const admin = {
    userId: 'u-admin',
    groups: ['admins'],
    role: 'admin' as const,
    oidcEnabled: true,
  };

  // Non-admin cannot mint admin scope
  await assert.rejects(
    () => createApiKey({ name: 'bad', scopes: ['rsch:admin'] }, alice),
    /Forbidden/,
  );

  // Regular user can mint personal key with standard scopes
  const { apiKey: aliceKey, token: aliceToken } = await createApiKey(
    { name: 'alice-agent', scopes: ['rsch:rag:read', 'rsch:search:read'], rateLimitRpm: 2 },
    alice,
  );
  assert.ok(aliceToken.startsWith('af_rsch_live_'));
  assert.equal(aliceKey.keyPrefix, aliceToken.slice(0, 18));

  // Isolation: bob cannot see or revoke alice's key
  assert.equal((await listed(bob)).length, 0);
  assert.equal((await listed(alice)).length, 1);
  assert.equal((await listed(admin, true)).length, 1);
  await assert.rejects(
    () => revokeOrDeleteApiKey(aliceKey.id, bob),
    /Forbidden/,
  );

  // Valid auth + scope check
  const req1 = new Request('http://localhost/api/mcp', {
    headers: { Authorization: `Bearer ${aliceToken}` },
  });
  const ok1 = await authenticateApiKey(req1, ['rsch:rag:read']);
  assert.equal(ok1.ok, true);

  // Missing scope -> 403
  const missingScope = await authenticateApiKey(req1, ['rsch:rag:write']);
  assert.equal(missingScope.ok, false);
  if (!missingScope.ok) assert.equal(missingScope.status, 403);

  // Rate limit (rpm=2): 2nd allowed, 3rd returns 429
  const ok2 = await authenticateApiKey(req1, ['rsch:search:read']);
  assert.equal(ok2.ok, true);
  const rl3 = await authenticateApiKey(req1, ['rsch:search:read']);
  assert.equal(rl3.ok, false);
  if (!rl3.ok) {
    assert.equal(rl3.status, 429);
    assert.ok(rl3.headers?.['Retry-After']);
  }

  // Revoke immediately invalidates key -> 401
  await revokeOrDeleteApiKey(aliceKey.id, alice, false);
  const revokedRes = await authenticateApiKey(req1);
  assert.equal(revokedRes.ok, false);
  if (!revokedRes.ok) assert.equal(revokedRes.status, 401);

  // Expired key -> 401
  const { token: expToken } = await createApiKey(
    {
      name: 'expired',
      scopes: ['rsch:search:read'],
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
    },
    admin,
  );
  const expRes = await authenticateApiKey(
    new Request('http://localhost/api/mcp', {
      headers: { 'X-API-Key': expToken },
    }),
  );
  assert.equal(expRes.ok, false);
  if (!expRes.ok) assert.equal(expRes.status, 401);
});

/** Runs `body` against a fake af-keys; a fresh introspect token gives a fresh client. */
async function withAfKeys(
  name: string,
  answer: () => Response,
  body: (questions: () => number) => Promise<void>,
): Promise<void> {
  let asked = 0;
  const originalFetch = globalThis.fetch;
  process.env.AF_KEYS_URL = 'https://af-keys.example';
  process.env.AF_KEYS_INTROSPECT_TOKEN = `introspect-${name}`;
  globalThis.fetch = (async () => {
    asked += 1;
    return answer();
  }) as typeof fetch;
  try {
    await body(() => asked);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
}

const activeAnswer = (extra: Record<string, unknown> = {}) => () =>
  Response.json({
    active: true,
    subject: 'agent-central',
    serviceGrants: { 'af-rsch': ['rsch:search:read'] },
    ...extra,
  });

const keyRequest = (token: string) =>
  new Request('http://localhost/api/mcp', {
    headers: { Authorization: `Bearer ${token}` },
  });

async function insertKeyRow(
  token: string,
  row: { userId?: string; expiresAt?: string } = {},
): Promise<void> {
  const { getSqliteDb } = await import('../src/lib/db/client');
  const { apiKeys } = await import('../src/lib/db/schema.sqlite');
  const { hashApiKey } = await import('../src/lib/auth/apiKeys');
  await getSqliteDb()
    .insert(apiKeys)
    .values({
      id: `row-${token}`,
      userId: null,
      createdBy: row.userId ?? null,
      name: token,
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes: ['rsch:search:read'],
      rateLimitRpm: 60,
      expiresAt: row.expiresAt ? new Date(row.expiresAt) : null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      tenantId: 'default',
    });
}

test('API keys: two calls with a central key ask af-keys once', async () => {
  const { authenticateApiKey } = await import('../src/lib/auth/apiKeys');
  await withAfKeys('remembered', activeAnswer(), async (questions) => {
    for (let call = 0; call < 2; call += 1) {
      const res = await authenticateApiKey(keyRequest('af_live_remembered'), ['rsch:search:read']);
      assert.equal(res.ok, true);
    }
    assert.equal(questions(), 1);
  });
});

test('API keys: an expired key row refuses a central and a local key', async () => {
  const { authenticateApiKey } = await import('../src/lib/auth/apiKeys');
  const expiresAt = new Date(Date.now() - 10_000).toISOString();
  await insertKeyRow('af_live_expired', { expiresAt });
  await insertKeyRow('af_rsch_live_expired', { expiresAt });

  await withAfKeys('expired', activeAnswer(), async () => {
    for (const token of ['af_live_expired', 'af_rsch_live_expired']) {
      const res = await authenticateApiKey(keyRequest(token));
      assert.equal(res.ok, false, token);
      if (!res.ok) {
        assert.equal(res.status, 401);
        assert.equal(res.error, 'api key expired');
      }
    }
  });
});

test('API keys: a key of a deactivated local user is refused, also under another central tenant', async () => {
  const { authenticateApiKey } = await import('../src/lib/auth/apiKeys');
  const { getLocalUserStore } = await import('../src/lib/auth/local');
  const store = await getLocalUserStore();
  const user = await store!.createUser({
    username: 'gone-owner',
    passwordHash: 'not-a-real-password-hash',
    role: 'user',
    isActive: false,
  });
  await insertKeyRow('af_rsch_live_gone', { userId: user.id });
  await insertKeyRow('af_live_gone', { userId: user.id });

  await withAfKeys('gone', activeAnswer({ tenantId: 'other-tenant' }), async () => {
    for (const token of ['af_rsch_live_gone', 'af_live_gone']) {
      const res = await authenticateApiKey(keyRequest(token));
      assert.equal(res.ok, false, token);
      if (!res.ok) {
        assert.equal(res.status, 403);
        assert.equal(res.error, 'user account is disabled');
      }
    }
  });
});

test('API keys: a stored row never makes a malformed af_live_ token a local key', async () => {
  const { authenticateApiKey } = await import('../src/lib/auth/apiKeys');
  await insertKeyRow('af_live_not:central');
  await withAfKeys('malformed', activeAnswer(), async (questions) => {
    const res = await authenticateApiKey(keyRequest('af_live_not:central'));
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 401);
    assert.equal(questions(), 0);
  });
});

test('API keys: af-keys away answers 503 with Retry-After, not 401', async () => {
  const { authenticateApiKey } = await import('../src/lib/auth/apiKeys');
  const away = () => new Response('down', { status: 503, headers: { 'Retry-After': '7' } });
  await withAfKeys('away', away, async () => {
    const res = await authenticateApiKey(keyRequest('af_live_away'));
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 503);
      assert.equal(res.headers?.['Retry-After'], '7');
      assert.equal(res.fromIntrospection, true);
    }
  });
});

test('Phase 5: formatSearchSources supports full, metadata-only, and summary-only', async () => {
  const { formatSearchSources } = await import(
    '../src/lib/search/executeSearch'
  );
  const raw = [
    {
      content: 'A'.repeat(400),
      metadata: { title: 'Doc 1', url: 'https://example.com/1' },
    },
  ];

  const meta = formatSearchSources(raw, 'metadata-only');
  assert.ok(meta[0]);
  assert.equal(meta[0].title, 'Doc 1');
  assert.equal(meta[0].snippet?.length, 240);
  assert.equal(meta[0].content, undefined);

  const summary = formatSearchSources(raw, 'summary-only');
  assert.ok(summary[0]);
  assert.equal(summary[0].title, 'Doc 1');
  assert.equal(summary[0].snippet, undefined);
  assert.equal(summary[0].content, undefined);

  const full = formatSearchSources(raw, 'full');
  assert.ok(full[0]);
  assert.equal(full[0].content?.length, 400);
});

test('Phase 5: stateless Streamable HTTP /api/mcp handshake, terse tools, scope gates & round-trip', async () => {
  mockSafeFetchTransport(() => {
    return new Response(
      '<html><head><title>MCP Ingest Page</title></head><body><article><h1>MCP Ingest Page</h1><p>PostgreSQL halfvec supports 2560 dimensions cleanly.</p></article></body></html>',
      { status: 200, headers: { 'Content-Type': 'text/html' } },
    );
  });
  const testUrl = 'https://mcp-ingest.example.com/guide';

  try {
    const { saveScrapingConfig } = await import('../src/lib/scraper/config');
    await saveScrapingConfig({
      backend: 'fetch',
      crawl4aiUrl: '',
      failOpenFallback: true,
      cacheTtlSeconds: 0,
    });

    const { createApiKey } = await import('../src/lib/auth/apiKeys');
    const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
    const adminActor = { ...SYSTEM_ADMIN_ACTOR, role: 'admin' as const, oidcEnabled: true };
    const { POST } = await import('../src/app/api/mcp/route');

    // Missing key -> 401
    const unauth = await POST(
      mcpRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0' },
        },
      }),
    );
    assert.equal(unauth.status, 401);

    // Mint full-access key and read-only key
    const { token: fullToken } = await createApiKey(
      {
        name: 'mcp-full',
        scopes: ['rsch:admin', 'rsch:search:read', 'rsch:rag:write'],
        rateLimitRpm: 100,
      },
      adminActor,
    );
    const { token: readOnlyToken } = await createApiKey(
      {
        name: 'mcp-readonly',
        scopes: ['rsch:rag:read'],
        rateLimitRpm: 100,
      },
      adminActor,
    );

    // Initialize handshake
    const initRes = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0' },
          },
        },
        fullToken,
      ),
    );
    assert.equal(initRes.status, 200);
    const initJson = await initRes.json();
    assert.equal(initJson.result.serverInfo.name, 'af-rsch');

    // tools/list -> verify all 9 tools registered with terse descriptions
    const listRes = await POST(
      mcpRequest(
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        fullToken,
      ),
    );
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    const tools: { name: string; description?: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean } }[] = listJson.result.tools;
    assert.equal(tools.length, 14);
    for (const t of tools) {
      // Coupled-parameter guardrails (format/responseFormat/maxDurationSeconds/saveToCollection)
      // intentionally lengthen these descriptions; keep the cap at 100.
      assert.ok(
        t.description && t.description.length <= 100,
        `tool ${t.name} description too verbose (${t.description?.length} chars)`,
      );
    }

    const expectedAnnotations: Record<
      string,
      { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean }
    > = {
      rsch_research_search: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      rsch_web_search: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      rsch_research_status: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      rsch_research_result: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      rsch_rag_search: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      rsch_rag_list_collections: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      rsch_rag_get_document: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      rsch_rag_delete_document: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
      rsch_rag_create_collection: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      rsch_rag_store: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      rsch_rag_ingest_url: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      rsch_research_start: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      rsch_research_cancel: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      rsch_web_fetch: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    };
    assert.equal(Object.keys(expectedAnnotations).length, 14);
    for (const t of tools) {
      const expected = expectedAnnotations[t.name];
      assert.ok(expected, `unexpected tool ${t.name}`);
      assert.deepEqual(
        t.annotations,
        expected,
        `tool ${t.name} annotations mismatch`,
      );
    }

    // Scope gate: read-only key cannot call rsch_rag_store -> MCP tool error
    const forbidden = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'rsch_rag_store',
            arguments: { title: 'Blocked', markdown: 'Should fail' },
          },
        },
        readOnlyToken,
      ),
    );
    assert.equal(forbidden.status, 200);
    const forbiddenBody = await forbidden.json();
    assert.equal(forbiddenBody.result?.isError, true);
    assert.match(
      String(forbiddenBody.result?.content?.[0]?.text ?? ''),
      /Missing required scope\(s\):.*rag:write/,
    );

    // Round-trip: rsch_rag_ingest_url -> rsch_rag_store -> rsch_rag_search -> rsch_rag_get_document -> rsch_web_fetch -> rsch_rag_delete_document
    const ingestRes = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'rsch_rag_ingest_url',
            arguments: { url: testUrl, tags: ['pgvector'] },
          },
        },
        fullToken,
      ),
    );
    assert.equal(ingestRes.status, 200);
    const ingestPayload = JSON.parse(
      (await ingestRes.json()).result.content[0].text,
    );
    assert.ok(ingestPayload.id);

    const storeRes = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'rsch_rag_store',
            arguments: {
              title: 'MCP Note',
              markdown: '# MCP Note\n\nStateless Streamable HTTP scales cleanly.',
              tags: ['mcp'],
            },
          },
        },
        fullToken,
      ),
    );
    const storePayload = JSON.parse(
      (await storeRes.json()).result.content[0].text,
    );
    assert.ok(storePayload.id);

    const searchRes = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'rsch_rag_search',
            arguments: { query: 'halfvec 2560 dimensions', topK: 5 },
          },
        },
        readOnlyToken,
      ),
    );
    assert.equal(searchRes.status, 200);
    const searchPayload = JSON.parse(
      (await searchRes.json()).result.content[0].text,
    );
    assert.ok(searchPayload.hits.length >= 1);

    const getRes = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'rsch_rag_get_document',
            arguments: { id: storePayload.id },
          },
        },
        readOnlyToken,
      ),
    );
    const getPayload = JSON.parse((await getRes.json()).result.content[0].text);
    assert.equal(getPayload.title, 'MCP Note');

    const scrapeRes = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: {
            name: 'rsch_web_fetch',
            arguments: { urls: [testUrl] },
          },
        },
        fullToken,
      ),
    );
    const scrapePayload = JSON.parse(
      (await scrapeRes.json()).result.content[0].text,
    );
    assert.equal(scrapePayload.results.length, 1);

    // af_rsch_list_models is REST-only now; it must not appear in MCP tools/list.
    assert.ok(
      !tools.some((t: { name: string }) => t.name === 'af_rsch_list_models'),
      'af_rsch_list_models must not be exposed over MCP',
    );

    const delRes = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'rsch_rag_delete_document',
            arguments: { id: storePayload.id },
          },
        },
        fullToken,
      ),
    );
    const delPayload = JSON.parse((await delRes.json()).result.content[0].text);
    assert.equal(delPayload.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

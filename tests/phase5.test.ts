import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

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
    listApiKeys,
    authenticateApiKey,
    revokeOrDeleteApiKey,
  } = await import('../src/lib/auth/apiKeys');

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
    () => createApiKey({ name: 'bad', scopes: ['admin'] }, alice),
    /Forbidden/,
  );

  // Regular user can mint personal key with standard scopes
  const { apiKey: aliceKey, token: aliceToken } = await createApiKey(
    { name: 'alice-agent', scopes: ['rag:read', 'search'], rateLimitRpm: 2 },
    alice,
  );
  assert.ok(aliceToken.startsWith('af_rsch_live_'));
  assert.equal(aliceKey.keyPrefix, aliceToken.slice(0, 18));

  // Isolation: bob cannot see or revoke alice's key
  assert.equal((await listApiKeys(bob, false)).length, 0);
  assert.equal((await listApiKeys(alice, false)).length, 1);
  assert.equal((await listApiKeys(admin, true)).length, 1);
  await assert.rejects(
    () => revokeOrDeleteApiKey(aliceKey.id, bob),
    /Forbidden/,
  );

  // Valid auth + scope check
  const req1 = new Request('http://localhost/api/mcp', {
    headers: { Authorization: `Bearer ${aliceToken}` },
  });
  const ok1 = await authenticateApiKey(req1, ['rag:read']);
  assert.equal(ok1.ok, true);

  // Missing scope -> 403
  const missingScope = await authenticateApiKey(req1, ['rag:write']);
  assert.equal(missingScope.ok, false);
  if (!missingScope.ok) assert.equal(missingScope.status, 403);

  // Rate limit (rpm=2): 2nd allowed, 3rd returns 429
  const ok2 = await authenticateApiKey(req1, ['search']);
  assert.equal(ok2.ok, true);
  const rl3 = await authenticateApiKey(req1, ['search']);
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
      scopes: ['search'],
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
  assert.equal(meta[0].title, 'Doc 1');
  assert.equal(meta[0].snippet?.length, 240);
  assert.equal(meta[0].content, undefined);

  const summary = formatSearchSources(raw, 'summary-only');
  assert.equal(summary[0].title, 'Doc 1');
  assert.equal(summary[0].snippet, undefined);
  assert.equal(summary[0].content, undefined);

  const full = formatSearchSources(raw, 'full');
  assert.equal(full[0].content?.length, 400);
});

test('Phase 5: stateless Streamable HTTP /api/mcp handshake, terse tools, scope gates & round-trip', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(
      '<html><head><title>MCP Ingest Page</title></head><body><article><h1>MCP Ingest Page</h1><p>PostgreSQL halfvec supports 2560 dimensions cleanly.</p></article></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const testUrl = `http://127.0.0.1:${addr.port}/guide`;

  try {
    const { saveScrapingConfig } = await import('../src/lib/scraper/config');
    saveScrapingConfig({
      backend: 'fetch',
      crawl4aiUrl: '',
      failOpenFallback: true,
      cacheTtlSeconds: 0,
    });

    const { createApiKey } = await import('../src/lib/auth/apiKeys');
    const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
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
        scopes: ['search', 'scrape', 'rag:read', 'rag:write'],
        rateLimitRpm: 100,
      },
      SYSTEM_ADMIN_ACTOR,
    );
    const { token: readOnlyToken } = await createApiKey(
      {
        name: 'mcp-readonly',
        scopes: ['rag:read'],
        rateLimitRpm: 100,
      },
      SYSTEM_ADMIN_ACTOR,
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
    const tools: any[] = listJson.result.tools;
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
      { readOnlyHint: boolean; destructiveHint?: boolean }
    > = {
      af_rsch_search: { readOnlyHint: true },
      af_rsch_web_search: { readOnlyHint: true },
      af_rsch_deep_status: { readOnlyHint: true },
      af_rsch_deep_result: { readOnlyHint: true },
      af_rsch_rag_search: { readOnlyHint: true },
      af_rsch_rag_list_collections: { readOnlyHint: true },
      af_rsch_rag_get_document: { readOnlyHint: true },
      af_rsch_list_models: { readOnlyHint: true },
      af_rsch_rag_delete_document: {
        readOnlyHint: false,
        destructiveHint: true,
      },
      af_rsch_rag_store: { readOnlyHint: false },
      af_rsch_rag_ingest_url: { readOnlyHint: false },
      af_rsch_deep_start: { readOnlyHint: false },
      af_rsch_deep_cancel: { readOnlyHint: false },
      af_rsch_scrape: { readOnlyHint: false },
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

    // Scope gate: read-only key cannot call af_rsch_rag_store -> HTTP 403
    const forbidden = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'af_rsch_rag_store',
            arguments: { title: 'Blocked', markdown: 'Should fail' },
          },
        },
        readOnlyToken,
      ),
    );
    assert.equal(forbidden.status, 403);

    // Round-trip: af_rsch_rag_ingest_url -> af_rsch_rag_store -> af_rsch_rag_search -> af_rsch_rag_get_document -> af_rsch_scrape -> af_rsch_list_models -> af_rsch_rag_delete_document
    const ingestRes = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'af_rsch_rag_ingest_url',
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
            name: 'af_rsch_rag_store',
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
            name: 'af_rsch_rag_search',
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
            name: 'af_rsch_rag_get_document',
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
            name: 'af_rsch_scrape',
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

    const modelsRes = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'af_rsch_list_models', arguments: {} },
        },
        fullToken,
      ),
    );
    const modelsPayload = JSON.parse(
      (await modelsRes.json()).result.content[0].text,
    );
    assert.ok(Array.isArray(modelsPayload.roles));
    assert.ok(modelsPayload.roles.length >= 10);

    const delRes = await POST(
      mcpRequest(
        {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'af_rsch_rag_delete_document',
            arguments: { id: storePayload.id },
          },
        },
        fullToken,
      ),
    );
    const delPayload = JSON.parse((await delRes.json()).result.content[0].text);
    assert.equal(delPayload.ok, true);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

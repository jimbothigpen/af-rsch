import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vane-phase6-test-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.API_KEY_REQUIRED = 'true';

test('Phase 6: OpenAI /api/v1/models and resolveVirtualModel enforce scopes and expose collection models', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();

  const { createCollection, SYSTEM_ADMIN_ACTOR } = await import(
    '../src/lib/rag/service'
  );
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { GET } = await import('../src/app/api/v1/models/route');
  const { POST } = await import('../src/app/api/v1/chat/completions/route');
  const { resolveVirtualModel } = await import(
    '../src/lib/search/executeSearch'
  );

  await createCollection(
    { name: 'Infra Docs', slug: 'infra-docs', visibility: 'shared' },
    SYSTEM_ADMIN_ACTOR,
  );

  // Unauthenticated -> 401
  const unauth = await GET(new Request('http://localhost:3000/api/v1/models'));
  assert.equal(unauth.status, 401);

  // Key without openai scope -> 403
  const { token: noOpenAi } = await createApiKey(
    { name: 'no-openai', scopes: ['search'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const forbidden = await GET(
    new Request('http://localhost:3000/api/v1/models', {
      headers: { Authorization: `Bearer ${noOpenAi}` },
    }),
  );
  assert.equal(forbidden.status, 403);

  // Key with openai scope -> 200 with virtual + collection models
  const { token: openAiToken } = await createApiKey(
    { name: 'openai-ok', scopes: ['openai'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const okRes = await GET(
    new Request('http://localhost:3000/api/v1/models', {
      headers: { Authorization: `Bearer ${openAiToken}` },
    }),
  );
  assert.equal(okRes.status, 200);
  const modelsJson = await okRes.json();
  const ids: string[] = modelsJson.data.map((m: any) => m.id);
  assert.ok(ids.includes('vane-speed'));
  assert.ok(ids.includes('vane-balanced'));
  assert.ok(ids.includes('vane-quality'));
  assert.ok(ids.includes('vane-rag'));
  assert.ok(ids.includes('vane-rag:infra-docs'));

  assert.deepEqual(resolveVirtualModel('vane-rag:infra-docs'), {
    mode: 'balanced',
    sources: ['research_kb'],
    ragCollection: 'infra-docs',
  });
  assert.deepEqual(resolveVirtualModel('vane-quality'), {
    mode: 'quality',
    sources: ['web', 'academic'],
  });

  // Invalid completion body -> terse 400
  const badReq = await POST(
    new Request('http://localhost:3000/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${openAiToken}`,
      },
      body: JSON.stringify({ model: 'vane-speed', messages: [] }),
    }),
  );
  assert.equal(badReq.status, 400);
});

test('Phase 6: PipelineTraceCollector records stages, PII, reranker, and exports OTLP spans fail-open', async () => {
  const receivedPayloads: any[] = [];
  const collectorServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        receivedPayloads.push(JSON.parse(body));
      } catch {}
      res.writeHead(200);
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) =>
    collectorServer.listen(0, '127.0.0.1', resolve),
  );
  const addr = collectorServer.address() as { port: number };

  process.env.OTEL_ENABLED = 'true';
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${addr.port}`;
  process.env.OTEL_SERVICE_NAME = 'vane-test';

  try {
    const {
      PipelineTraceCollector,
      runWithPipelineTrace,
      getActivePipelineTrace,
    } = await import('../src/lib/telemetry/traceCollector');

    const collector = new PipelineTraceCollector({
      mode: 'balanced',
      sources: ['web', 'research_kb'],
    });

    const summary = await runWithPipelineTrace(collector, async () => {
      await collector.runStage('classify', { model: 'decision-local' }, async () => {
        getActivePipelineTrace()?.recordPiiRedaction(['EMAIL', 'IP_ADDRESS']);
      });
      await collector.runStage('research', { model: 'medium-local' }, async () => {
        getActivePipelineTrace()?.recordRerank(true);
        getActivePipelineTrace()?.recordScraperBackend('crawl4ai');
      });
      return collector.finish({ sourceCount: 4, outputTokensApprox: 120 });
    });

    assert.equal(summary.piiRedacted, true);
    assert.deepEqual(summary.piiEntityTypes.sort(), ['EMAIL', 'IP_ADDRESS']);
    assert.equal(summary.reranked, true);
    assert.deepEqual(summary.scraperBackends, ['crawl4ai']);
    assert.equal(summary.stages.length, 2);

    // Wait briefly for non-blocking OTLP POST
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(receivedPayloads.length >= 1);
    const spans = receivedPayloads[0].resourceSpans[0].scopeSpans[0].spans;
    assert.equal(spans.length, 3); // root + 2 stages
  } finally {
    delete process.env.OTEL_ENABLED;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    collectorServer.close();
  }
});

test('Phase 6: External MCP client CRUD, encryption, group ACL, live query, and fail-open behavior', async () => {
  const mockMcp = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const rpc = JSON.parse(body || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (rpc.method === 'initialize') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { protocolVersion: '2025-03-26', serverInfo: { name: 'mock-wiki' } },
          }),
        );
        return;
      }
      if (rpc.method === 'tools/list') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                {
                  name: 'wiki_search',
                  description: 'Search wiki pages',
                  inputSchema: {
                    type: 'object',
                    properties: { query: { type: 'string' } },
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      if (rpc.method === 'tools/call') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: `Wiki match for: ${rpc.params?.arguments?.query}`,
                },
              ],
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} }));
    });
  });
  await new Promise<void>((resolve) => mockMcp.listen(0, '127.0.0.1', resolve));
  const addr = mockMcp.address() as { port: number };
  const mockUrl = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const {
      createMcpClientServer,
      redactMcpServer,
      testExternalMcpServer,
      queryExternalMcpServers,
      deleteMcpClientServer,
    } = await import('../src/lib/mcp/client');
    const { REDACTED_SECRET } = await import('../src/lib/config/secrets');
    const { ActionRegistry } = await import(
      '../src/lib/agents/search/researcher/actions'
    );

    const goodSrv = await createMcpClientServer({
      name: 'wiki',
      url: mockUrl,
      authHeader: 'Bearer secret-wiki-token',
      allowedTools: ['wiki_search'],
      allowedGroups: ['engineering'],
      timeoutMs: 3000,
    });
    assert.equal(redactMcpServer(goodSrv).authHeader, REDACTED_SECRET);

    // Also register a dead server to verify fail-open resilience
    const deadSrv = await createMcpClientServer({
      name: 'dead-mcp',
      url: 'http://127.0.0.1:1/unreachable',
      allowedGroups: ['engineering'],
      timeoutMs: 1000,
    });

    const probe = await testExternalMcpServer(goodSrv);
    assert.equal(probe.ok, true);
    assert.equal(probe.tools?.[0]?.name, 'wiki_search');

    const engUser = {
      userId: 'u-eng',
      groups: ['engineering'],
      role: 'user' as const,
      oidcEnabled: true,
    };
    const otherUser = {
      userId: 'u-other',
      groups: ['sales'],
      role: 'user' as const,
      oidcEnabled: true,
    };

    const resEng = await queryExternalMcpServers('patroni setup', engUser);
    assert.equal(resEng.chunks.length, 1);
    assert.ok(resEng.chunks[0].content.includes('Wiki match for: patroni setup'));
    assert.equal(resEng.errors.length, 1);
    assert.equal(resEng.errors[0].server, 'dead-mcp');

    // Group ACL hides engineering MCP servers from sales user
    const resOther = await queryExternalMcpServers('patroni setup', otherUser);
    assert.equal(resOther.chunks.length, 0);

    // Researcher action registered
    assert.ok(ActionRegistry.get('external_mcp_search'));

    await deleteMcpClientServer(goodSrv.id);
    await deleteMcpClientServer(deadSrv.id);
  } finally {
    mockMcp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

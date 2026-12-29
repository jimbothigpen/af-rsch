import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

afterEach(() => {
  vi.restoreAllMocks();
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-phase6-test-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.API_KEY_REQUIRED = 'true';
process.env.APP_ENCRYPTION_KEY =
  process.env.APP_ENCRYPTION_KEY || 'test-encryption-key-for-phase6-suite';
// This suite drives the outbound MCP client against a local mock server. The
// outbound SSRF guard (H2) blocks loopback by default; the mock reaches the
// documented operator allowlist so the loopback fixture stays reachable.
process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS = '127.0.0.1';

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

  // Key without research:run scope -> 403
  const { token: noOpenAi } = await createApiKey(
    { name: 'no-openai', scopes: ['rsch:search:read'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const forbidden = await GET(
    new Request('http://localhost:3000/api/v1/models', {
      headers: { Authorization: `Bearer ${noOpenAi}` },
    }),
  );
  assert.equal(forbidden.status, 403);

  // Key with research:run scope -> 200 with virtual + collection models
  const { token: openAiToken } = await createApiKey(
    { name: 'openai-ok', scopes: ['rsch:research:run'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const okRes = await GET(
    new Request('http://localhost:3000/api/v1/models', {
      headers: { Authorization: `Bearer ${openAiToken}` },
    }),
  );
  assert.equal(okRes.status, 200);
  const modelsJson = await okRes.json();
  const ids: string[] = modelsJson.data.map((m: { id: string }) => m.id);
  assert.ok(ids.includes('af-rsch-fast'));
  assert.ok(ids.includes('af-rsch-balanced'));
  assert.ok(ids.includes('af-rsch-quality'));
  assert.ok(ids.includes('af-rsch-deep'));
  assert.ok(ids.includes('af-rsch-rag'));
  assert.ok(ids.includes('af-rsch-rag:infra-docs'));

  assert.deepEqual(resolveVirtualModel('af-rsch-speed'), {
    mode: 'fast',
    sources: ['web'],
  });
  assert.deepEqual(resolveVirtualModel('af-rsch-fast'), {
    mode: 'fast',
    sources: ['web'],
  });
  assert.deepEqual(resolveVirtualModel('af-rsch-deep'), {
    mode: 'deep',
    sources: ['web', 'academic', 'research_kb'],
  });

  assert.deepEqual(resolveVirtualModel('af-rsch-rag:infra-docs'), {
    mode: 'balanced',
    sources: ['research_kb'],
    ragCollection: 'infra-docs',
  });
  assert.deepEqual(resolveVirtualModel('af-rsch-quality'), {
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
      body: JSON.stringify({ model: 'af-rsch-speed', messages: [] }),
    }),
  );
  assert.equal(badReq.status, 400);
});

test('Phase 6: PipelineTraceCollector records stages, PII, reranker, and exports OTLP spans fail-open', async () => {
  const receivedPayloads: { resourceSpans: { scopeSpans: { spans: unknown[] }[] }[] }[] = [];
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
  process.env.OTEL_SERVICE_NAME = 'af-rsch-test';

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
      await collector.runStage(
        'classify',
        { model: 'decision-local' },
        async () => {
          getActivePipelineTrace()?.recordPiiRedaction(['EMAIL', 'IP_ADDRESS']);
        },
      );
      await collector.runStage(
        'research',
        { model: 'medium-local' },
        async () => {
          getActivePipelineTrace()?.recordRerank(true);
          getActivePipelineTrace()?.recordScraperBackend('crawl4ai');
        },
      );
      return collector.finish({ sourceCount: 4, outputTokensApprox: 120 });
    });

    assert.equal(summary.piiRedacted, true);
    assert.deepEqual(summary.piiEntityTypes.sort(), ['EMAIL', 'IP_ADDRESS']);
    assert.equal(summary.reranked, true);
    assert.deepEqual(summary.scraperBackends, ['crawl4ai']);
    assert.equal(summary.stages.length, 2);

    // Wait for non-blocking OTLP POST (poll to avoid fixed-sleep flakiness)
    const deadline = Date.now() + 2000;
    while (receivedPayloads.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(receivedPayloads.length >= 1);
    const spans = receivedPayloads[0]!.resourceSpans[0]!.scopeSpans[0]!.spans;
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
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (rpc.method === 'initialize') {
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              serverInfo: { name: 'mock-wiki', version: '1' },
            },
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
      testExternalMcpServer,
      queryExternalMcpServers,
    } = await import('../src/lib/mcp/client');
    const { ActionRegistry } = await import(
      '../src/lib/agents/search/researcher/actions'
    );

    const { addMcpServer, removeMcpServer } = await import('./addMcpServer');
    const { getMcpClientServerById } = await import('../src/lib/mcp/client');
    const wiki = await addMcpServer({
      name: 'wiki',
      url: mockUrl,
      authHeader: 'Bearer secret-wiki-token',
      allowedTools: ['wiki_search'],
      allowedGroups: ['engineering'],
      timeoutMs: 3000,
    });
    const goodSrv = (await getMcpClientServerById(wiki.id))!;

    // Also register a dead server to verify fail-open resilience
    const deadSrv = await addMcpServer({
      name: 'dead-mcp',
      url: 'http://127.0.0.1:1/unreachable',
      allowedGroups: ['engineering'],
      timeoutMs: 1000,
    });

    const probe = await testExternalMcpServer(goodSrv);
    assert.equal(probe.ok, true, probe.error);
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
    assert.ok(resEng.chunks[0]);
    assert.ok(
      resEng.chunks[0].content.includes('Wiki match for: patroni setup'),
    );
    assert.equal(resEng.errors.length, 1);
    assert.ok(resEng.errors[0]);
    assert.equal(resEng.errors[0].server, 'dead-mcp');

    // Group ACL hides engineering MCP servers from sales user
    const resOther = await queryExternalMcpServers('patroni setup', otherUser);
    assert.equal(resOther.chunks.length, 0);

    // Researcher action registered
    assert.ok(ActionRegistry.get('external_mcp_search'));

    await removeMcpServer(goodSrv.id);
    await removeMcpServer(deadSrv.id);
  } finally {
    mockMcp.close();
  }
});

test('Phase 6: native MCP preserves false, null, empty values and tool names', async () => {
  const values = {
    flag: false,
    nullable: null,
    empty: '',
    nested: [false, null, ''],
  };
  let received: unknown;
  const mockMcp = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const rpc = JSON.parse(body || '{}');
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(204).end();
        return;
      }
      let result: unknown = {};
      if (rpc.method === 'initialize') {
        result = {
          protocolVersion: '2025-03-26',
          capabilities: {},
          serverInfo: { name: 'values', version: '1' },
        };
      } else if (rpc.method === 'tools/list') {
        result = {
          tools: [
            {
              name: 'read_values',
              inputSchema: {
                type: 'object',
                properties: {
                  flag: { type: 'boolean' },
                  nullable: { type: ['string', 'null'] },
                  empty: { type: 'string' },
                  nested: { type: 'array', items: {} },
                },
              },
            },
          ],
        };
      } else if (rpc.method === 'tools/call') {
        received = rpc.params.arguments;
        result = { content: [{ type: 'text', text: JSON.stringify(values) }] };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    });
  });
  await new Promise<void>((resolve) => mockMcp.listen(0, '127.0.0.1', resolve));
  const { port } = mockMcp.address() as { port: number };
  const { buildNativeMcpTools } = await import('../src/lib/mcp/client');
  const { addMcpServer, removeMcpServer } = await import('./addMcpServer');
  const server = await addMcpServer({
    name: 'Value Server',
    url: `http://127.0.0.1:${port}/mcp`,
  });
  try {
    const toolset = await buildNativeMcpTools(
      { userId: 'values-user', groups: [], role: 'user', oidcEnabled: false },
      [server.id],
    );
    assert.deepEqual(
      toolset.tools.map((tool) => tool.name),
      ['mcp__value_server__read_values'],
    );
    const { jsonSchemaToZodObject } =
      await import('../src/lib/mcp/schemaToZod');
    assert.deepEqual(
      jsonSchemaToZodObject({
        properties: {
          value: { anyOf: [{ type: 'boolean' }, { type: 'null' }] },
        },
      }).parse({ value: null }),
      { value: null },
    );
    const result = await toolset.executeTool(
      'mcp__value_server__read_values',
      values,
    );
    assert.deepEqual(received, values);
    assert.deepEqual(JSON.parse(result.content), values);
    assert.equal(result.serverName, 'Value Server');
    assert.equal(result.remoteToolName, 'read_values');
  } finally {
    await removeMcpServer(server.id);
    mockMcp.closeAllConnections();
    await new Promise<void>((resolve) => mockMcp.close(() => resolve()));
  }
});

test('Phase 6: System-1 /v1/systemone classifier parses noul probabilities and falls back on 404', async () => {
  const { mockSafeFetchTransport } = await import('./mockSafeFetch');
  let mode: 'ok' | '404' = 'ok';
  mockSafeFetchTransport(async (req) => {
    if (req.url.endsWith('/v1/systemone') && req.method === 'POST') {
      if (mode === '404') {
        return new Response('not found', { status: 404 });
      }
      return Response.json({
        model: 'd3-mini',
        answers: {
          skipSearch: { type: 'noul', noul: 0.12 },
          personalSearch: { type: 'noul', noul: 0.05 },
          academicSearch: { type: 'noul', noul: 0.82 },
          discussionSearch: { type: 'noul', noul: 0.1 },
          showCalculationWidget: { type: 'noul', noul: 0.03 },
        },
      });
    }
    return new Response(null, { status: 404 });
  });

  const prevBase = process.env.OPENAI_BASE_URL;
  const prevRole = process.env.AF_RSCH_ROLE_CLASSIFIER;
  process.env.OPENAI_BASE_URL = 'http://systemone.test/v1';
  process.env.AF_RSCH_ROLE_CLASSIFIER = 'decision-local';

  try {
    const { saveModelRolesConfig, resetCircuitBreakers } = await import(
      '../src/lib/models/roles'
    );
    resetCircuitBreakers();
    await saveModelRolesConfig({
      decision: {
        enabled: true,
        targets: [{ modelKey: 'decision-local' }],
        failOpen: true,
      },
    });

    const { classifyWithSystemOne } = await import('../src/lib/models/systemOne');
    const out = await classifyWithSystemOne({
      query: 'Find peer-reviewed studies on looped transformers',
      chatHistory: [],
    });
    assert.ok(out);
    assert.equal(out.classification.skipSearch, false);
    assert.equal(out.classification.academicSearch, true);
    assert.equal(out.classification.showCalculationWidget, false);
    assert.equal(
      out.standaloneFollowUp,
      'Find peer-reviewed studies on looped transformers',
    );

    mode = '404';
    // 404 on /v1/systemone is unsupported (not a target failure): the circuit
    // breaker must stay closed so the classifier can fall back to chat LLM.
    const fallback = await classifyWithSystemOne({
      query: 'hello',
      chatHistory: [],
    });
    assert.equal(fallback, null);
    const { isCircuitOpen, circuitKey } = await import(
      '../src/lib/models/roles'
    );
    assert.equal(
      isCircuitOpen(circuitKey('decision', { modelKey: 'decision-local' })),
      false,
    );
  } finally {
    if (prevBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevBase;
    if (prevRole === undefined) delete process.env.AF_RSCH_ROLE_CLASSIFIER;
    else process.env.AF_RSCH_ROLE_CLASSIFIER = prevRole;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

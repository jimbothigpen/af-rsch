import { afterAll, describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mockSafeFetchTransport } from './mockSafeFetch';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-mcp-rename-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  delete process.env.AF_KEYS_URL;
  delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  return { tmpDir };
});

import ModelRegistry from '../src/lib/models/registry';
import { closeDbConnections } from '../src/lib/db/client';
import { runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';

const OLD_NAMES = [
  'web_search',
  'research_search',
  'web_fetch',
  'research_start',
  'research_status',
  'research_result',
  'research_cancel',
  'rag_search',
  'rag_store',
  'rag_ingest_url',
  'rag_list_collections',
  'rag_get_document',
  'rag_delete_document',
  'rag_create_collection',
];
const NEW_NAMES = OLD_NAMES.map((name) => `rsch_${name}`);
const BARE_OLD_NAME = new RegExp(
  `(?<![a-z_])(${OLD_NAMES.join('|')})(?![a-z_])`,
);

type Route = typeof import('../src/app/api/mcp/route');
type Key = Awaited<ReturnType<typeof import('../src/lib/auth/apiKeys').createApiKey>>;

function rpc(token: string, method: string, params: unknown) {
  return new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

describe('MCP rename: rsch_ names are listed and work', () => {
  let APISearchAgent: typeof import('../src/lib/agents/search/api').default;
  let POST: Route['POST'];
  let GET: Route['GET'];
  let DELETE: Route['DELETE'];
  let full: Key, none: Key, searchOnly: Key, scrapeOnly: Key;
  let ragReadOnly: Key, ragWriteOnly: Key, ragWriteAndScrape: Key, searchAndRagWrite: Key;
  let call: (name: string, args: Record<string, unknown>, token?: string) => Promise<{ id: string; jobId: string; results: { markdown: string }[]; report: string; deduplicated?: boolean }>;
  let callDenied: (
    name: string,
    args: Record<string, unknown>,
    token: string,
    expectedScope: string,
  ) => Promise<void>;
  const used = new Set<string>();

  afterAll(async () => {
    vi.restoreAllMocks();
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sets up the keys and the fixtures', async () => {
    await runMigrations();
    const { createApiKey } = await import('../src/lib/auth/apiKeys');
    const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
    const { saveScrapingConfig } = await import('../src/lib/scraper/config');
    ({ default: APISearchAgent } =
      await import('../src/lib/agents/search/api'));
    ({ POST, GET, DELETE } = await import('../src/app/api/mcp/route'));

    const { default: configManager } = await import('../src/lib/config');
    await configManager.updateConfig('search.searxngURL', 'http://searxng.invalid');
    await saveScrapingConfig({
      backend: 'fetch',
      crawl4aiUrl: '',
      failOpenFallback: true,
      cacheTtlSeconds: 0,
    });
    mockSafeFetchTransport((req) =>
      req.url.includes('format=json')
        ? Response.json({
            results: [
              { title: 'Hit', url: 'https://example.com/a', content: 'c' },
            ],
          })
        : new Response(
            '<html><head><title>Page</title></head><body><article><h1>Page</h1><p>Rename fixture page body.</p></article></body></html>',
            { status: 200, headers: { 'Content-Type': 'text/html' } },
          ),
    );

    const mint = (name: string, scopes: string[], userId?: string) =>
      createApiKey(
        { name, scopes, rateLimitRpm: 1000 },
        userId ? { ...SYSTEM_ADMIN_ACTOR, userId } : SYSTEM_ADMIN_ACTOR,
      );
    full = await mint('rename-full', [
      'rsch:admin',
      'rsch:search:read',
      'rsch:rag:read',
      'rsch:rag:write',
    ]);
    none = await mint('rename-none', ['rsch:config:write']);
    searchOnly = await mint('rename-search', ['rsch:search:read']);

    scrapeOnly = await mint('rename-scrape', ['rsch:search:read']);
    ragReadOnly = await mint('rename-rag-read', ['rsch:rag:read']);
    ragWriteOnly = await mint(
      'rename-rag-write',
      ['rsch:rag:write'],
      'user-rag-write',
    );
    ragWriteAndScrape = await mint('rename-rag-write-scrape', [
      'rsch:rag:write',
      'rsch:search:read',
    ]);
    searchAndRagWrite = await mint('rename-search-rag-write', [
      'rsch:search:read',
      'rsch:rag:write',
    ]);

    call = async (
      name: string,
      args: Record<string, unknown>,
      token = full.token,
    ) => {
      const res = await POST(
        rpc(token, 'tools/call', { name, arguments: args }),
      );
      assert.equal(res.status, 200, `${name}: HTTP ${res.status}`);
      const body = await res.json();
      const text = body.result.content[0].text;
      assert.ok(!body.result.isError, `${name}: ${text}`);
      used.add(name);
      return JSON.parse(text);
    };
    callDenied = async (
      name: string,
      args: Record<string, unknown>,
      token: string,
      expectedScope: string,
    ) => {
      const res = await POST(
        rpc(token, 'tools/call', { name, arguments: args }),
      );
      assert.equal(res.status, 200, `${name}: expected HTTP 200 tool error`);
      const body = await res.json();
      assert.equal(body.result?.isError, true, `${name}: expected isError`);
      assert.match(
        String(body.result?.content?.[0]?.text ?? ''),
        new RegExp(`Missing required scope\\(s\\):.*${expectedScope}`),
        name,
      );
    };
  });

    it('tools/list returns only the 14 new names', async () => {
      const res = await POST(rpc(full.token, 'tools/list', {}));
      const { tools } = (await res.json()).result;
      assert.deepEqual(
        tools.map((tool: { name: string }) => tool.name).sort(),
        [...NEW_NAMES].sort(),
      );
      for (const tool of tools) {
        assert.doesNotMatch(
          JSON.stringify([tool.description, tool.inputSchema]),
          BARE_OLD_NAME,
          tool.name,
        );
      }
    });

    it('skills name only the new tools', async () => {
      const list = await POST(rpc(full.token, 'resources/list', {}));
      const { resources } = (await list.json()).result;
      const skills = resources.filter((r: { uri: string }) =>
        /^skill:\/\/(af-rsch|rag-)/.test(r.uri),
      );
      assert.ok(skills.length >= 4);
      for (const { uri } of skills) {
        const res = await POST(rpc(full.token, 'resources/read', { uri }));
        const text = (await res.json()).result.contents[0].text;
        assert.doesNotMatch(text, BARE_OLD_NAME, uri);
      }
    });

    it('scope gates apply to every tool', async () => {
      const minimalDeniedCases: Array<[string, Record<string, unknown>, string]> = [
        ['rsch_research_search', { query: 'q' }, 'rsch:search:read'],
        ['rsch_web_search', { query: 'q' }, 'rsch:search:read'],
        ['rsch_research_start', { query: 'q' }, 'rsch:search:read'],
        ['rsch_research_status', { jobId: 'job_x' }, 'rsch:search:read'],
        ['rsch_research_result', { jobId: 'job_x' }, 'rsch:search:read'],
        ['rsch_research_cancel', { jobId: 'job_x' }, 'rsch:search:read'],
        ['rsch_web_fetch', { urls: ['https://example.com'] }, 'rsch:search:read'],
        ['rsch_rag_search', { query: 'q' }, 'rsch:rag:read'],
        ['rsch_rag_store', { title: 'T', markdown: 'M' }, 'rsch:rag:write'],
        ['rsch_rag_ingest_url', { url: 'https://example.com' }, 'rsch:rag:write'],
        ['rsch_rag_list_collections', {}, 'rsch:rag:read'],
        ['rsch_rag_get_document', { id: 'doc_x' }, 'rsch:rag:read'],
        ['rsch_rag_delete_document', { id: 'doc_x' }, 'rsch:rag:write'],
        [
          'rsch_rag_create_collection',
          { name: 'C', slug: 'c', visibility: 'shared' },
          'rsch:rag:write',
        ],
      ];
      assert.deepEqual(
        minimalDeniedCases.map(([name]) => name).sort(),
        [...NEW_NAMES].sort(),
      );
      for (const [name, args, expectedScope] of minimalDeniedCases) {
        await callDenied(name, args, none.token, expectedScope);
      }
      await callDenied(
        'rsch_rag_ingest_url',
        { url: 'https://example.com' },
        ragWriteOnly.token,
        'rsch:search:read',
      );
      await callDenied(
        'rsch_rag_ingest_url',
        { url: 'https://example.com' },
        scrapeOnly.token,
        'rsch:rag:write',
      );
      await callDenied(
        'rsch_research_search',
        { query: 'q', saveToCollection: 'general' },
        searchOnly.token,
        'rsch:rag:write',
      );
    });

    it('every tool succeeds', async () => {
      const collection = await call(
        'rsch_rag_create_collection',
        {
          name: 'Rename',
          slug: 'rename',
          visibility: 'shared',
        },
        ragWriteOnly.token,
      );
      await call('rsch_rag_list_collections', {}, ragReadOnly.token);
      const stored = await call(
        'rsch_rag_store',
        {
          title: 'Doc',
          markdown: 'Rename fixture document.',
          collection: collection.id,
        },
        ragWriteOnly.token,
      );
      await call('rsch_rag_search', { query: 'fixture' }, ragReadOnly.token);
      await call('rsch_rag_get_document', { id: stored.id }, ragReadOnly.token);
      await call('rsch_rag_delete_document', { id: stored.id }, ragWriteOnly.token);
      await call(
        'rsch_rag_ingest_url',
        {
          url: 'https://rename.example.com/a',
        },
        ragWriteAndScrape.token,
      );
      const fetched = await call(
        'rsch_web_fetch',
        {
          urls: ['https://rename.example.com/b'],
        },
        scrapeOnly.token,
      );
      assert.match(fetched.results[0]!.markdown, /Rename fixture page body/);

      await call(
        'rsch_web_search',
        {
          query: 'q',
          rerank: false,
          summarize: false,
        },
        searchOnly.token,
      );

      const providers = vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation(async () => [
          {
            id: 'mock',
            name: 'mock',
            chatModels: [{ key: 'm' }],
            embeddingModels: [{ key: 'e' }],
          },
        ] as never);
      const llm = vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation(async () => ({}) as Awaited<ReturnType<ModelRegistry['loadChatModel']>>);
      const embedding = vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation(async () => ({}) as Awaited<ReturnType<ModelRegistry['loadEmbeddingModel']>>);
      const agent = vi.spyOn(APISearchAgent.prototype, 'searchAsync').mockImplementation(async (session, input) => {
          session.emit('data', { type: 'response', data: 'Answer' });
          session.emit('end', {});
          setImmediate(() => input.config.onDigestSettled?.(null));
        });
      await call(
        'rsch_research_search',
        { query: 'q', format: 'full' },
        searchOnly.token,
      );
      await call(
        'rsch_research_search',
        { query: 'q', format: 'full', saveToCollection: collection.id },
        searchAndRagWrite.token,
      );
      agent.mockRestore();
      llm.mockRestore();
      embedding.mockRestore();
      providers.mockRestore();

      // With no models the background job fails fast; the start call succeeds.
      const noModels = vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation(async () => {
          throw new Error('models unavailable');
        });
      const started = await call(
        'rsch_research_start',
        { query: 'q' },
        searchOnly.token,
      );
      for (let i = 0; i < 200; i += 1) {
        const job = await dbRepo.getResearchJob(started.jobId);
        if (job?.status === 'failed') break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      noModels.mockRestore();
      await call('rsch_research_status', { jobId: started.jobId }, searchOnly.token);

      const now = new Date().toISOString();
      const report = 'Detailed finding [1]. '.repeat(2000);
      await dbRepo.createResearchJob({
        id: 'job_rename',
        chatId: null,
        messageId: null,
        userId: null,
        createdBy: `key:${searchOnly.apiKey.id}`,
        status: 'completed',
        effort: 'deep',
        query: 'q',
        configJson: {},
        planJson: null,
        sourceRegistryJson: [],
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      });
      await dbRepo.putResearchJobArtifact({
        id: 'art_rename_report',
        jobId: 'job_rename',
        key: 'final_report',
        kind: 'draft',
        contentText: report,
        s3Key: null,
        createdBy: 'writer',
        createdAt: now,
      });
      // Longer than the default output budget: the call must get the
      // full-report budget.
      const result = await call(
        'rsch_research_result',
        {
          jobId: 'job_rename',
          format: 'full',
        },
        searchOnly.token,
      );
      assert.equal(result.report, report);
      await call('rsch_research_cancel', { jobId: 'job_rename' }, searchOnly.token);

      assert.deepEqual([...used].sort(), [...NEW_NAMES].sort());
    });

    it('MCP_ENABLED=false disables POST, GET, and DELETE with 404', async () => {
      const prev = process.env.MCP_ENABLED;
      process.env.MCP_ENABLED = 'false';
      try {
        for (const req of [
          rpc(full.token, 'tools/list', {}),
          new Request('http://localhost:3000/api/mcp', { method: 'GET' }),
          new Request('http://localhost:3000/api/mcp', { method: 'DELETE' }),
        ]) {
          const res = await (req.method === 'POST'
            ? POST(req)
            : req.method === 'GET'
              ? GET()
              : DELETE());
          assert.equal(res.status, 404, req.method);
          assert.deepEqual(await res.json(), {
            error: 'mcp_disabled',
            message: 'MCP endpoint is disabled',
          });
        }
      } finally {
        if (prev === undefined) delete process.env.MCP_ENABLED;
        else process.env.MCP_ENABLED = prev;
      }
    });

    it('four refusals: 401 challenge, 403 kill-switch, 429 retry-after, 503 retry-after', async () => {
      const unauth = await POST(rpc('invalid-token', 'tools/list', {}));
      assert.equal(unauth.status, 401);
      assert.match(unauth.headers.get('www-authenticate') ?? '', /^Bearer\b/);

      const prevUrl = process.env.AF_KEYS_URL;
      const prevToken = process.env.AF_KEYS_INTROSPECT_TOKEN;
      process.env.AF_KEYS_URL = 'http://af-keys.invalid';
      process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret';
      try {
        const centralToken = 'af_live_refusals_test';
        let nextResponse: () => Response = () =>
          new Response('unavailable', { status: 503 });
        vi.spyOn(globalThis, 'fetch').mockImplementation(async () => nextResponse());

        nextResponse = () =>
          new Response(JSON.stringify({ active: true, kill_switch: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        const forbidden = await POST(rpc(centralToken, 'tools/list', {}));
        assert.equal(forbidden.status, 403);
        assert.equal(forbidden.headers.get('retry-after'), null);
        assert.equal((await forbidden.json()).error, 'api_key_disabled');

        const throttleToken = 'af_live_refusals_throttle';
        nextResponse = () =>
          new Response(JSON.stringify({ active: true, kill_switch: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        let throttled: Response | null = null;
        for (let i = 0; i < 65; i += 1) {
          const res = await POST(rpc(throttleToken, 'tools/list', {}));
          if (res.status === 429) {
            throttled = res;
            break;
          }
        }
        assert.ok(throttled, 'expected 429 after introspection RPM');
        assert.equal(throttled.status, 429);
        assert.ok(Number(throttled.headers.get('retry-after')) >= 1);
        assert.equal((await throttled.json()).error, 'rate_limited');

        nextResponse = () =>
          new Response('down', {
            status: 503,
            headers: { 'retry-after': '9' },
          });
        const unavailable = await POST(rpc(centralToken, 'tools/list', {}));
        assert.equal(unavailable.status, 503);
        assert.equal(unavailable.headers.get('retry-after'), '9');
        assert.equal((await unavailable.json()).error, 'auth_unavailable');
      } finally {
        if (prevUrl === undefined) delete process.env.AF_KEYS_URL;
        else process.env.AF_KEYS_URL = prevUrl;
        if (prevToken === undefined) delete process.env.AF_KEYS_INTROSPECT_TOKEN;
        else process.env.AF_KEYS_INTROSPECT_TOKEN = prevToken;
      }
    });

    it('marks rsch_rag_store idempotentHint: false because repeating without idempotencyKey can create duplicate documents', async () => {
      const listRes = await POST(rpc(full.token, 'tools/list', {}));
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      const tools = listJson.result.tools as Array<{
        name: string;
        annotations?: { idempotentHint?: boolean };
      }>;
      const ragStore = tools.find((t) => t.name === 'rsch_rag_store');
      assert.ok(ragStore, 'rsch_rag_store must be listed');
      assert.equal(ragStore.annotations?.idempotentHint, false);

      const col = await call(
        'rsch_rag_create_collection',
        { name: 'Idempotency Check', slug: 'idem-check', visibility: 'shared' },
        ragWriteOnly.token,
      );
      const [first, second] = await Promise.all([
        call(
          'rsch_rag_store',
          {
            title: 'Concurrent Note',
            markdown: 'Concurrent note without idempotencyKey.',
            collection: col.id,
          },
          ragWriteOnly.token,
        ),
        call(
          'rsch_rag_store',
          {
            title: 'Concurrent Note',
            markdown: 'Concurrent note without idempotencyKey.',
            collection: col.id,
          },
          ragWriteOnly.token,
        ),
      ]);
      assert.notEqual(first.id, second.id);

      // A later repeat runs after both writes have committed.
      const third = await call(
        'rsch_rag_store',
        {
          title: 'Concurrent Note',
          markdown: 'Concurrent note without idempotencyKey.',
          collection: col.id,
        },
        ragWriteOnly.token,
      );
      assert.equal(new Set([first.id, second.id, third.id]).size, 3);
      assert.equal(third.deduplicated, false);
    });
});

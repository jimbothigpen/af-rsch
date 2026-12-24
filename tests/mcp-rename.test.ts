import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mockSafeFetchTransport } from './mockSafeFetch';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-mcp-rename-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
delete process.env.AF_KEYS_URL;
delete process.env.AF_KEYS_INTROSPECT_TOKEN;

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
const BARE_OLD_NAME = new RegExp(`(?<![a-z_])(${OLD_NAMES.join('|')})(?![a-z_])`);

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

test('MCP rename: rsch_ names are listed, former names still work', async (t) => {
  try {
    await runMigrations();
    const { createApiKey } = await import('../src/lib/auth/apiKeys');
    const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
    const { saveScrapingConfig } = await import('../src/lib/scraper/config');
    const { default: APISearchAgent } = await import('../src/lib/agents/search/api');
    const { POST } = await import('../src/app/api/mcp/route');

    const { default: configManager } = await import('../src/lib/config');
    configManager.updateConfig('search.searxngURL', 'http://searxng.invalid');
    saveScrapingConfig({
      backend: 'fetch',
      crawl4aiUrl: '',
      failOpenFallback: true,
      cacheTtlSeconds: 0,
    });
    mockSafeFetchTransport(t, (req) =>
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

    const mint = (name: string, scopes: any[]) =>
      createApiKey({ name, scopes, rateLimitRpm: 1000 }, SYSTEM_ADMIN_ACTOR);
    const full = await mint('rename-full', [
      'admin',
      'search',
      'scrape',
      'rag:read',
      'rag:write',
    ]);
    const none = await mint('rename-none', ['agui']);
    const searchOnly = await mint('rename-search', ['search']);

    const used = new Set<string>();
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await POST(
        rpc(full.token, 'tools/call', { name, arguments: args }),
      );
      assert.equal(res.status, 200, `${name}: HTTP ${res.status}`);
      const body = await res.json();
      const text = body.result.content[0].text;
      assert.ok(!body.result.isError, `${name}: ${text}`);
      used.add(name);
      return JSON.parse(text);
    };

    await t.test('tools/list returns only the 14 new names', async () => {
      const res = await POST(rpc(full.token, 'tools/list', {}));
      const { tools } = (await res.json()).result;
      assert.deepEqual(
        tools.map((tool: any) => tool.name).sort(),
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

    await t.test('skills name only the new tools', async () => {
      const list = await POST(rpc(full.token, 'resources/list', {}));
      const { resources } = (await list.json()).result;
      const skills = resources.filter((r: any) =>
        /^skill:\/\/(af-rsch|rag-)/.test(r.uri),
      );
      assert.ok(skills.length >= 4);
      for (const { uri } of skills) {
        const res = await POST(rpc(full.token, 'resources/read', { uri }));
        const text = (await res.json()).result.contents[0].text;
        assert.doesNotMatch(text, BARE_OLD_NAME, uri);
      }
    });

    await t.test('scope gates apply to former and new names', async () => {
      for (const name of [...OLD_NAMES, ...NEW_NAMES]) {
        const res = await POST(
          rpc(none.token, 'tools/call', { name, arguments: {} }),
        );
        assert.equal(res.status, 403, name);
      }
      for (const name of ['research_search', 'rsch_research_search']) {
        const res = await POST(
          rpc(searchOnly.token, 'tools/call', {
            name,
            arguments: { query: 'q', saveToCollection: 'general' },
          }),
        );
        assert.equal(res.status, 403, name);
        assert.deepEqual(await res.json(), {
          error: 'missing scope: rag:write',
        });
      }
    });

    await t.test('every former name still succeeds', async () => {
      const collection = await call('rag_create_collection', {
        name: 'Rename',
        slug: 'rename',
        visibility: 'shared',
      });
      await call('rag_list_collections', {});
      const stored = await call('rag_store', {
        title: 'Doc',
        markdown: 'Rename fixture document.',
        collection: collection.id,
      });
      await call('rag_search', { query: 'fixture' });
      await call('rag_get_document', { id: stored.id });
      await call('rag_delete_document', { id: stored.id });
      await call('rag_ingest_url', { url: 'https://rename.example.com/a' });
      const fetched = await call('web_fetch', {
        urls: ['https://rename.example.com/b'],
      });
      assert.match(fetched.results[0].markdown, /Rename fixture page body/);

      await call('web_search', {
        query: 'q',
        rerank: false,
        summarize: false,
      });

      const providers = t.mock.method(
        ModelRegistry.prototype,
        'getActiveProviders',
        async () => [
          {
            id: 'mock',
            name: 'mock',
            chatModels: [{ key: 'm' }],
            embeddingModels: [{ key: 'e' }],
          },
        ],
      );
      const llm = t.mock.method(
        ModelRegistry.prototype,
        'loadChatModel',
        async () => ({}) as any,
      );
      const embedding = t.mock.method(
        ModelRegistry.prototype,
        'loadEmbeddingModel',
        async () => ({}) as any,
      );
      const agent = t.mock.method(
        APISearchAgent.prototype,
        'searchAsync',
        async (session: any, input: any) => {
          session.emit('data', { type: 'response', data: 'Answer' });
          session.emit('end', {});
          setImmediate(() => input.config.onDigestSettled?.(null));
        },
      );
      await call('research_search', { query: 'q', format: 'full' });
      agent.mock.restore();
      llm.mock.restore();
      embedding.mock.restore();
      providers.mock.restore();

      // With no models the background job fails fast; the start call succeeds.
      const noModels = t.mock.method(
        ModelRegistry.prototype,
        'getActiveProviders',
        async () => {
          throw new Error('models unavailable');
        },
      );
      const started = await call('research_start', { query: 'q' });
      for (let i = 0; i < 200; i += 1) {
        const job = await dbRepo.getResearchJob(started.jobId);
        if (job?.status === 'failed') break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      noModels.mock.restore();
      await call('research_status', { jobId: started.jobId });

      const now = new Date().toISOString();
      const report = 'Detailed finding [1]. '.repeat(2000);
      await dbRepo.createResearchJob({
        id: 'job_rename',
        chatId: 'async_job_rename',
        messageId: 'msg_job_rename',
        userId: `key:${full.apiKey.id}`,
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
      // Longer than the default output budget: the former name must get the
      // full-report budget too.
      const result = await call('research_result', {
        jobId: 'job_rename',
        format: 'full',
      });
      assert.equal(result.report, report);
      await call('research_cancel', { jobId: 'job_rename' });

      assert.deepEqual([...used].sort(), [...OLD_NAMES].sort());
    });
  } finally {
    await closeDbConnections();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

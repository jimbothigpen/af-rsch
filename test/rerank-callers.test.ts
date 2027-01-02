import type BaseLLM from '../src/lib/models/base/llm';
import type { ClassifierInput, ResearcherInput } from '../src/lib/agents/search/types';
import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-rerank-callers-'));
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  delete process.env.AF_RSCH_RERANK_MAX_DOCS;
});

import configManager from '../src/lib/config';
import { rerankItems } from '../src/lib/models/reranker';
import { resetCircuitBreakers } from '../src/lib/models/roles';
import { extractExcerpts } from '../src/lib/mcp/excerpts';
import { runWebLookup } from '../src/lib/search/webLookup';
import BaseEmbedding from '../src/lib/models/base/embedding';
import SessionManager from '../src/lib/session';
import { mockSafeFetchTransport } from './mockSafeFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

/** More documents than the default limit of 16. */
const NAMES = Array.from({ length: 20 }, (_, i) => `doc${String(i + 1).padStart(2, '0')}`);

/**
 * A reranker that reverses whatever it is sent, with negative scores (raw
 * logits), so an unscored document given 0 must not outrank a scored one.
 */
function configure() {
  resetCircuitBreakers();
  onTestFinished(resetCircuitBreakers);
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) => {
    if (key === 'modelRoles') {
      return { reranker: { enabled: true, targets: [{ providerId: 'rr', modelKey: 'rr' }] } };
    }
    if (key === 'modelProviders') {
      return [{ id: 'rr', type: 'openai', config: { baseURL: 'http://rr.test/v1' } }];
    }
    if (key === 'search.searxngURL') return 'http://searxng.test';
    return fallback;
  });
  // Skip llama-server slot probing.
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 404 }));
  const sent: number[] = [];
  mockSafeFetchTransport((req) => {
    if (req.url.startsWith('http://searxng.test/')) {
      return Response.json({
        results: NAMES.map((d) => ({ title: d, url: `https://example.com/${d}`, content: d })),
      });
    }
    const { documents, top_n } = JSON.parse(req.body);
    sent.push(documents.length);
    const results = documents
      .map((_: string, index: number) => ({ index, score: index - 100 }))
      .reverse()
      .slice(0, top_n ?? documents.length);
    return Response.json({ results });
  });
  return sent;
}

/** The 16 scored documents reversed, then the unscored ones in their old order. */
const scoredThenUnscored = <T>(items: T[]) => [
  ...items.slice(0, 16).reverse(),
  ...items.slice(16),
];

test('rerankItems returns unscored items after the scored ones, then applies topN', async () => {
  const sent = configure();

  const all = await rerankItems('q', NAMES, (d) => d);
  const top = await rerankItems('q', NAMES, (d) => d, 17);

  assert.deepEqual(all, { items: scoredThenUnscored(NAMES), reranked: true });
  assert.deepEqual(top.items, scoredThenUnscored(NAMES).slice(0, 17));
  assert.deepEqual(sent, [16, 16]);
});

test('web search keeps results beyond the document limit', async () => {
  configure();

  const out = await runWebLookup({
    query: 'q',
    limit: 20,
    summarize: false,
    searchFn: async () => ({
      results: NAMES.map((d) => ({ title: d, url: `https://example.com/${d}`, content: d })),
    }),
  });

  assert.deepEqual(out.results.map((r) => r.title), scoredThenUnscored(NAMES));
  assert.deepEqual(out.results.map((r) => r.rank), NAMES.map((_, i) => i + 1));
});

test('research keeps findings beyond the document limit', async () => {
  const { default: Researcher } = await import('../src/lib/agents/search/researcher');
  const { ActionRegistry } = await import('../src/lib/agents/search/researcher/actions');
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  configure();
  vi.spyOn(ActionRegistry, 'executeAll').mockImplementation(async () => [
    {
      type: 'search_results' as const,
      results: NAMES.map((d) => ({ content: d, metadata: { title: d, url: `https://example.com/${d}` } })),
    },
  ]);
  let turn = 0;
  const llm = {
    async *streamText() {
      const name = turn++ === 0 ? 'web_search' : 'done';
      yield { contentChunk: '', toolCallChunk: [{ id: `${turn}`, name, arguments: {} }] };
    },
  };

  const out = await new Researcher().research(SessionManager.createSession(), {
    chatHistory: [],
    followUp: 'q',
    classification: {
      classification: { skipSearch: false },
      standaloneFollowUp: 'q',
    },
    config: { llm, sources: ['web'], mode: 'speed', fileIds: [] },
  } as unknown as ResearcherInput);

  assert.deepEqual(
    out.searchFindings.map((r) => r.metadata.title),
    scoredThenUnscored(NAMES),
  );
});

class MockEmbedding extends BaseEmbedding<Record<string, unknown>> {
  async embedText(texts: string[]): Promise<number[][]> {
    return texts.map(() => [1]);
  }
  async embedChunks(chunks: unknown[]): Promise<number[][]> {
    return chunks.map(() => [1]);
  }
}

test('research web search returns up to 20 results, scored or not', async () => {
  const { executeSearch } = await import(
    '../src/lib/agents/search/researcher/actions/search/baseSearch'
  );
  const sent = configure();
  const block = { id: 'b', type: 'research' as const, data: { subSteps: [] } };
  const embedding = new MockEmbedding({});
  // No embeddings: keep every result, in search order.
  vi.spyOn(embedding, 'embedText').mockImplementation(async () => {
    throw new Error('no embeddings');
  });

  const out = await executeSearch({
    queries: ['q'],
    mode: 'speed',
    researchBlock: block,
    session: { updateBlock: () => {} } as unknown as SessionManager,
    llm: {} as BaseLLM<Record<string, unknown>>,
    embedding,
  });

  assert.deepEqual(sent, [16]);
  assert.deepEqual(out.map((r) => r.metadata.title), scoredThenUnscored(NAMES));
});

test('RAG search returns up to topK hits beyond the document limit', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { searchRag, upsertNote, SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  for (const name of NAMES) {
    await upsertNote({ title: name, markdown: `quantum ${name}` }, SYSTEM_ADMIN_ACTOR);
  }
  const sent = configure();

  const out = await searchRag(
    { query: 'quantum', topK: 20, overrideEmbedding: new MockEmbedding({}) },
    SYSTEM_ADMIN_ACTOR,
  );

  assert.deepEqual(sent, [16]);
  assert.equal(out.reranked, true);
  assert.equal(new Set(out.hits.map((h) => h.title)).size, 20);
});

const PAGE = NAMES.map((n) => `# ${n}\n\nSection text for ${n}.`).join('\n\n');
const headings = (e: { headingPath: string }[]) => e.map((x) => x.headingPath);

test('page excerpts prefer scored chunks over unscored ones', async () => {
  const sent = configure();

  const { excerpts } = await extractExcerpts(PAGE, 'section');

  assert.deepEqual(sent, [16]);
  // The best 8 of the 16 scored chunks, listed in page order.
  assert.deepEqual(headings(excerpts), NAMES.slice(8, 16));
  assert.ok(excerpts.every((e) => e.score < 0));
});

test('page excerpts fill free places with unscored chunks in page order, score 0', async () => {
  process.env.AF_RSCH_RERANK_MAX_DOCS = '4';
  onTestFinished(() => {
    delete process.env.AF_RSCH_RERANK_MAX_DOCS;
  });
  configure();

  const { excerpts } = await extractExcerpts(PAGE, 'section');

  assert.deepEqual(headings(excerpts), NAMES.slice(0, 8));
  assert.deepEqual(excerpts.map((e) => e.score), [-100, -99, -98, -97, 0, 0, 0, 0]);
});

/** A configured decision role whose model cannot be reached. */
function decisionModelAway() {
  resetCircuitBreakers();
  onTestFinished(resetCircuitBreakers);
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) => {
    if (key === 'modelRoles') {
      return { decision: { enabled: true, targets: [{ providerId: 'd', modelKey: 'd' }] } };
    }
    if (key === 'modelProviders') {
      return [{ id: 'd', type: 'openai', config: { baseURL: 'http://decision.test/v1' } }];
    }
    return fallback;
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 404 }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const urls: string[] = [];
  mockSafeFetchTransport((req) => {
    urls.push(req.url);
    if (req.url.endsWith('/systemone')) throw new Error('connection refused');
    return new Response('', { status: 503 });
  });
  return urls;
}

test('decision model away: classification is the one of the chat model', async () => {
  const { classify } = await import('../src/lib/agents/search/classifier');
  const urls = decisionModelAway();
  const byChatModel = {
    classification: { skipSearch: false },
    standaloneFollowUp: 'q',
  };

  const out = await classify({
    query: 'q',
    chatHistory: [],
    llm: { generateObject: async () => byChatModel },
  } as unknown as ClassifierInput);

  assert.deepEqual(out, byChatModel);
  assert.deepEqual(urls, ['http://decision.test/v1/systemone']);
});

test('decision model away: the role test reports HTTP 404 from fetch', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { POST } = await import('../src/app/api/model-roles/test/route');
  const { NextRequest } = await import('next/server');
  // The route loads the saved settings first, so the provider has to be saved.
  await configManager.hydrateFromDatabase(true);
  await configManager.providerSettings!.setDocument('models.providers', {
    providers: [{ id: 'd', name: 'd', type: 'openai', config: { baseURL: 'http://decision.test/v1' } }],
  });
  decisionModelAway();
  // No sign-in in this test.
  const before = { AUTH_MODE: process.env.AUTH_MODE, HOSTNAME: process.env.HOSTNAME };
  Object.assign(process.env, { AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1' });
  onTestFinished(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const res = await POST(
    new NextRequest('http://localhost/api/model-roles/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'decision' }),
    }),
  );
  const { latencyMs, ...reply } = await res.json();

  assert.equal(typeof latencyMs, 'number');
  assert.deepEqual(reply, { ok: false, error: 'The model server answered HTTP 404' });
});

test('the decision model is called in one place', () => {
  const callers = (fs.readdirSync('src', { recursive: true }) as string[])
    .filter((file) => /\.tsx?$/.test(file))
    .filter((file) =>
      /\b(askSystemOne|decideSystemOne|new SystemOneClient)\b/.test(
        fs.readFileSync(path.join('src', file), 'utf8'),
      ),
    );

  assert.deepEqual(callers, [path.join('lib', 'models', 'systemOne.ts')]);
});

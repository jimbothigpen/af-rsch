import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-rerank-budget-'));
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

import { RerankerClient } from '@agent-fabric/models';
import configManager from '../src/lib/config';
import { logger } from '../src/lib/logger';
import {
  DEFAULT_RERANK_BUDGET_MS,
  DEFAULT_RERANK_TOTAL_MS,
  rerankDocuments,
  rerankItems,
} from '../src/lib/models/reranker';
import { resetCircuitBreakers } from '../src/lib/models/roles';
import { runWebLookup } from '../src/lib/search/webLookup';
import BaseLLM from '../src/lib/models/base/llm';
import BaseEmbedding from '../src/lib/models/base/embedding';
import ModelRegistry from '../src/lib/models/registry';
import { mockSafeFetchTransport, type MockHttpRequest } from './mockSafeFetch';

const DOCS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];

/** Never-answering requests leave no live handle, so hold the event loop open. */
const hang = () => new Promise<Response>(() => {});

type Target = { providerId: string; modelKey: string; timeoutMs?: number };

function setEnv(t: TestContext, env: Record<string, string>) {
  for (const [name, value] of Object.entries(env)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
}

function configure(
  t: TestContext,
  opts: { timeoutMs?: number; targets?: number; enabled?: boolean } = {},
) {
  resetCircuitBreakers();
  t.after(resetCircuitBreakers);
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const targets: Target[] = Array.from({ length: opts.targets ?? 2 }, (_, i) => ({
    providerId: `rr-${i}`,
    modelKey: `rr-${i}`,
    timeoutMs: opts.timeoutMs,
  }));
  t.mock.method(configManager, 'getConfig', (key: string, fallback?: unknown) => {
    if (key === 'modelRoles') {
      return { reranker: { enabled: opts.enabled ?? true, targets } };
    }
    if (key === 'modelProviders') {
      return targets.map((target) => ({
        id: target.providerId,
        type: 'openai',
        config: { baseURL: `http://${target.providerId}.test/v1` },
      }));
    }
    return fallback;
  });
  // Skip llama-server slot probing.
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
}

const rerankCalls = (calls: MockHttpRequest[]) =>
  calls.filter((c) => c.url.endsWith('/rerank'));

/** The per-request limit of every core client that is asked. */
function budgets(t: TestContext) {
  const seen: number[] = [];
  const original = RerankerClient.prototype.rerank;
  t.mock.method(RerankerClient.prototype, 'rerank', function (this: any, ...args: any[]) {
    seen.push(this.targets[0].budgetMs);
    return original.apply(this, args as Parameters<typeof original>);
  });
  return seen;
}

test('two targets that never answer return within the budget with the original order', async (t) => {
  configure(t, { timeoutMs: 5000 });
  setEnv(t, { AF_RSCH_RERANK_BUDGET_MS: '300' });
  mockSafeFetchTransport(t, hang);

  const started = Date.now();
  const out = await rerankItems('q', DOCS, (d) => d);

  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  assert.deepEqual(out, { items: DOCS, reranked: false, reason: 'timeout' });
});

test('each attempt gets the smaller of the per-target cap and the budget, from its own start', async (t) => {
  configure(t, { timeoutMs: 200 });
  setEnv(t, { AF_RSCH_RERANK_BUDGET_MS: '300' });
  const calls = mockSafeFetchTransport(t, hang);
  const limits = budgets(t);
  t.mock.method(console, 'warn', () => {});

  const out = await rerankItems('q', DOCS, (d) => d);

  assert.equal(out.reason, 'timeout');
  assert.equal(rerankCalls(calls).length, 2);
  assert.deepEqual(limits, [200, 200]);
});

test('failed targets open the breaker: no request and no warning on the next call', async (t) => {
  configure(t, { timeoutMs: 50 });
  setEnv(t, { AF_RSCH_RERANK_BUDGET_MS: '500' });
  const calls = mockSafeFetchTransport(t, hang);
  const consoleWarn = t.mock.method(console, 'warn', () => {});
  const warn = t.mock.method(logger, 'warn', () => {});

  await rerankItems('q', DOCS, (d) => d);
  assert.equal(consoleWarn.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 2);
  const second = await rerankItems('q', DOCS, (d) => d);

  assert.deepEqual(second, { items: DOCS, reranked: false, reason: 'circuit_open' });
  assert.equal(rerankCalls(calls).length, 2);
  assert.equal(warn.mock.callCount(), 2);
});

test('a failure that is not a timeout reports failed, then circuit_open once nothing is tried', async (t) => {
  configure(t, { targets: 1 });
  const calls = mockSafeFetchTransport(t, () => new Response('boom', { status: 500 }));
  t.mock.method(console, 'warn', () => {});

  const first = await rerankItems('q', DOCS, (d) => d);
  const second = await rerankItems('q', DOCS, (d) => d);

  assert.deepEqual(first, { items: DOCS, reranked: false, reason: 'failed' });
  assert.deepEqual(second, { items: DOCS, reranked: false, reason: 'circuit_open' });
  assert.equal(rerankCalls(calls).length, 1);
});

test('the defaults are 20000 ms per target and 45000 ms per call', () => {
  assert.equal(DEFAULT_RERANK_BUDGET_MS, 20_000);
  assert.equal(DEFAULT_RERANK_TOTAL_MS, 45_000);
});

test('a disabled reranker reports no_targets', async (t) => {
  configure(t, { enabled: false });

  assert.deepEqual(await rerankItems('q', DOCS, (d) => d), {
    items: DOCS,
    reranked: false,
    reason: 'no_targets',
  });
});

test('document and character limits come from settings', async (t) => {
  configure(t, { targets: 1 });
  setEnv(t, { AF_RSCH_RERANK_MAX_DOCS: '4', AF_RSCH_RERANK_MAX_DOC_CHARS: '3' });
  const calls = mockSafeFetchTransport(t, () =>
    Response.json({ results: [{ index: 1, score: 1 }] }),
  );

  await rerankDocuments('q', DOCS);

  const [sent] = rerankCalls(calls);
  assert.ok(sent);
  assert.deepEqual(JSON.parse(sent.body).documents, ['alp', 'bet', 'gam', 'del']);
});

const searchFn = async () => ({
  results: DOCS.map((d) => ({ title: d, url: `https://example.com/${d}`, content: d })),
});

test('web search says why no rerank happened', async (t) => {
  configure(t, { timeoutMs: 5000 });
  setEnv(t, { AF_RSCH_RERANK_BUDGET_MS: '200' });
  mockSafeFetchTransport(t, hang);
  t.mock.method(console, 'warn', () => {});

  const out = await runWebLookup({ query: 'q', summarize: false, searchFn });

  assert.equal(out.reranked, false);
  assert.equal(out.reason, 'timeout');
  assert.deepEqual(out.results.map((r) => r.title), DOCS);
});

test('a document limit below the result limit does not shorten web search results', async (t) => {
  configure(t, { targets: 1 });
  setEnv(t, { AF_RSCH_RERANK_MAX_DOCS: '4' });
  mockSafeFetchTransport(t, () =>
    Response.json({ results: [3, 2, 1, 0].map((index) => ({ index, score: index })) }),
  );

  const out = await runWebLookup({ query: 'q', summarize: false, searchFn });

  assert.equal(out.reranked, true);
  assert.equal('reason' in out, false);
  assert.deepEqual(out.results.map((r) => r.title), ['delta', 'gamma', 'beta', 'alpha', 'epsilon']);
});

class MockLLM extends BaseLLM<any> {
  constructor() {
    super({});
  }
  async generateObject(): Promise<any> {
    return {
      classification: {
        skipSearch: false,
        personalSearch: false,
        academicSearch: false,
        discussionSearch: false,
        showCalculationWidget: false,
      },
      standaloneFollowUp: 'q',
    };
  }
  async *streamText(): AsyncGenerator<any> {
    yield { contentChunk: 'answer', toolCallChunk: [], done: true };
  }
  async generateText(): Promise<any> {
    return { content: 'answer', toolCalls: [], additionalInfo: {} };
  }
  async *streamObject(): AsyncGenerator<any> {
    throw new Error('not used');
  }
}

class MockEmbedding extends BaseEmbedding<any> {
  async embedText(): Promise<number[][]> {
    return [[0.1]];
  }
  async embedChunks(): Promise<number[][]> {
    return [[0.1]];
  }
}

test('research search says why no rerank happened', async (t) => {
  const { executeSearch } = await import('../src/lib/search/executeSearch');
  const { default: Researcher } = await import('../src/lib/agents/search/researcher');
  configure(t, { enabled: false });
  t.mock.method(ModelRegistry.prototype, 'loadChatModel', async () => new MockLLM());
  t.mock.method(ModelRegistry.prototype, 'loadEmbeddingModel', async () => new MockEmbedding({}));
  t.mock.method(Researcher.prototype, 'research', async () => {
    const { items } = await rerankItems('q', DOCS, (d) => d);
    return {
      findings: [],
      searchFindings: items.map((d) => ({ content: d, metadata: { title: d, url: `https://example.com/${d}` } })),
    };
  });

  const input = {
    query: 'q',
    sources: ['web' as const],
    mode: 'fast' as const,
    chatModel: { providerId: 'mock', key: 'm' },
    embeddingModel: { providerId: 'mock', key: 'e' },
  };
  for (const format of [{ format: 'full' as const }, { format: 'brief' as const }, { responseFormat: 'metadata-only' as const }]) {
    const out = await executeSearch({ ...input, ...format });
    assert.equal(out.reranked, false);
    assert.equal(out.reason, 'no_targets');
  }
});

import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';

import { RerankerClient } from '@agent-fabric/models';

import configManager from '../src/lib/config';
import { rerankDocuments, rerankItems } from '../src/lib/models/reranker';
import { resetCircuitBreakers } from '../src/lib/models/roles';
import { mockSafeFetchTransport } from './mockSafeFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

/** The per-request limit of every core client that is asked. */
function budgets() {
  const seen: number[] = [];
  const original = RerankerClient.prototype.rerank;
  vi.spyOn(RerankerClient.prototype, 'rerank').mockImplementation(function (this: RerankerClient, ...args: Parameters<typeof original>) {
    seen.push((this as unknown as { targets: { budgetMs: number; maxConcurrent: number }[] }).targets[0]!.budgetMs);
    return original.apply(this, args as Parameters<typeof original>);
  });
  return seen;
}

function configureReranker(timeoutMs?: number) {
  // A budget above every per-target cap, so these tests observe the cap.
  const budget = process.env.AF_RSCH_RERANK_BUDGET_MS;
  process.env.AF_RSCH_RERANK_BUDGET_MS = '60000';
  onTestFinished(() => {
    if (budget === undefined) delete process.env.AF_RSCH_RERANK_BUDGET_MS;
    else process.env.AF_RSCH_RERANK_BUDGET_MS = budget;
  });
  resetCircuitBreakers();
  onTestFinished(resetCircuitBreakers);
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) => {
    if (key === 'modelRoles') {
      return {
        reranker: {
          enabled: true,
          targets: [{ providerId: 'reranker-test', modelKey: 'reranker-test', timeoutMs }],
        },
      };
    }
    if (key === 'modelProviders') {
      return [{ id: 'reranker-test', type: 'openai', config: { baseURL: 'http://reranker.test/v1' } }];
    }
    return fallback;
  });
}

for (const count of [0, 1, 2, 3]) {
  test(`rerankDocuments skips ${count} documents before configuration or network access`, async () => {
    const config = vi.spyOn(configManager, 'getConfig').mockImplementation(() => {
      throw new Error('Configuration must not be read');
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('Network must not be accessed');
    });

    assert.equal(await rerankDocuments('query', Array(count).fill('document')), null);
    assert.equal(config.mock.calls.length, 0);
    assert.equal(fetchMock.mock.calls.length, 0);
  });
}

test('rerankDocuments caps requests at 16 documents and 450 characters with a 35000 ms default timeout', async () => {
  configureReranker();
  const documents = Array.from({ length: 24 }, (_, i) => `${i}:`.padEnd(700, 'x'));
  documents[0] = 'short';
  documents[1] = 'y'.repeat(450);
  const limits = budgets();
  const calls = mockSafeFetchTransport(async (req) => {
    assert.equal(req.url, 'http://reranker.test/v1/rerank');
    assert.equal(req.method, 'POST');
    assert.deepEqual(JSON.parse(req.body), {
      model: 'reranker-test',
      query: 'query',
      documents: documents.slice(0, 16).map((document) => document.slice(0, 450)),
      top_n: 16,
    });
    return Response.json({ results: [{ index: 15, relevance_score: 0.9 }, { index: 0, relevance_score: 0.5 }] });
  });

  assert.deepEqual(await rerankDocuments('query', documents, 20), [
    { index: 15, score: 0.9 },
    { index: 0, score: 0.5 },
  ]);
  assert.equal(calls.length, 1);
  assert.deepEqual(limits, [35000]);
});

test('rerankDocuments reranks four documents and preserves target timeout overrides', async () => {
  configureReranker(42000);
  const limits = budgets();
  const calls = mockSafeFetchTransport(async () =>
    Response.json({ results: [{ index: 3, score: 0.9 }, { index: 1, score: 0.5 }] }),
  );
  const items = ['alpha', 'beta', 'gamma', 'delta'];

  assert.deepEqual(await rerankItems('query', items, (item) => item, 2), {
    items: ['delta', 'beta'],
    reranked: true,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(limits, [42000]);
});

test('rerankItems preserves original ordering and topN when three documents skip reranking', async () => {
  configureReranker();
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('Network must not be accessed');
  });

  assert.deepEqual(await rerankItems('query', ['alpha', 'beta', 'gamma'], (item) => item, 2), {
    items: ['alpha', 'beta'],
    reranked: false,
  });
  assert.equal(fetchMock.mock.calls.length, 0);
});

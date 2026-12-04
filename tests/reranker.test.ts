import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';

import configManager from '../src/lib/config';
import { rerankDocuments, rerankItems } from '../src/lib/models/reranker';
import { resetCircuitBreakers } from '../src/lib/models/roles';

function configureReranker(t: TestContext, timeoutMs?: number) {
  resetCircuitBreakers();
  t.after(resetCircuitBreakers);
  t.mock.method(configManager, 'getConfig', (key: string, fallback?: unknown) => {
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
  test(`rerankDocuments skips ${count} documents before configuration or network access`, async (t) => {
    const config = t.mock.method(configManager, 'getConfig', () => {
      throw new Error('Configuration must not be read');
    });
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('Network must not be accessed');
    });

    assert.equal(await rerankDocuments('query', Array(count).fill('document')), null);
    assert.equal(config.mock.callCount(), 0);
    assert.equal(fetchMock.mock.callCount(), 0);
  });
}

test('rerankDocuments caps requests at 16 documents and 450 characters with a 35000 ms default timeout', async (t) => {
  configureReranker(t);
  const documents = Array.from({ length: 24 }, (_, i) => `${i}:`.padEnd(700, 'x'));
  documents[0] = 'short';
  documents[1] = 'y'.repeat(450);
  const signal = new AbortController().signal;
  const timeout = t.mock.method(AbortSignal, 'timeout', () => signal);
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(url, 'http://reranker.test/v1/rerank');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.signal, signal);
    assert.deepEqual(JSON.parse(String(init?.body)), {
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
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[35000]]);
});

test('rerankDocuments reranks four documents and preserves target timeout overrides', async (t) => {
  configureReranker(t, 42000);
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ data: [{ index: 3, score: 0.9 }, { index: 1, score: 0.5 }] }),
  );
  const items = ['alpha', 'beta', 'gamma', 'delta'];

  assert.deepEqual(await rerankItems('query', items, (item) => item, 2), {
    items: ['delta', 'beta'],
    reranked: true,
  });
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments), [[42000]]);
});

test('rerankItems preserves original ordering and topN when three documents skip reranking', async (t) => {
  configureReranker(t);
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Network must not be accessed');
  });

  assert.deepEqual(await rerankItems('query', ['alpha', 'beta', 'gamma'], (item) => item, 2), {
    items: ['alpha', 'beta'],
    reranked: false,
  });
  assert.equal(fetchMock.mock.callCount(), 0);
});

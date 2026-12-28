import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';

import configManager from '../src/lib/config';
import { rerankWithStatus } from '../src/lib/models/reranker';
import { resetCircuitBreakers } from '../src/lib/models/roles';
import { mockSafeFetchTransport } from './mockSafeFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

delete process.env.AF_RSCH_ROLE_RERANKER;

const DOCS = ['a', 'b', 'c', 'd'];

function setup(modelKey?: string) {
  resetCircuitBreakers();
  onTestFinished(resetCircuitBreakers);
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) => {
    if (key === 'modelRoles') {
      return modelKey
        ? { reranker: { enabled: true, targets: [{ providerId: 'rank', modelKey }] } }
        : {};
    }
    if (key === 'modelProviders') {
      return [{ id: 'rank', type: 'openai', config: { baseURL: 'http://rank.test/v1' } }];
    }
    return fallback;
  });
  return mockSafeFetchTransport(() =>
    Response.json({ results: [{ index: 2, relevance_score: 0.9 }] }),
  );
}

test('reranking calls the model of the reranker role', async () => {
  const calls = setup('chosen-ranker');
  const out = await rerankWithStatus('query', DOCS);
  assert.deepEqual(out.results, [{ index: 2, score: 0.9 }]);
  assert.ok(calls[0]);
  assert.equal(calls[0].url, 'http://rank.test/v1/rerank');
  assert.equal(JSON.parse(calls[0].body).model, 'chosen-ranker');
});

test('reranking without a model for the role calls none and says no_targets', async () => {
  const calls = setup();
  assert.deepEqual(await rerankWithStatus('query', DOCS), {
    results: null,
    reason: 'no_targets',
  });
  assert.equal(calls.length, 0);
});

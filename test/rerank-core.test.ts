import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { RerankerClient } from '@agent-fabric/models';

import configManager from '../src/lib/config';
import { rerankDocuments, rerankWithStatus } from '../src/lib/models/reranker';
import { resetCircuitBreakers } from '../src/lib/models/roles';
import { mockSafeFetchTransport } from './mockSafeFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

const DOCS = ['alpha', 'beta', 'gamma', 'delta'];

function configure(count: number) {
  resetCircuitBreakers();
  onTestFinished(resetCircuitBreakers);
  const targets = Array.from({ length: count }, (_, i) => ({ providerId: `rc-${i}`, modelKey: `rc-${i}` }));
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) => {
    if (key === 'modelRoles') return { reranker: { enabled: true, targets } };
    if (key === 'modelProviders') {
      return targets.map((target) => ({
        id: target.providerId,
        type: 'openai',
        config: { baseURL: `http://${target.providerId}.test/v1` },
      }));
    }
    return fallback;
  });
}

test("every target is asked through core's RerankerClient with queue, budget and total", async () => {
  configure(2);
  process.env.AF_RSCH_RERANK_BUDGET_MS = '3000';
  process.env.AF_RSCH_RERANK_TOTAL_MS = '7000';
  onTestFinished(() => {
    delete process.env.AF_RSCH_RERANK_BUDGET_MS;
    delete process.env.AF_RSCH_RERANK_TOTAL_MS;
  });
  mockSafeFetchTransport(() => Response.json({ results: [{ index: 1, relevance_score: 1 }] }));
  const seen: { totalMs: number; targets: { budgetMs: number; maxConcurrent: number }[] }[] = [];
  const original = RerankerClient.prototype.rerank;
  vi.spyOn(RerankerClient.prototype, 'rerank').mockImplementation(function (this: RerankerClient, ...args: Parameters<typeof original>) {
    seen.push({ totalMs: (this as unknown as { totalMs: number }).totalMs, targets: (this as unknown as { targets: { budgetMs: number; maxConcurrent: number }[] }).targets });
    return original.apply(this, args as Parameters<typeof original>);
  });

  const out = await rerankWithStatus('q', DOCS);

  assert.deepEqual(out.results, [{ index: 1, score: 1 }]);
  assert.equal(seen.length, 2);
  for (const client of seen) {
    assert.equal(client.totalMs, 7000);
    assert.equal(client.targets.length, 1);
    assert.equal(client.targets[0]!.maxConcurrent, 1);
    assert.equal(client.targets[0]!.budgetMs, 3000);
  }
});

test('documents the target did not score are not reported as scored', async () => {
  configure(1);
  mockSafeFetchTransport(() => Response.json({ results: [{ index: 2, relevance_score: -3 }] }));

  assert.deepEqual(await rerankDocuments('q', DOCS), [{ index: 2, score: -3 }]);
});

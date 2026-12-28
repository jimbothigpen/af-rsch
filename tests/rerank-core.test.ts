import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { RerankerClient } from '@agent-fabric/models';

import configManager from '../src/lib/config';
import { rerankDocuments, rerankWithStatus } from '../src/lib/models/reranker';
import { resetCircuitBreakers } from '../src/lib/models/roles';
import { mockSafeFetchTransport } from './mockSafeFetch';

const DOCS = ['alpha', 'beta', 'gamma', 'delta'];

function configure(t: TestContext, count: number) {
  resetCircuitBreakers();
  t.after(resetCircuitBreakers);
  const targets = Array.from({ length: count }, (_, i) => ({ providerId: `rc-${i}`, modelKey: `rc-${i}` }));
  t.mock.method(configManager, 'getConfig', (key: string, fallback?: unknown) => {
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

test("every target is asked through core's RerankerClient with queue, budget and total", async (t) => {
  configure(t, 2);
  process.env.AF_RSCH_RERANK_BUDGET_MS = '3000';
  process.env.AF_RSCH_RERANK_TOTAL_MS = '7000';
  t.after(() => {
    delete process.env.AF_RSCH_RERANK_BUDGET_MS;
    delete process.env.AF_RSCH_RERANK_TOTAL_MS;
  });
  mockSafeFetchTransport(t, () => Response.json({ results: [{ index: 1, relevance_score: 1 }] }));
  const seen: any[] = [];
  const original = RerankerClient.prototype.rerank;
  t.mock.method(RerankerClient.prototype, 'rerank', function (this: any, ...args: any[]) {
    seen.push({ totalMs: this.totalMs, targets: this.targets });
    return original.apply(this, args as Parameters<typeof original>);
  });

  const out = await rerankWithStatus('q', DOCS);

  assert.deepEqual(out.results, [{ index: 1, score: 1 }]);
  assert.equal(seen.length, 2);
  for (const client of seen) {
    assert.equal(client.totalMs, 7000);
    assert.equal(client.targets.length, 1);
    assert.equal(client.targets[0].maxConcurrent, 1);
    assert.equal(client.targets[0].budgetMs, 3000);
  }
});

test('documents the target did not score are not reported as scored', async (t) => {
  configure(t, 1);
  mockSafeFetchTransport(t, () => Response.json({ results: [{ index: 2, relevance_score: -3 }] }));

  assert.deepEqual(await rerankDocuments('q', DOCS), [{ index: 2, score: -3 }]);
});

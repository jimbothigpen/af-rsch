import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';

import configManager from '../src/lib/config';
import { resetCircuitBreakers } from '../src/lib/models/roles';
import { embedTextsForRag } from '../src/lib/rag/embeddings';
import { mockSafeFetchTransport } from './mockSafeFetch';

// The shape tests/mockSafeFetch.ts takes, while node:test files still share it (rsch-941).
const transportMock = {
  mock: {
    method: (target: any, name: string, impl: (...args: any[]) => any) =>
      vi.spyOn(target, name as never).mockImplementation(impl as never),
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

delete process.env.AF_RSCH_ROLE_EMBEDDING;

function setup(modelKey?: string) {
  resetCircuitBreakers();
  onTestFinished(resetCircuitBreakers);
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) => {
    if (key === 'modelRoles') {
      return modelKey
        ? { embedding: { enabled: true, targets: [{ providerId: 'embed', modelKey }] } }
        : {};
    }
    if (key === 'modelProviders') {
      return [{ id: 'embed', type: 'openai', config: { baseURL: 'http://embed.test/v1' } }];
    }
    return fallback;
  });
  return mockSafeFetchTransport(transportMock, (req) => {
    const numbers = [0.25, 0.5];
    // The client may ask for the numbers as base64.
    const embedding =
      JSON.parse(req.body).encoding_format === 'base64'
        ? Buffer.from(new Float32Array(numbers).buffer).toString('base64')
        : numbers;
    return Response.json({
      object: 'list',
      model: 'chosen-embedder',
      data: [{ object: 'embedding', index: 0, embedding }],
    });
  });
}

test('embedding calls the model of the embedding role', async () => {
  const calls = setup('chosen-embedder');
  const out = await embedTextsForRag(['text']);
  assert.equal(out.modelName, 'chosen-embedder');
  assert.deepEqual(out.vectors, [[0.25, 0.5]]);
  assert.ok(calls[0]);
  assert.equal(calls[0].url, 'http://embed.test/v1/embeddings');
  assert.equal(JSON.parse(calls[0].body).model, 'chosen-embedder');
});

test('embedding without a model for the role calls none and returns no vectors', async () => {
  const calls = setup();
  assert.deepEqual(await embedTextsForRag(['text']), {
    vectors: [[]],
    modelName: null,
  });
  assert.equal(calls.length, 0);
});

import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';

const created = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@agent-fabric/core/ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-fabric/core/ai')>();
  return {
    ...actual,
    createAiClient: (options: Parameters<typeof actual.createAiClient>[0]) => {
      created.push({ ...options });
      return actual.createAiClient(options);
    },
  };
});

import configManager from '../src/lib/config';
import { resetCircuitBreakers } from '../src/lib/models/roles';
import { embedTextsForRag } from '../src/lib/rag/embeddings';
import { mockSafeFetchTransport } from './mockSafeFetch';

delete process.env.AF_RSCH_ROLE_EMBEDDING;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  created.length = 0;
});

function useRole() {
  resetCircuitBreakers();
  onTestFinished(resetCircuitBreakers);
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) => {
    if (key === 'modelRoles')
      return { embedding: { enabled: true, targets: [{ providerId: 'embed', modelKey: 'bound' }] } };
    if (key === 'modelProviders')
      return [{ id: 'embed', type: 'openai', config: { baseURL: 'http://embed.test/v1', apiKey: 'role-key' } }];
    return fallback;
  });
}

test("the embedding role is called through core's AI client, not the process environment", async () => {
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', '{"X-Ambient":"no"}');
  useRole();
  const calls = mockSafeFetchTransport(() =>
    Response.json({ data: [{ index: 0, embedding: [0.5] }] }),
  );
  assert.deepEqual(await embedTextsForRag(['text']), { modelName: 'bound', vectors: [[0.5]] });
  assert.equal(created.length, 1);
  assert.equal(created[0]?.baseUrl, 'http://embed.test/v1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'http://embed.test/v1/embeddings');
  assert.equal(calls[0]?.headers.authorization, 'Bearer role-key');
  assert.equal(calls[0]?.headers['x-ambient'], undefined);
});

test('a failing embedding target keeps its error body away from the caller', async () => {
  useRole();
  const calls = mockSafeFetchTransport(() =>
    Response.json({ error: { message: 'internal-detail-from-upstream' } }, { status: 500 }),
  );
  // No error and no upstream text: the caller only sees that there are no vectors.
  assert.deepEqual(await embedTextsForRag(['text']), { vectors: [[]], modelName: null });
  assert.equal(calls.length, 1);
});

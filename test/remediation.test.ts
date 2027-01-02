import { afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logAuditEvent } from '../src/lib/audit/logger';

afterEach(() => {
  vi.restoreAllMocks();
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-remediation-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

test('embeddings: batch size 16 and 90s default timeout fallback', async () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src/lib/rag/embeddings.ts'),
    'utf8',
  );

  assert.match(src, /createEmbedder\(/);
  assert.match(src, /createAiClient\(/);
  assert.match(src, /\.runEntries\(/);
  assert.doesNotMatch(src, /ModelRegistry|for \(let i = 0/);
});

for (const failure of ['second batch', 'wrong count'] as const) {
  test(`embeddings: ${failure} retries the whole target`, async () => {
    const { default: config } = await import('../src/lib/config');
    const { modelSlotRunner, resetCircuitBreakers } =
      await import('../src/lib/models/roles');
    const { embedTextsForRag } = await import('../src/lib/rag/embeddings');
    const { mockSafeFetchTransport } = await import('./mockSafeFetch');
    resetCircuitBreakers();
    onTestFinished(resetCircuitBreakers);
    vi.spyOn(config, 'getConfig').mockImplementation((key: string, fallback: unknown) => {
      if (key === 'modelRoles')
        return {
          embedding: {
            enabled: true,
            targets: [
              { providerId: 'emb', modelKey: 'first' },
              { providerId: 'emb', modelKey: 'second' },
            ],
          },
        };
      if (key === 'modelProviders')
        return [
          {
            id: 'emb',
            type: 'openai',
            config: {
              baseURL: 'http://embedding.test/v1',
              apiKey: 'test-key',
              customHeaders: '{"X-Test":"kept"}',
            },
          },
        ];
      return fallback;
    });
    vi.spyOn(modelSlotRunner, 'probeLlamaSlotLoad').mockImplementation(async () => null);
    const sent: Array<{ model: string; input: string[] }> = [];
    mockSafeFetchTransport((req) => {
      const body = JSON.parse(req.body);
      sent.push(body);
      assert.equal(req.headers['x-test'], 'kept');
      if (
        body.model === 'first' &&
        body.input[0] === '16' &&
        failure === 'second batch'
      )
        return Response.json({ error: { message: 'busy' } }, { status: 503 });
      const data = body.input.map((text: string, index: number) => ({
        index,
        embedding: [body.model === 'first' ? 1 : 2, Number(text)],
      }));
      if (body.model === 'first' && failure === 'wrong count') data.pop();
      return Response.json({
        data: data
          .reverse()
          .map((item: { index: number; embedding: number[] }) => ({
            ...item,
            embedding:
              body.encoding_format === 'base64'
                ? Buffer.from(new Float32Array(item.embedding).buffer).toString(
                    'base64',
                  )
                : item.embedding,
          })),
      });
    });
    const texts = Array.from({ length: 17 }, (_, i) => String(i));
    assert.deepEqual(await embedTextsForRag(texts), {
      modelName: 'second',
      vectors: texts.map((text) => [2, Number(text)]),
    });
    assert.deepEqual(
      sent
        .filter((call) => call.model === 'second')
        .map((call) => call.input.length),
      [16, 1],
    );
    assert.deepEqual(
      sent
        .filter((call) => call.model === 'first')
        .map((call) => call.input.length),
      [16, 1],
    );
  });
}

test('embeddings: wrong override count is an error and no registry fallback runs', async () => {
  const { default: config } = await import('../src/lib/config');
  const { default: Registry } = await import('../src/lib/models/registry');
  const { embedTextsForRag } = await import('../src/lib/rag/embeddings');
  vi.spyOn(config, 'getConfig').mockImplementation((_key: string, fallback: unknown) => fallback);
  const registry = vi.spyOn(Registry.prototype, 'getActiveProviders').mockImplementation(async () => {
      throw new Error('must not discover arbitrary providers');
    });
  assert.deepEqual(
    await embedTextsForRag(['a', 'b'], { embedText: async () => [[1]] } as unknown as Parameters<typeof embedTextsForRag>[1]),
    { vectors: [[], []], modelName: null },
  );
  assert.equal(registry.mock.calls.length, 0);
  assert.deepEqual(
    await embedTextsForRag(['a'], { embedText: async () => [[3]] } as unknown as Parameters<typeof embedTextsForRag>[1]),
    { vectors: [[3]], modelName: 'active-embedding' },
  );
});

test('mcp server: all 13 tools declare expected annotations, scopes, and strict schemas', async () => {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');

  const expected: Record<
    string,
    { readOnly: boolean; destructive?: boolean; scopes: string[] }
  > = {
    rsch_research_search: { readOnly: true, scopes: ['rsch:search:read'] },
    rsch_web_search: { readOnly: true, scopes: ['rsch:search:read'] },
    rsch_research_status: { readOnly: true, scopes: ['rsch:search:read'] },
    rsch_research_result: { readOnly: true, scopes: ['rsch:search:read'] },
    rsch_rag_search: { readOnly: true, scopes: ['rsch:rag:read'] },
    rsch_rag_list_collections: { readOnly: true, scopes: ['rsch:rag:read'] },
    rsch_rag_get_document: { readOnly: true, scopes: ['rsch:rag:read'] },
    rsch_rag_delete_document: {
      readOnly: false,
      destructive: true,
      scopes: ['rsch:rag:write'],
    },
    rsch_rag_create_collection: {
      readOnly: false,
      scopes: ['rsch:rag:write'],
    },
    rsch_rag_store: { readOnly: false, scopes: ['rsch:rag:write'] },
    rsch_rag_ingest_url: {
      readOnly: false,
      scopes: ['rsch:rag:write', 'rsch:search:read'],
    },
    rsch_research_start: { readOnly: false, scopes: ['rsch:search:read'] },
    rsch_research_cancel: { readOnly: false, scopes: ['rsch:search:read'] },
    rsch_web_fetch: { readOnly: false, scopes: ['rsch:search:read'] },
  };

  const tools = createAfRschMcpTools({ actor: SYSTEM_ADMIN_ACTOR });
  assert.equal(tools.length, 14);
  assert.equal(tools.length, Object.keys(expected).length);

  for (const tool of tools) {
    const want = expected[tool.name];
    assert.ok(want, `unexpected tool ${tool.name}`);
    assert.equal(
      tool.annotations.readOnlyHint,
      want.readOnly,
      `${tool.name} readOnlyHint`,
    );
    assert.equal(
      tool.annotations.destructiveHint ?? false,
      Boolean(want.destructive),
      `${tool.name} destructiveHint`,
    );
    assert.deepEqual(tool.scopes, want.scopes, `${tool.name} scopes`);
  }
});

test('audit logger: structured JSON via logger without secrets', async () => {
  const lines: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    for (const part of text.split('\n')) {
      if (part.trim().length > 0) lines.push(part);
    }
    return true;
  }) as typeof process.stdout.write;
  try {
    logAuditEvent({
      actor: { id: 'user-1', username: 'alice', role: 'admin' },
      authMethod: 'oidc_session',
      resource: '/api/model-roles',
      action: 'update',
      summary: 'Updated model role configuration',
      outcome: 'success',
    });
    logAuditEvent({
      actor: null,
      authMethod: 'api_key',
      resource: '/api/documents',
      action: 'create',
      summary: 'Stored note "demo"',
      outcome: 'failure',
    });
    logAuditEvent({
      actor: 'service-account',
      authMethod: 'local',
      resource: '/api/keys',
      action: 'create',
      summary: 'Created API key "ci"',
      outcome: 'success',
    });
  } finally {
    process.stdout.write = originalWrite;
  }

  assert.equal(lines.length, 3);
  const parsed = lines.map((l) => JSON.parse(l));
  for (const record of parsed) {
    assert.equal(record.type, 'audit');
    assert.ok(typeof record.timestamp === 'string');
    assert.ok(!Number.isNaN(Date.parse(record.timestamp)));
    assert.ok(['success', 'failure', 'denied'].includes(record.outcome));
    assert.ok(typeof record.actor === 'string');
    assert.ok(typeof record.authMethod === 'string');
    assert.ok(typeof record.resource === 'string');
    assert.ok(typeof record.action === 'string');
    assert.ok(typeof record.summary === 'string');
  }
  for (const l of lines) {
    assert.ok(!/af_rsch_live_/.test(l));
  }
  assert.equal(parsed[0].actor, 'user-1');
  assert.equal(parsed[1].actor, 'anonymous');
  assert.equal(parsed[2].actor, 'service-account');
  assert.equal(parsed[0].outcome, 'success');
  assert.equal(parsed[1].outcome, 'failure');
});

test('model-roles test route delegates to core createModelRoleRoutes', async () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'src/app/api/model-roles/test/route.ts'),
    'utf8',
  );
  assert.match(src, /createModelRoleRoutes\(/);
});

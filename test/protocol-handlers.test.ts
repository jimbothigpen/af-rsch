import { test, vi, onTestFinished } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function setupTempEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-protocol-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  onTestFinished(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
}

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

test('protocol adoption: route files import handlers from @agent-fabric/core/protocol and rule-9 is removed', () => {
  const routes: Array<[string, string]> = [
    ['src/app/api/v1/models/route.ts', 'createModelsHandler'],
    ['src/app/api/v1/chat/completions/route.ts', 'createChatCompletionsHandler'],
    ['src/app/api/ag-ui/route.ts', 'createAgUiHandler'],
    ['src/app/api/ag-ui/[mode]/route.ts', 'createAgUiHandler'],
  ];
  for (const [relPath, handlerName] of routes) {
    const src = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    assert.match(
      src,
      new RegExp(`from\\s+['"]@agent-fabric/core/protocol['"]`),
      `${relPath} must import from @agent-fabric/core/protocol`,
    );
    assert.match(
      src,
      new RegExp(`\\b${handlerName}\\b`),
      `${relPath} must use ${handlerName}`,
    );
  }

  const verifyConfig = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'af-verify.json'), 'utf8'),
  );
  const exceptions = verifyConfig?.repo?.exceptions ?? [];
  assert.equal(
    exceptions.some((e: { id?: string }) => e.id === 'rule-9'),
    false,
    'af-verify.json must not have a rule-9 exception',
  );
});

test('protocol pinning: /api/ag-ui/[mode] supports speed and web_search aliases and /api/ag-ui returns 503 before stream starts when no models configured', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { GET: modeGet } = await import('../src/app/api/ag-ui/[mode]/route');
  const { POST: aguiPost } = await import('../src/app/api/ag-ui/route');

  const speedRes = await modeGet(
    new Request('http://localhost:3000/api/ag-ui/speed'),
    { params: Promise.resolve({ mode: 'speed' }) },
  );
  assert.equal(speedRes.status, 200);
  const speedBody = await speedRes.json();
  assert.equal(speedBody.defaultEffort, 'fast');

  const wsRes = await modeGet(
    new Request('http://localhost:3000/api/ag-ui/web_search'),
    { params: Promise.resolve({ mode: 'web_search' }) },
  );
  assert.equal(wsRes.status, 200);
  const wsBody = await wsRes.json();
  assert.equal(wsBody.defaultEffort, 'web-search');

  const { token } = await createApiKey(
    { name: 'agui-503-pin', scopes: ['rsch:research:run'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const spy = vi
    .spyOn(ModelRegistry.prototype, 'getActiveProviders')
    .mockResolvedValue([] as never);
  onTestFinished(() => spy.mockRestore());

  const res503 = await aguiPost(
    new Request('http://localhost:3000/api/ag-ui', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        threadId: 't-503',
        runId: 'r-503',
        messages: [{ id: 'u1', role: 'user', content: 'test' }],
      }),
    }),
  );
  assert.equal(res503.status, 503);
  const body503 = await res503.json();
  assert.equal(body503.error, 'service_unavailable');
});

test('protocol pinning: /api/v1/chat/completions preserves system instructions, sources, citations footer, and 503 on missing models', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { default: APISearchAgent } = await import('../src/lib/agents/search/api');
  const { POST } = await import('../src/app/api/v1/chat/completions/route');

  const { token } = await createApiKey(
    { name: 'chat-pin', scopes: ['rsch:research:run'] },
    SYSTEM_ADMIN_ACTOR,
  );

  const noProvidersSpy = vi
    .spyOn(ModelRegistry.prototype, 'getActiveProviders')
    .mockResolvedValue([] as never);

  const res503 = await POST(
    new Request('http://localhost:3000/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hello' }],
      }),
    }),
  );
  assert.equal(res503.status, 503);
  noProvidersSpy.mockRestore();

  const pSpy = vi
    .spyOn(ModelRegistry.prototype, 'getActiveProviders')
    .mockResolvedValue([
      { id: 'mock', chatModels: [{ key: 'm' }], embeddingModels: [{ key: 'e' }] },
    ] as never);
  const cSpy = vi
    .spyOn(ModelRegistry.prototype, 'loadChatModel')
    .mockResolvedValue({} as never);
  const eSpy = vi
    .spyOn(ModelRegistry.prototype, 'loadEmbeddingModel')
    .mockResolvedValue({} as never);

  let capturedInput: Record<string, unknown> | undefined;
  const sSpy = vi
    .spyOn(APISearchAgent.prototype, 'searchAsync')
    .mockImplementation(async (session, input) => {
      capturedInput = input as unknown as Record<string, unknown>;
      session.emit('data', {
        type: 'searchResults',
        data: [{ metadata: { title: 'Example', url: 'https://example.com' } }],
      });
      session.emit('data', { type: 'response', data: 'Answer [1]' });
      session.emit('end', {});
    });

  onTestFinished(() => {
    pSpy.mockRestore();
    cSpy.mockRestore();
    eSpy.mockRestore();
    sSpy.mockRestore();
  });

  const res = await POST(
    new Request('http://localhost:3000/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sources: ['academic'],
        messages: [
          { role: 'system', content: 'Be concise.' },
          { role: 'user', content: 'Explain quantum computing' },
        ],
      }),
    }),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.model, 'af-rsch-balanced');
  assert.match(body.choices[0].message.content, /Answer \[1\]/);
  assert.match(body.choices[0].message.content, /Sources:\n\[1\] Example \(https:\/\/example\.com\)/);
  assert.deepEqual(body.sources, [{ title: 'Example', url: 'https://example.com' }]);
  const cfg = capturedInput?.config as { systemInstructions?: string; sources?: string[] };
  assert.equal(cfg.systemInstructions, 'Be concise.');
  assert.deepEqual(cfg.sources, ['academic']);
});

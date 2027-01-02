import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterAll, beforeAll, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-0428-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  delete process.env.AF_RSCH_ROLE_PII_GUARD;
  process.env.AUTH_MODE = 'local';
  process.env.OIDC_ENABLED = 'false';
  process.env.HOSTNAME = '127.0.0.1';
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-for-upgrade-0428';
  process.env.APP_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  return { tmpDir };
});

import configManager from '../src/lib/config';
import { getLocalUserStore } from '../src/lib/auth/local';
import { getSessionManager, SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import { closeDbConnections, getSqliteInstance } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { scrubPii } from '../src/lib/models/piiGuard';

let headers: Record<string, string>;

beforeAll(async () => {
  await runMigrations();
  await configManager.hydrateFromDatabase(true);
  const store = await getLocalUserStore();
  assert.ok(store);
  const user = await store.createUser({
    username: 'upgrade-admin',
    passwordHash: 'unused-hash',
    role: 'admin',
  });
  const { token } = await getSessionManager(process.env, 3600).create({
    sub: user.id,
    role: 'admin',
    roles: ['admin'],
    tenantId: 'default',
    authMethod: 'local',
  });
  headers = {
    'content-type': 'application/json',
    cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    origin: 'http://localhost:3000',
  };
});

afterAll(async () => {
  await closeDbConnections();
  resetMigrationsState();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('the core migration 0011_agent_decisions is applied', () => {
  const row = getSqliteInstance()
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'af_agent_decisions'")
    .get();
  assert.ok(row);
});

async function setPiiGuard(slot: { enabled: boolean; failOpen: boolean }): Promise<void> {
  await configManager.updateConfig('modelRoles', { pii_guard: { ...slot, targets: [] } });
}

test('scrubPii refuses unchecked text when pii_guard has no model and fails closed', async () => {
  await setPiiGuard({ enabled: true, failOpen: false });
  await assert.rejects(() => scrubPii('mail jane@example.com'), { name: 'PiiUnavailableError' });
});

test('scrubPii passes text through when the fail-open or disabled pii_guard has no model', async () => {
  for (const slot of [
    { enabled: true, failOpen: true },
    { enabled: false, failOpen: false },
  ]) {
    await setPiiGuard(slot);
    assert.equal((await scrubPii('mail jane@example.com')).text, 'mail jane@example.com');
  }
});

function req(url: string, method: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost:3000${url}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

test('a provider update that leaves out the key keeps the stored key', async () => {
  const { POST } = await import('../src/app/api/providers/route');
  const { PATCH } = await import('../src/app/api/providers/[id]/route');
  const baseURL = 'http://127.0.0.1:1/v1';
  const created = await POST(
    req('/api/providers', 'POST', {
      type: 'openai',
      name: 'kept key',
      config: { apiKey: 'kept-test-key', baseURL },
    }),
  );
  assert.equal(created.status, 201, await created.clone().text());
  const body = (await created.json()) as { id?: string; provider?: { id: string } };
  const id = body.provider?.id ?? body.id;
  assert.ok(id);

  const updated = await PATCH(
    req(`/api/providers/${id}`, 'PATCH', { name: 'renamed', config: { baseURL } }),
  );
  assert.equal(updated.status, 200, await updated.clone().text());

  const provider = configManager
    .getConfig('modelProviders', [])
    .find((p: { id: string }) => p.id === id) as unknown as { config: { apiKey?: string } };
  assert.equal(provider.config.apiKey, 'kept-test-key');
});

test('the agent reads the pii_guard setting', async () => {
  const { agentModelRoles } = await import('../src/lib/models/agentModelRoles');
  await setPiiGuard({ enabled: true, failOpen: false });
  const slot = agentModelRoles.getSlot('pii_guard');
  assert.equal(slot?.failOpen, false);
  assert.deepEqual(slot?.targets, []);
});

test('every standard model role is declared in roleCatalogue and /api/model-roles', async () => {
  const { roleCatalogue } = await import('../src/lib/models/roles');
  const { GET } = await import('../src/app/api/model-roles/route');
  const expectedRoles = [
    'agent',
    'utility',
    'embedding',
    'reranker',
    'decision',
    'stt',
    'tts',
    'ocr',
    'pii_guard',
  ];

  const definedKeys = new Set(roleCatalogue.definitions.map((d) => d.key));
  for (const role of expectedRoles) {
    assert.ok(definedKeys.has(role as never), `missing role in catalogue: ${role}`);
  }

  const res = await GET(
    new NextRequest('http://localhost:3000/api/model-roles', { method: 'GET', headers }),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    definitions?: Array<{ key: string }>;
  };
  const apiKeys = new Set((body.definitions ?? []).map((r) => r.key));
  for (const role of expectedRoles) {
    assert.ok(apiKeys.has(role), `missing role in /api/model-roles: ${role}`);
  }
});

test('existing saved providers and role bindings load and agentModelRoles provides resolveReranker', async () => {
  const { agentModelRoles } = await import('../src/lib/models/agentModelRoles');
  const { getModelRolesConfig } = await import('../src/lib/models/roles');
  const { POST: createProvider, GET: getProviders } = await import('../src/app/api/providers/route');
  const { GET: getRoles, PUT: putRoles } = await import('../src/app/api/model-roles/route');

  assert.equal(typeof agentModelRoles.getSlot, 'function');
  assert.equal(typeof agentModelRoles.resolveRole, 'function');
  assert.equal(typeof agentModelRoles.resolveReranker, 'function');

  // Reranking stays ON by default
  assert.equal(getModelRolesConfig().reranker.enabled, true);

  // Save a provider and role bindings, then re-hydrate from DB
  const created = await createProvider(
    req('/api/providers', 'POST', {
      type: 'openai',
      name: 'Saved OpenAI',
      config: { apiKey: 'saved-key', baseURL: 'http://127.0.0.1:1/v1' },
    }),
  );
  assert.equal(created.status, 201, await created.clone().text());
  const createdBody = (await created.json()) as { id?: string; provider?: { id: string } };
  const providerId = createdBody.provider?.id ?? createdBody.id;
  assert.ok(providerId);

  const savedRolesRes = await putRoles(
    req('/api/model-roles', 'PUT', {
      roles: {
        agent: {
          enabled: true,
          failOpen: true,
          targets: [{ providerId, modelKey: 'gpt-test' }],
        },
        reranker: {
          enabled: true,
          failOpen: true,
          targets: [{ providerId, modelKey: 'rerank-test' }],
        },
      },
    }),
  );
  assert.equal(savedRolesRes.status, 200, await savedRolesRes.clone().text());

  await configManager.hydrateFromDatabase(true);

  const provRes = await getProviders(
    new NextRequest('http://localhost:3000/api/providers', { method: 'GET', headers }),
  );
  assert.equal(provRes.status, 200);
  const provBody = (await provRes.json()) as { providers: Array<{ id: string; name: string }> };
  assert.ok(provBody.providers.some((p) => p.id === providerId));

  const rolesRes = await getRoles(
    new NextRequest('http://localhost:3000/api/model-roles', { method: 'GET', headers }),
  );
  assert.equal(rolesRes.status, 200);

  assert.equal(agentModelRoles.getSlot('agent')?.targets[0]?.modelKey, 'gpt-test');
  assert.ok(agentModelRoles.resolveRole('agent'));

  const reranker = agentModelRoles.resolveReranker?.();
  assert.ok(reranker, 'expected resolveReranker() to return a RerankEndpoint');
  assert.equal(typeof reranker.rerank, 'function');

  // Disabled reranker returns undefined
  await configManager.updateConfig('modelRoles', {
    reranker: {
      enabled: false,
      failOpen: true,
      targets: [{ providerId, modelKey: 'rerank-test' }],
    },
  });
  assert.equal(agentModelRoles.resolveReranker?.(), undefined);
});

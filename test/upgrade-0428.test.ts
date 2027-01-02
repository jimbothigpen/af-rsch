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

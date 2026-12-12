import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import configManager from '../src/lib/config';
import { closeDbConnections, getSqliteDb } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';
import { apiKeys } from '../src/lib/db/schema.sqlite';
import { generateApiKeyToken, hashApiKey } from '../src/lib/auth/apiKeys';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-h4-routes-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
delete process.env.AF_KEYS_URL;
delete process.env.AF_KEYS_INTROSPECT_TOKEN;

let migrated: Promise<void> | null = null;
function ensureDb(): Promise<void> {
  if (!migrated) migrated = runMigrations();
  return migrated;
}

function withOidc(t: { mock: { method: Function } }, enabled: boolean): void {
  t.mock.method(configManager, 'getConfig', (key: string, fallback?: unknown) =>
    key === 'auth.oidc' ? { enabled } : fallback,
  );
}

async function seedKey(userId: string | null): Promise<string> {
  const token = generateApiKeyToken();
  await getSqliteDb()
    .insert(apiKeys)
    .values({
      id: `key-${userId ?? 'null'}-${token.slice(-8)}`,
      userId,
      name: `h4-${userId ?? 'null'}`,
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes: ['search', 'rag:read'],
      rateLimitRpm: 600,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date().toISOString(),
      tenantId: 'default',
    });
  return token;
}

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

test('H4: null-userId API key cannot list, read or delete another tenant user\'s chats', async (t) => {
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await ensureDb();

  await dbRepo.ensureChatExists({
    id: 'victim-chat',
    userId: 'victim-user',
    title: 'Victim',
    createdAt: new Date().toISOString(),
    sources: ['web'],
    files: [],
  });
  const nullKey = await seedKey(null);

  withOidc(t, true);

  const listRoute = await import('../src/app/api/chats/route');
  const byIdRoute = await import('../src/app/api/chats/[id]/route');

  const listRes = await listRoute.GET(
    new Request('http://localhost:3000/api/chats', { headers: authHeaders(nullKey) }),
  );
  assert.equal(listRes.status, 200);
  assert.deepEqual((await listRes.json()).chats, []);

  const getRes = await byIdRoute.GET(
    new Request('http://localhost:3000/api/chats/victim-chat', {
      headers: authHeaders(nullKey),
    }),
    { params: Promise.resolve({ id: 'victim-chat' }) },
  );
  assert.equal(getRes.status, 404);

  const delRes = await byIdRoute.DELETE(
    new Request('http://localhost:3000/api/chats/victim-chat', {
      method: 'DELETE',
      headers: authHeaders(nullKey),
    }),
    { params: Promise.resolve({ id: 'victim-chat' }) },
  );
  assert.equal(delRes.status, 404);
  assert.ok(
    await dbRepo.findChatById('victim-chat', 'victim-user'),
    'victim chat must survive the delete attempt',
  );
});

test('H4: a user-scoped API key still sees only its own chats', async (t) => {
  await ensureDb();
  await dbRepo.ensureChatExists({
    id: 'owner-chat',
    userId: 'owner-user',
    title: 'Owner',
    createdAt: new Date().toISOString(),
    sources: ['web'],
    files: [],
  });
  const ownerKey = await seedKey('owner-user');

  withOidc(t, true);

  const listRoute = await import('../src/app/api/chats/route');
  const res = await listRoute.GET(
    new Request('http://localhost:3000/api/chats', { headers: authHeaders(ownerKey) }),
  );
  assert.equal(res.status, 200);
  const ids = ((await res.json()).chats as { id: string }[]).map((c) => c.id);
  assert.deepEqual(ids, ['owner-chat']);
});

test('H4: with auth disabled, the single-operator actor keeps the tenant-wide view', async () => {
  await ensureDb();
  await dbRepo.ensureChatExists({
    id: 'operator-chat',
    userId: 'someone-else',
    title: 'Operator view',
    createdAt: new Date().toISOString(),
    sources: ['web'],
    files: [],
  });

  const listRoute = await import('../src/app/api/chats/route');
  const res = await listRoute.GET(new Request('http://localhost:3000/api/chats'));
  assert.equal(res.status, 200);
  const ids = ((await res.json()).chats as { id: string }[]).map((c) => c.id);
  assert.ok(ids.includes('operator-chat'));

  const byIdRoute = await import('../src/app/api/chats/[id]/route');
  const got = await byIdRoute.GET(
    new Request('http://localhost:3000/api/chats/operator-chat'),
    { params: Promise.resolve({ id: 'operator-chat' }) },
  );
  assert.equal(got.status, 200);
});

test.after(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

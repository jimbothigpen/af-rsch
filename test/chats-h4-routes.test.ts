import { afterAll, afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import configManager from '../src/lib/config';
import { closeDbConnections, getSqliteDb } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';
import { apiKeys, users } from '../src/lib/db/schema.sqlite';
import { generateApiKeyToken, hashApiKey } from '../src/lib/auth/apiKeys';

afterEach(() => {
  vi.restoreAllMocks();
});

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'af-rsch-h4-routes-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  delete process.env.AF_KEYS_URL;
  delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  return { tmpDir };
});


const chatRouteSource = fs.readFileSync(
  path.join(process.cwd(), 'src/app/api/chat-messages/route.ts'),
  'utf8',
);
const aguiSource = fs.readFileSync(
  path.join(process.cwd(), 'src/lib/agui/index.ts'),
  'utf8',
);

let migrated: Promise<void> | null = null;

function ensureDb(): Promise<void> {
  if (!migrated) migrated = runMigrations();
  return migrated;
}

function withOidc(enabled: boolean): void {
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) =>
    key === 'auth.oidc' ? { enabled } : fallback);
}

async function seedUser(id: string): Promise<void> {
  await getSqliteDb()
    .insert(users)
    .values({
      id,
      username: id,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
}

async function seedKey(userId: string | null, tenantId = 'default'): Promise<string> {
  const token = generateApiKeyToken();
  await getSqliteDb()
    .insert(apiKeys)
    .values({
      id: `key-${userId ?? 'null'}-${token.slice(-8)}`,
      userId: null,
      createdBy: userId,
      name: `h4-${userId ?? 'null'}`,
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes: ['rsch:search:read', 'rsch:rag:read'],
      rateLimitRpm: 600,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      tenantId,
    });
  return token;
}

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

test('H4: null-userId API key cannot list, read or delete another tenant user\'s chats', async () => {
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await ensureDb();
  await seedUser('victim-user');

  await dbRepo.ensureChatExists({
    id: 'victim-chat',
    userId: 'victim-user',
    title: 'Victim',
    createdAt: new Date().toISOString(),
    sources: ['web'],
    files: [],
  });
  const nullKey = await seedKey(null);

  withOidc(true);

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

test('H4: production creation paths forward trusted tenant IDs', () => {
  assert.match(chatRouteSource, /tenantId: auth\.user\?\.tenantId/);
  assert.match(aguiSource, /tenantId: auth\.actor\.tenantId/);
});

test('H4: a user-scoped API key still sees only its own chats', async () => {
  await ensureDb();
  await seedUser('owner-user');
  await dbRepo.ensureChatExists({
    id: 'owner-chat',
    userId: 'owner-user',
    title: 'Owner',
    createdAt: new Date().toISOString(),
    sources: ['web'],
    files: [],
  });
  const ownerKey = await seedKey('owner-user');

  withOidc(true);

  const listRoute = await import('../src/app/api/chats/route');
  const res = await listRoute.GET(
    new Request('http://localhost:3000/api/chats', { headers: authHeaders(ownerKey) }),
  );
  assert.equal(res.status, 200);
  const ids = ((await res.json()).chats as { id: string }[]).map((c) => c.id);
  assert.deepEqual(ids, ['owner-chat']);
});

test('H4: real user key A cannot list, read, or delete key B chat', async () => {
  await ensureDb();
  await seedUser('key-b-user');
  await dbRepo.ensureChatExists({
    id: 'key-b-chat',
    userId: 'key-b-user',
    tenantId: 'shared-tenant',
    title: 'Key B chat',
    createdAt: new Date().toISOString(),
    sources: ['web'],
    files: [],
  });
  const keyA = await seedKey('key-a-user', 'shared-tenant');
  const keyB = await seedKey('key-b-user', 'shared-tenant');
  withOidc(true);

  const listRoute = await import('../src/app/api/chats/route');
  const byIdRoute = await import('../src/app/api/chats/[id]/route');
  const listRes = await listRoute.GET(
    new Request('http://localhost:3000/api/chats', { headers: authHeaders(keyA) }),
  );
  assert.equal(listRes.status, 200);
  assert.ok(!((await listRes.json()).chats as { id: string }[]).some((chat) => chat.id === 'key-b-chat'));

  const getA = await byIdRoute.GET(
    new Request('http://localhost:3000/api/chats/key-b-chat', { headers: authHeaders(keyA) }),
    { params: Promise.resolve({ id: 'key-b-chat' }) },
  );
  assert.equal(getA.status, 404);
  const deleteA = await byIdRoute.DELETE(
    new Request('http://localhost:3000/api/chats/key-b-chat', {
      method: 'DELETE',
      headers: authHeaders(keyA),
    }),
    { params: Promise.resolve({ id: 'key-b-chat' }) },
  );
  assert.equal(deleteA.status, 404);
  const getB = await byIdRoute.GET(
    new Request('http://localhost:3000/api/chats/key-b-chat', { headers: authHeaders(keyB) }),
    { params: Promise.resolve({ id: 'key-b-chat' }) },
  );
  assert.equal(getB.status, 200);
});

test('H4: non-default tenant owner can complete chat lifecycle', async () => {
  await ensureDb();
  await seedUser('tenant-owner');
  await dbRepo.ensureChatExists({
    id: 'tenant-owner-chat',
    userId: 'tenant-owner',
    tenantId: 'tenant-owner-scope',
    title: 'Tenant owner chat',
    createdAt: new Date().toISOString(),
    sources: ['web'],
    files: [],
  });
  assert.equal((await dbRepo.findChatById('tenant-owner-chat'))?.tenantId, 'tenant-owner-scope');
  const ownerKey = await seedKey('tenant-owner', 'tenant-owner-scope');
  const defaultKey = await seedKey('tenant-owner', 'default');
  const otherKey = await seedKey('tenant-owner', 'other-tenant');
  withOidc(true);

  const listRoute = await import('../src/app/api/chats/route');
  const byIdRoute = await import('../src/app/api/chats/[id]/route');
  const listRes = await listRoute.GET(
    new Request('http://localhost:3000/api/chats', { headers: authHeaders(ownerKey) }),
  );
  assert.deepEqual(((await listRes.json()).chats as { id: string }[]).map((chat) => chat.id), ['tenant-owner-chat']);
  const ownGet = await byIdRoute.GET(
    new Request('http://localhost:3000/api/chats/tenant-owner-chat', { headers: authHeaders(ownerKey) }),
    { params: Promise.resolve({ id: 'tenant-owner-chat' }) },
  );
  assert.equal(ownGet.status, 200);
  for (const token of [defaultKey, otherKey]) {
    const denied = await byIdRoute.GET(
      new Request('http://localhost:3000/api/chats/tenant-owner-chat', { headers: authHeaders(token) }),
      { params: Promise.resolve({ id: 'tenant-owner-chat' }) },
    );
    assert.equal(denied.status, 404);
  }
  const deleteRes = await byIdRoute.DELETE(
    new Request('http://localhost:3000/api/chats/tenant-owner-chat', {
      method: 'DELETE',
      headers: authHeaders(ownerKey),
    }),
    { params: Promise.resolve({ id: 'tenant-owner-chat' }) },
  );
  assert.equal(deleteRes.status, 200);
});

test('H4: with no authentication configured, anonymous callers are rejected', async () => {
  await ensureDb();
  await seedUser('someone-else');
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
  assert.equal(res.status, 401);

  const byIdRoute = await import('../src/app/api/chats/[id]/route');
  const got = await byIdRoute.GET(
    new Request('http://localhost:3000/api/chats/operator-chat'),
    { params: Promise.resolve({ id: 'operator-chat' }) },
  );
  assert.equal(got.status, 401);
});

test('H4: explicit open-dev retains the single-operator tenant-wide chat view', async () => {
  await ensureDb();
  process.env.AUTH_MODE = 'open-dev';
  process.env.HOSTNAME = '127.0.0.1';
  try {
    const listRoute = await import('../src/app/api/chats/route');
    const res = await listRoute.GET(new Request('http://localhost:3000/api/chats'));
    assert.equal(res.status, 200);
    const ids = ((await res.json()).chats as { id: string }[]).map((c) => c.id);
    assert.ok(ids.includes('operator-chat'));
  } finally {
    delete process.env.AUTH_MODE;
  }
});
afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

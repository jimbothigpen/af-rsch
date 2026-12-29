import { afterAll, beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** API keys are listed, revoked, deleted and authenticated within one tenant. */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-apikey-tenant-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.PUBLIC_URL = 'http://localhost:3000';
delete process.env.AF_KEYS_URL;
delete process.env.AF_KEYS_INTROSPECT_TOKEN;

const keys = () => import('../src/lib/auth/apiKeys');

const admin = (tenantId: string, userId: string | null = null) => ({
  userId,
  groups: [],
  role: 'admin' as const,
  oidcEnabled: true,
  tenantId,
});

async function makeKey(tenantId: string, userId: string | null = null, scopes = ['rsch:admin']) {
  const { createApiKey } = await keys();
  return createApiKey({ name: `key-${tenantId}`, scopes, rateLimitRpm: 1000 }, admin(tenantId, userId));
}

const request = (token: string, url = 'http://localhost:3000/api/keys', method = 'GET') =>
  new Request(url, { method, headers: { Authorization: `Bearer ${token}` } });

beforeAll(async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
});

afterAll(async () => {
  const { closeDbConnections } = await import('../src/lib/db/client');
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('list: an admin sees every key of its own tenant and no other', async () => {
  const { listApiKeys } = await keys();
  const a = await makeKey('list-a');
  const b = await makeKey('list-b');
  const ids = (await listApiKeys(admin('list-a'), true)).map((k) => k.id);
  assert.deepEqual(ids, [a.apiKey.id]);
  assert.ok(!ids.includes(b.apiKey.id));
});

test('list: the same user id in two tenants sees only the current tenant', async () => {
  const { listApiKeys } = await keys();
  const a = await makeKey('own-a', 'shared-user');
  await makeKey('own-b', 'shared-user');
  const ids = (await listApiKeys(admin('own-a', 'shared-user'))).map((k) => k.id);
  assert.deepEqual(ids, [a.apiKey.id]);
});

test('revoke and delete: another tenant\'s key is not found and keeps working', async () => {
  const { revokeOrDeleteApiKey, authenticateApiKey } = await keys();
  const victim = await makeKey('rev-b', 'shared-user');
  for (const actor of [
    admin('rev-a'),
    { ...admin('rev-a', 'shared-user'), role: 'user' as const },
  ]) {
    for (const hard of [false, true]) {
      await assert.rejects(
        () => revokeOrDeleteApiKey(victim.apiKey.id, actor, hard),
        /not found/,
      );
    }
  }
  assert.equal((await authenticateApiKey(request(victim.token))).ok, true);
  await revokeOrDeleteApiKey(victim.apiKey.id, admin('rev-b'));
  assert.equal((await authenticateApiKey(request(victim.token))).ok, false);
});

test('routes: an admin key lists, revokes and deletes within its tenant only', async () => {
  const { GET, POST } = await import('../src/app/api/keys/route');
  const { DELETE } = await import('../src/app/api/keys/[id]/route');
  const a = await makeKey('route-a');
  const b = await makeKey('route-b');

  const listed = await (
    await GET(request(a.token, 'http://localhost:3000/api/keys?all=true'))
  ).json();
  assert.deepEqual(
    listed.items.map((k: { id: string }) => k.id),
    [a.apiKey.id],
  );

  for (const query of ['', '?hard=true']) {
    const res = await DELETE(
      request(a.token, `http://localhost:3000/api/keys/${b.apiKey.id}${query}`, 'DELETE'),
      { params: Promise.resolve({ id: b.apiKey.id }) },
    );
    assert.equal(res.status, 404);
  }

  const created = await POST(
    new Request('http://localhost:3000/api/keys', {
      method: 'POST',
      headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'child', tenantId: 'route-b' }),
    }),
  );
  assert.equal(created.status, 201);
  assert.equal((await created.json()).apiKey.tenantId, 'route-a');
});

test('auth: a central key never takes the grants of a key row in another tenant', async () => {
  const { authenticateApiKey, hashApiKey } = await keys();
  const { getSqliteDb } = await import('../src/lib/db/client');
  const { apiKeys } = await import('../src/lib/db/schema.sqlite');
  const token = 'af_live_cross_tenant';
  const now = new Date();
  await getSqliteDb().insert(apiKeys).values({
    id: 'row-cross-tenant',
    name: 'cross-tenant',
    keyPrefix: token,
    keyHash: hashApiKey(token),
    scopes: ['rsch:admin'],
    rateLimitRpm: 60,
    createdAt: now,
    updatedAt: now,
    tenantId: 'central-b',
  });

  const originalFetch = globalThis.fetch;
  process.env.AF_KEYS_URL = 'http://127.0.0.1:9/cross-tenant';
  process.env.AF_KEYS_INTROSPECT_TOKEN = 'test-introspect-token';
  globalThis.fetch = async () =>
    Response.json({
      active: true,
      subject: 'agent-central',
      tenant_id: 'central-a',
      serviceGrants: { 'af-rsch': ['rsch:search:read'] },
    });
  try {
    const res = await authenticateApiKey(request(token));
    assert.equal(res.ok, false);
    assert.equal(!res.ok && res.status, 401);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
});

test('auth: a key bound to a user of another tenant is refused', async () => {
  const { authenticateApiKey } = await keys();
  const { dbRepo } = await import('../src/lib/db/repository');
  const user = await dbRepo.upsertOidcUser({
    oidcSub: 'sub-default-owner',
    issuer: 'https://issuer.example',
    username: 'default-owner',
    email: null,
    name: null,
    groups: ['default-tenant-group'],
    role: 'admin',
  });
  const foreign = await makeKey('owner-b', user.id);
  const res = await authenticateApiKey(request(foreign.token));
  assert.equal(res.ok, false);
  assert.equal(!res.ok && res.status, 401);
});

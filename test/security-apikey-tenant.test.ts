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

/** The ids `GET /api/keys` lists for the actor. */
async function listedIds(actor: Parameters<Awaited<ReturnType<typeof keys>>['listApiKeys']>[1], all = false) {
  const { listApiKeys } = await keys();
  const url = `http://localhost:3000/api/keys${all ? '?all=true' : ''}`;
  const res = await listApiKeys(new Request(url), actor);
  return ((await res.json()) as { items: { id: string }[] }).items.map((k) => k.id);
}

test('list: an admin sees every key of its own tenant and no other', async () => {
  const a = await makeKey('list-a');
  const b = await makeKey('list-b');
  const ids = await listedIds(admin('list-a'), true);
  assert.deepEqual(ids, [a.apiKey.id]);
  assert.ok(!ids.includes(b.apiKey.id));
});

test('list: the same user id in two tenants sees only the current tenant', async () => {
  const a = await makeKey('own-a', 'shared-user');
  await makeKey('own-b', 'shared-user');
  const ids = await listedIds(admin('own-a', 'shared-user'));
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
  const insertRow = async (token: string, revokedAt: Date | null) => {
    const now = new Date();
    await getSqliteDb().insert(apiKeys).values({
      id: `row-${token}`,
      name: 'cross-tenant',
      keyPrefix: token,
      keyHash: hashApiKey(token),
      scopes: ['rsch:admin'],
      rateLimitRpm: 60,
      revokedAt,
      createdAt: now,
      updatedAt: now,
      tenantId: 'central-b',
    });
  };
  await insertRow('af_live_cross_tenant', null);
  await insertRow('af_live_cross_revoked', new Date());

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
    const res = await authenticateApiKey(request('af_live_cross_tenant'));
    assert.ok(res.ok);
    assert.equal(res.actor.tenantId, 'central-a');
    assert.equal(res.actor.role, 'user');
    assert.deepEqual(res.actor.scopes, ['rsch:search:read']);
    assert.notEqual(res.apiKey.id, 'row-af_live_cross_tenant');
    // The row's refusal still holds.
    const revoked = await authenticateApiKey(request('af_live_cross_revoked'));
    assert.equal(revoked.ok, false);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
});

test('auth: a user of another tenant lends a key no groups or admin rights', async () => {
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
  assert.ok(res.ok);
  assert.equal(res.actor.tenantId, 'owner-b');
  assert.equal(res.actor.role, 'user');
  assert.deepEqual(res.actor.groups, []);
  assert.ok(!res.actor.scopes?.includes('rsch:admin'));
});

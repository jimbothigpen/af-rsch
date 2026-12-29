import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, test, vi } from 'vitest';

const safeFetchCalls: Array<{ url: string; options: Record<string, unknown> }> = [];
vi.mock('@agent-fabric/core/net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-fabric/core/net')>();
  return {
    ...actual,
    safeFetch: vi.fn((url: string, options?: Record<string, unknown>) => {
      safeFetchCalls.push({ url, options: options ?? {} });
      return actual.safeFetch(url, options as never);
    }),
  };
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-admin-keys-apikey-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.APP_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.AUTH_SESSION_SECRET = 'test-session-secret-admin-keys-prefs-api-key';
process.env.PUBLIC_URL = 'http://localhost:3000';
delete process.env.AF_KEYS_URL;
delete process.env.AF_KEYS_INTROSPECT_TOKEN;

import { hashPassword } from '@agent-fabric/core/auth';
import { writeAuditLog } from '../src/lib/audit/logger';
import { generateApiKeyToken, hashApiKey } from '../src/lib/auth/apiKeys';
import { getLocalUserStore } from '../src/lib/auth/local';
import { getSessionManager } from '../src/lib/auth/session';
import configManager from '../src/lib/config';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections, getSqliteDb } from '../src/lib/db/client';
import { dbRepo } from '../src/lib/db/repository';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { apiKeys } from '../src/lib/db/schema.sqlite';

let adminKeyToken = '';
let configWriteKeyToken = '';
let searchReadKeyToken = '';
let coreAdminKeyToken = '';
let adminSessionCookie = '';
let regularSessionCookie = '';

async function insertKey(
  name: string,
  scopes: string[],
  owner: { userId?: string; tenantId?: string } = {},
): Promise<string> {
  const token = generateApiKeyToken();
  const db = getSqliteDb();
  const now = new Date();
  await db.insert(apiKeys).values({
    id: crypto.randomUUID(),
    userId: owner.userId ?? null,
    name,
    keyPrefix: token.slice(0, 18),
    keyHash: hashApiKey(token),
    scopes,
    rateLimitRpm: 1000,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: now,
    tenantId: owner.tenantId ?? 'default',
  });
  return token;
}

/** A database user that a key can be bound to. */
async function insertOwner(role: 'admin' | 'user'): Promise<string> {
  const user = await dbRepo.upsertOidcUser({
    oidcSub: `sub-${crypto.randomUUID()}`,
    issuer: 'https://issuer.example',
    username: `key-owner-${role}`,
    email: null,
    name: null,
    groups: [],
    role,
  });
  return user.id;
}

beforeAll(async () => {
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await runMigrations();

  const store = await getLocalUserStore();
  assert.ok(store, 'expected local user store');

  const adminUser = await store.createUser({
    username: 'browser-admin',
    passwordHash: await hashPassword('admin-password-1234'),
    role: 'admin',
    tenantId: 'default',
  });

  const regularUser = await store.createUser({
    username: 'browser-user',
    passwordHash: await hashPassword('user-password-1234'),
    role: 'user',
    tenantId: 'default',
  });

  const sessionManager = getSessionManager();
  const adminSess = await sessionManager.create({
    sub: adminUser.id,
    tenantId: 'default',
    roles: ['admin'],
    authMethod: 'local',
    username: adminUser.username,
  });
  adminSessionCookie = adminSess.setCookie.split(';')[0] ?? '';

  const userSess = await sessionManager.create({
    sub: regularUser.id,
    tenantId: 'default',
    roles: ['user'],
    authMethod: 'local',
    username: regularUser.username,
  });
  regularSessionCookie = userSess.setCookie.split(';')[0] ?? '';

  adminKeyToken = await insertKey('rsch-admin-key', ['rsch:admin']);
  configWriteKeyToken = await insertKey('rsch-config-write-key', ['rsch:config:write']);
  searchReadKeyToken = await insertKey('rsch-search-read-key', ['rsch:search:read']);
  coreAdminKeyToken = await insertKey('core-admin-key', ['core:admin']);
});

afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});


const ORIGIN = 'http://localhost:3000';

type Init = { method?: string; headers?: Record<string, string>; body?: unknown };

function request(url: string, { method = 'GET', headers = {}, body }: Init = {}) {
  return new NextRequest(`${ORIGIN}${url}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function routes() {
  return {
    auth: await import('../src/app/api/admin/auth/route'),
    authTest: await import('../src/app/api/admin/auth/test/route'),
    audit: await import('../src/app/api/admin/audit-logs/route'),
    coreAudit: await import('../src/app/api/audit/route'),
    keys: await import('../src/app/api/keys/route'),
    keyId: await import('../src/app/api/keys/[id]/route'),
    prefs: await import('../src/app/api/user/preferences/route'),
  };
}

/** Every guarded method of the admin and key routes, with one set of headers. */
async function adminCalls(headers: Record<string, string>) {
  const r = await routes();
  const calls: Array<[string, () => Promise<Response>]> = [
    ['GET /admin/auth', () => r.auth.GET(request('/api/admin/auth', { headers }))],
    [
      'POST /admin/auth',
      () => r.auth.POST(request('/api/admin/auth', { method: 'POST', headers, body: {} })),
    ],
    [
      'POST /admin/auth/test',
      () =>
        r.authTest.POST(
          request('/api/admin/auth/test', { method: 'POST', headers, body: {} }),
        ),
    ],
    ['GET /admin/audit-logs', () => r.audit.GET(request('/api/admin/audit-logs', { headers }))],
    ['GET /audit', () => r.coreAudit.GET(request('/api/audit', { headers }))],
    ['GET /keys', () => r.keys.GET(request('/api/keys?all=true', { headers }))],
    [
      'POST /keys',
      () =>
        r.keys.POST(
          request('/api/keys', { method: 'POST', headers, body: { name: 'refused' } }),
        ),
    ],
    [
      'DELETE /keys/[id]',
      () =>
        r.keyId.DELETE(
          request('/api/keys/none', { method: 'DELETE', headers }),
          params('none'),
        ),
    ],
  ];
  return calls;
}

test('rsch:admin API key manages sign-in settings and reads audit logs', async () => {
  const r = await routes();
  for (const headers of [bearer(adminKeyToken), { 'x-api-key': adminKeyToken }]) {
    const get = await r.auth.GET(request('/api/admin/auth', { headers }));
    assert.equal(get.status, 200);

    const post = await r.auth.POST(
      request('/api/admin/auth', { method: 'POST', headers, body: {} }),
    );
    assert.equal(post.status, 200);

    // Past the guard: the empty body is what is refused.
    const probe = await r.authTest.POST(
      request('/api/admin/auth/test', { method: 'POST', headers, body: {} }),
    );
    assert.equal(probe.status, 400);

    const audit = await r.audit.GET(request('/api/admin/audit-logs', { headers }));
    assert.equal(audit.status, 200);

    const coreAudit = await r.coreAudit.GET(request('/api/audit', { headers }));
    assert.equal(coreAudit.status, 200);
  }
});

test('audit logs of an API key are those of its own tenant', async () => {
  const r = await routes();
  await writeAuditLog({
    actor: 'someone',
    authMethod: 'local',
    resourceType: '/api/test',
    action: 'test.create',
    summary: 'row of tenant other',
    tenantId: 'other',
  });
  const read = async (token: string) => {
    const res = await r.audit.GET(
      request('/api/admin/audit-logs', { headers: bearer(token) }),
    );
    assert.equal(res.status, 200);
    const { logs } = (await res.json()) as { logs: Array<{ tenantId: string }> };
    return logs.map((row) => row.tenantId);
  };
  const readCore = async (token: string) => {
    const res = await r.coreAudit.GET(
      request('/api/audit', { headers: bearer(token) }),
    );
    assert.equal(res.status, 200);
    const { items } = (await res.json()) as { items: Array<{ tenantId: string }> };
    return items.map((row) => row.tenantId);
  };
  const otherKey = await insertKey('other-admin-key', ['rsch:admin'], { tenantId: 'other' });
  assert.deepEqual([...new Set(await read(otherKey))], ['other']);
  assert.ok(!(await read(adminKeyToken)).includes('other'));
  assert.deepEqual([...new Set(await readCore(otherKey))], ['other']);
  assert.ok(!(await readCore(adminKeyToken)).includes('other'));
});

test('rsch:admin API key creates, lists and revokes API keys', async () => {
  const r = await routes();
  const headers = bearer(adminKeyToken);

  const created = await r.keys.POST(
    request('/api/keys', {
      method: 'POST',
      headers,
      body: { name: 'made-by-key', scopes: ['rsch:config:write'] },
    }),
  );
  assert.equal(created.status, 201);
  const { apiKey } = (await created.json()) as { apiKey: { id: string; scopes: string[] } };
  assert.deepEqual(apiKey.scopes, ['rsch:config:write']);

  const listed = await r.keys.GET(request('/api/keys?all=true', { headers }));
  assert.equal(listed.status, 200);
  const { items } = (await listed.json()) as { items: Array<{ id: string }> };
  assert.ok(items.some((key) => key.id === apiKey.id));

  const revoked = await r.keyId.DELETE(
    request(`/api/keys/${apiKey.id}`, { method: 'DELETE', headers }),
    params(apiKey.id),
  );
  assert.equal(revoked.status, 200);
});

test('rsch:admin API key reads and changes preferences', async () => {
  const r = await routes();
  const owner = await insertOwner('admin');
  const boundKey = await insertKey('bound-admin-key', ['rsch:admin'], {
    userId: owner,
  });
  for (const [token, theme] of [
    [adminKeyToken, 'light'],
    [boundKey, 'dark'],
  ] as const) {
    const changed = await r.prefs.PATCH(
      request('/api/user/preferences', {
        method: 'PATCH',
        headers: bearer(token),
        body: { theme },
      }),
    );
    assert.equal(changed.status, 200);
    const read = await r.prefs.GET(
      request('/api/user/preferences', { headers: bearer(token) }),
    );
    assert.equal(read.status, 200);
    const body = (await read.json()) as { preferences: { theme?: string } };
    assert.equal(body.preferences.theme, theme);
  }

  // A bound key acts on the preferences of its owner.
  const stored = await dbRepo.findUserById(owner);
  assert.equal(stored?.preferences?.theme, 'dark');
});

test('other API keys get 403, also when bound to a user who is not an admin', async () => {
  const r = await routes();
  const demotedKey = await insertKey('regular-user-admin-key', ['rsch:admin'], {
    userId: await insertOwner('user'),
  });
  for (const [label, token] of [
    ['rsch:config:write', configWriteKeyToken],
    ['rsch:search:read', searchReadKeyToken],
    ['core:admin', coreAdminKeyToken],
    ['rsch:admin of a regular user', demotedKey],
  ] as const) {
    for (const [name, call] of await adminCalls(bearer(token))) {
      assert.equal((await call()).status, 403, `${label} ${name}`);
    }
    const prefs = await r.prefs.GET(
      request('/api/user/preferences', { headers: bearer(token) }),
    );
    assert.equal(prefs.status, 403, `${label} GET /user/preferences`);
  }
});

test('an unknown API key gets 401, even beside an admin session cookie', async () => {
  const headers = { ...bearer('af_rsch_unknown'), cookie: adminSessionCookie, origin: ORIGIN };
  for (const [name, call] of await adminCalls(headers)) {
    assert.equal((await call()).status, 401, name);
  }
});

test('an API key sent with a session cookie is still checked for CSRF', async () => {
  const headers = {
    ...bearer(adminKeyToken),
    cookie: adminSessionCookie,
    origin: 'http://evil.example',
  };
  const r = await routes();
  const post = await r.keys.POST(
    request('/api/keys', { method: 'POST', headers, body: { name: 'cross-site' } }),
  );
  assert.equal(post.status, 403);
});

test('browser session behaviour is unchanged', async () => {
  const r = await routes();

  for (const [name, call] of await adminCalls({})) {
    assert.equal((await call()).status, 401, `anonymous ${name}`);
  }

  const admin = { cookie: adminSessionCookie, origin: ORIGIN };
  const expected: Record<string, number> = {
    'POST /admin/auth/test': 400,
    'POST /keys': 201,
    'DELETE /keys/[id]': 404,
  };
  for (const [name, call] of await adminCalls(admin)) {
    assert.equal((await call()).status, expected[name] ?? 200, `admin ${name}`);
  }

  // A regular user keeps their own keys and gets no admin route.
  const user = { cookie: regularSessionCookie, origin: ORIGIN };
  const userExpected: Record<string, number> = {
    'GET /keys': 200,
    'POST /keys': 201,
    'DELETE /keys/[id]': 404,
  };
  for (const [name, call] of await adminCalls(user)) {
    assert.equal((await call()).status, userExpected[name] ?? 403, `user ${name}`);
  }
  const prefs = await r.prefs.GET(request('/api/user/preferences', { headers: user }));
  assert.equal(prefs.status, 200);
});

test('POST /api/admin/auth/test uses egress public and refuses private/loopback issuer URLs even when outbound.allowPrivate is true', async () => {
  const r = await routes();

  await configManager.hydrateFromDatabase();
  const prevAllowPrivate = configManager.providerSettings?.get('outbound.allowPrivate');
  await configManager.providerSettings?.set('outbound.allowPrivate', 'true');
  safeFetchCalls.length = 0;

  try {
    const res = await r.authTest.POST(
      request('/api/admin/auth/test', {
        method: 'POST',
        headers: bearer(adminKeyToken),
        body: { issuer: 'https://127.0.0.1/' },
      }),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; error?: string };
    assert.equal(body.ok, false);
    assert.match(body.error ?? '', /private or reserved address/i);
    assert.ok(safeFetchCalls.length >= 1);
    for (const call of safeFetchCalls) {
      assert.equal(call.options.egress, 'public');
      assert.equal('allowPrivate' in call.options, false);
    }
  } finally {
    if (prevAllowPrivate === undefined) {
      await configManager.providerSettings?.delete('outbound.allowPrivate');
    } else {
      await configManager.providerSettings?.set('outbound.allowPrivate', prevAllowPrivate);
    }
  }
});

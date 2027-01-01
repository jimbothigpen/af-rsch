import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterAll, beforeAll, test, vi } from 'vitest';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-local-users-apikey-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.APP_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-local-users-api-key';
  process.env.PUBLIC_URL = 'http://localhost:3000';
  delete process.env.AF_KEYS_URL;
  delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  // An env break-glass admin would count as a second active admin.
  delete process.env.LOCAL_ADMIN_USERNAME;
  delete process.env.LOCAL_ADMIN_PASSWORD_HASH;
  return { tmpDir };
});

import { hashPassword } from '@agent-fabric/core/auth';
import { generateApiKeyToken, hashApiKey } from '../src/lib/auth/apiKeys';
import { getLocalUserStore } from '../src/lib/auth/local';
import { getSessionManager } from '../src/lib/auth/session';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections, getSqliteDb } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { apiKeys } from '../src/lib/db/schema.sqlite';

let adminKeyToken = '';
let configWriteKeyToken = '';
let searchReadKeyToken = '';
let coreAdminKeyToken = '';
let adminSessionCookie = '';
let regularSessionCookie = '';
let regularUserId = '';
let adminUserId = '';

async function insertKey(name: string, scopes: string[]): Promise<string> {
  const token = generateApiKeyToken();
  const db = getSqliteDb();
  const now = new Date();
  await db.insert(apiKeys).values({
    id: crypto.randomUUID(),
    userId: null,
    name,
    keyPrefix: token.slice(0, 18),
    keyHash: hashApiKey(token),
    scopes,
    rateLimitRpm: 1000,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: now,
    tenantId: 'default',
  });
  return token;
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
  regularUserId = regularUser.id;

  adminUserId = adminUser.id;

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

test('rsch:admin API key manages local users across /api/auth/local-users* endpoints', async () => {
  const listRoute = await import('../src/app/api/auth/local-users/route');
  const idRoute = await import('../src/app/api/auth/local-users/[id]/route');
  const resetRoute = await import(
    '../src/app/api/auth/local-users/[id]/reset-password/route'
  );
  const passwordRoute = await import('../src/app/api/auth/local-users/password/route');

  // 1. GET /api/auth/local-users with Bearer token
  const listRes = await listRoute.GET(
    new Request('http://localhost:3000/api/auth/local-users', {
      headers: { authorization: `Bearer ${adminKeyToken}` },
    }),
  );
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { items: Array<{ username: string }> };
  assert.ok(listBody.items.some((u) => u.username === 'browser-admin'));

  // 2. POST /api/auth/local-users with x-api-key header
  const createRes = await listRoute.POST(
    new Request('http://localhost:3000/api/auth/local-users', {
      method: 'POST',
      headers: {
        'x-api-key': adminKeyToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        username: 'api-created-user',
        password: 'initial-password-123',
        role: 'user',
      }),
    }),
  );
  assert.equal(createRes.status, 201);
  const createdBody = (await createRes.json()) as { user: { id: string; username: string } };
  const targetId = createdBody.user.id;
  assert.equal(createdBody.user.username, 'api-created-user');

  // 3. PATCH /api/auth/local-users/[id]
  const patchRes = await idRoute.PATCH(
    new Request(`http://localhost:3000/api/auth/local-users/${targetId}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${adminKeyToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ role: 'admin', isActive: false }),
    }),
    { params: Promise.resolve({ id: targetId }) },
  );
  assert.equal(patchRes.status, 200);
  const patchBody = (await patchRes.json()) as {
    user: { id: string; role: string; isActive: boolean };
  };
  assert.equal(patchBody.user.role, 'admin');
  assert.equal(patchBody.user.isActive, false);

  // 4. POST /api/auth/local-users/[id]/reset-password
  const resetRes = await resetRoute.POST(
    new Request(`http://localhost:3000/api/auth/local-users/${targetId}/reset-password`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKeyToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ newPassword: 'reset-password-456' }),
    }),
    { params: Promise.resolve({ id: targetId }) },
  );
  assert.equal(resetRes.status, 200);

  // 5. POST /api/auth/local-users/password (self-service requires local session, rejects API key with 403)
  const selfPwRes = await passwordRoute.POST(
    new Request('http://localhost:3000/api/auth/local-users/password', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminKeyToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        currentPassword: 'initial-password-123',
        newPassword: 'new-password-789',
      }),
    }),
  );
  assert.equal(selfPwRes.status, 403);
});

test('non-admin and foreign-service API keys are rejected with 403 on /api/auth/local-users*', async () => {
  const listRoute = await import('../src/app/api/auth/local-users/route');
  const idRoute = await import('../src/app/api/auth/local-users/[id]/route');
  const resetRoute = await import(
    '../src/app/api/auth/local-users/[id]/reset-password/route'
  );
  const passwordRoute = await import('../src/app/api/auth/local-users/password/route');

  const cases = [
    { label: 'rsch:config:write', token: configWriteKeyToken },
    { label: 'rsch:search:read', token: searchReadKeyToken },
    { label: 'core:admin', token: coreAdminKeyToken },
  ];

  for (const { label, token } of cases) {
    const getRes = await listRoute.GET(
      new Request('http://localhost:3000/api/auth/local-users', {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    assert.equal(getRes.status, 403, `${label} GET /local-users`);

    const postRes = await listRoute.POST(
      new Request('http://localhost:3000/api/auth/local-users', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          username: 'should-fail-user',
          password: 'initial-password-123',
        }),
      }),
    );
    assert.equal(postRes.status, 403, `${label} POST /local-users`);

    const patchRes = await idRoute.PATCH(
      new Request(`http://localhost:3000/api/auth/local-users/${regularUserId}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ isActive: false }),
      }),
      { params: Promise.resolve({ id: regularUserId }) },
    );
    assert.equal(patchRes.status, 403, `${label} PATCH /local-users/[id]`);

    const resetRes = await resetRoute.POST(
      new Request(
        `http://localhost:3000/api/auth/local-users/${regularUserId}/reset-password`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ newPassword: 'reset-password-456' }),
        },
      ),
      { params: Promise.resolve({ id: regularUserId }) },
    );
    assert.equal(resetRes.status, 403, `${label} POST /local-users/[id]/reset-password`);

    const pwRes = await passwordRoute.POST(
      new Request('http://localhost:3000/api/auth/local-users/password', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          currentPassword: 'user-password-1234',
          newPassword: 'new-password-4567',
        }),
      }),
    );
    assert.equal(pwRes.status, 403, `${label} POST /local-users/password`);
  }
});

test('browser session behaviour remains unchanged on /api/auth/local-users*', async () => {
  const listRoute = await import('../src/app/api/auth/local-users/route');
  const idRoute = await import('../src/app/api/auth/local-users/[id]/route');
  const resetRoute = await import(
    '../src/app/api/auth/local-users/[id]/reset-password/route'
  );
  const passwordRoute = await import('../src/app/api/auth/local-users/password/route');

  // Admin browser session works
  const adminList = await listRoute.GET(
    new Request('http://localhost:3000/api/auth/local-users', {
      headers: { cookie: adminSessionCookie },
    }),
  );
  assert.equal(adminList.status, 200);

  const adminPatch = await idRoute.PATCH(
    new Request(`http://localhost:3000/api/auth/local-users/${regularUserId}`, {
      method: 'PATCH',
      headers: {
        cookie: adminSessionCookie,
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Updated By Browser Admin' }),
    }),
    { params: Promise.resolve({ id: regularUserId }) },
  );
  assert.equal(adminPatch.status, 200);

  // Regular browser user gets 403 on admin routes
  const userList = await listRoute.GET(
    new Request('http://localhost:3000/api/auth/local-users', {
      headers: { cookie: regularSessionCookie },
    }),
  );
  assert.equal(userList.status, 403);

  const userReset = await resetRoute.POST(
    new Request(
      `http://localhost:3000/api/auth/local-users/${regularUserId}/reset-password`,
      {
        method: 'POST',
        headers: {
          cookie: regularSessionCookie,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ newPassword: 'reset-password-456' }),
      },
    ),
    { params: Promise.resolve({ id: regularUserId }) },
  );
  assert.equal(userReset.status, 403);

  // Regular browser user can still change own password
  const userSelfPw = await passwordRoute.POST(
    new Request('http://localhost:3000/api/auth/local-users/password', {
      method: 'POST',
      headers: {
        cookie: regularSessionCookie,
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        currentPassword: 'user-password-1234',
        newPassword: 'user-password-5678',
      }),
    }),
  );
  assert.equal(userSelfPw.status, 200);
});

/**
 * PATCHes the only active admin and checks the refusal left the account as it
 * was. The row is restored afterwards so one failure cannot cascade.
 */
async function assertAdminPatchRefused(
  auth: 'session' | 'api-key',
  patch: { role?: 'user'; isActive?: false },
  status: number,
  error: string,
): Promise<void> {
  const idRoute = await import('../src/app/api/auth/local-users/[id]/route');
  const store = await getLocalUserStore();
  assert.ok(store?.findById && store.updateUser, 'expected a writable user store');

  let headers: Record<string, string> = { authorization: `Bearer ${adminKeyToken}` };
  if (auth === 'session') {
    const session = await getSessionManager().create({
      sub: adminUserId,
      tenantId: 'default',
      roles: ['admin'],
      authMethod: 'local',
      username: 'browser-admin',
    });
    headers = {
      cookie: session.setCookie.split(';')[0] ?? '',
      origin: 'http://localhost:3000',
    };
  }

  try {
    const res = await idRoute.PATCH(
      new Request(`http://localhost:3000/api/auth/local-users/${adminUserId}`, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      }),
      { params: Promise.resolve({ id: adminUserId }) },
    );
    assert.equal(res.status, status);
    assert.equal(((await res.json()) as { error: string }).error, error);

    const after = await store.findById(adminUserId, 'default');
    assert.equal(after?.role, 'admin');
    assert.equal(after?.isActive, true);
  } finally {
    await store.updateUser(adminUserId, { role: 'admin', isActive: true }, 'default');
  }
}

test('an admin cannot disable their own account (cannot_disable_self)', async () => {
  await assertAdminPatchRefused('session', { isActive: false }, 400, 'cannot_disable_self');
});

test('an admin cannot demote their own account (cannot_demote_self)', async () => {
  await assertAdminPatchRefused('session', { role: 'user' }, 400, 'cannot_demote_self');
});

test('the last active admin cannot be disabled or demoted (last_active_admin)', async () => {
  // An unbound API key is not "self", so only the last-admin guard applies.
  await assertAdminPatchRefused('api-key', { isActive: false }, 409, 'last_active_admin');
  await assertAdminPatchRefused('api-key', { role: 'user' }, 409, 'last_active_admin');
});

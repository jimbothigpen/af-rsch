import assert from 'node:assert/strict';
import { afterAll, beforeAll, beforeEach, test, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { hashPassword } from '@agent-fabric/core/auth';

await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-contract-'));
  process.env.DB_BACKEND = 'sqlite';
  process.env.AF_RSCH_DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  delete process.env.PUBLIC_URL;
});

import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';
import { createAuthSession, SESSION_COOKIE_NAME } from '../src/lib/auth/session';

const ORIGIN = 'http://localhost:3000';
const ENV_KEYS = [
  'AUTH_MODE',
  'HOSTNAME',
  'LOCAL_LOGIN_ENABLED',
  'LOCAL_ADMIN_USERNAME',
  'LOCAL_ADMIN_PASSWORD_HASH',
  'OIDC_ENABLED',
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
];
let adminHash = '';

beforeAll(async () => {
  adminHash = await hashPassword('s3cret-pass');
  resetMigrationsState();
  await runMigrations();
});
beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.LOCAL_ADMIN_USERNAME = 'admin';
  process.env.LOCAL_ADMIN_PASSWORD_HASH = adminHash;
});
afterAll(async () => {
  for (const key of ENV_KEYS) delete process.env[key];
  await closeDbConnections();
});

/** No local user and the explicit open-dev mode. */
function openDev() {
  delete process.env.LOCAL_ADMIN_USERNAME;
  delete process.env.LOCAL_ADMIN_PASSWORD_HASH;
  process.env.AUTH_MODE = 'open-dev';
  process.env.HOSTNAME = '127.0.0.1';
}

async function capabilities() {
  const { GET } = await import('../src/app/api/auth/capabilities/route');
  const res = await GET(new Request(`${ORIGIN}/api/auth/capabilities`));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  return res.json();
}

test('capabilities answers local, oidc and bootstrap beside the names the UI reads', async () => {
  assert.deepEqual(await capabilities(), {
    local: true,
    oidc: false,
    bootstrap: false,
    localEnabled: true,
    oidcEnabled: false,
    openDev: false,
  });

  process.env.LOCAL_LOGIN_ENABLED = 'false';
  process.env.OIDC_ENABLED = 'true';
  assert.deepEqual(await capabilities(), {
    local: false,
    oidc: true,
    bootstrap: false,
    localEnabled: false,
    oidcEnabled: true,
    openDev: false,
  });
});

test('capabilities keeps openDev', async () => {
  openDev();
  const body = await capabilities();
  assert.equal(body.openDev, true);
  assert.equal(body.bootstrap, false);
});

async function session(cookie?: string, method = 'GET') {
  const { GET } = await import('../src/app/api/auth/session/route');
  return GET(
    new Request(`${ORIGIN}/api/auth/session`, {
      method,
      headers: cookie ? { cookie } : {},
    }),
  );
}
const cookieFor = (token: string) => `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;

test('a signed-out session answers user null', async () => {
  const res = await session();
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  assert.deepEqual(await res.json(), { authenticated: false, user: null, openDev: false });
  assert.equal((await session(undefined, 'HEAD')).status, 200);

  openDev();
  assert.deepEqual(await (await session()).json(), {
    authenticated: false,
    user: null,
    openDev: true,
  });
});

test('a signed-in session keeps the user and actor fields', async () => {
  const user = await dbRepo.upsertOidcUser({
    oidcSub: 's-contract',
    issuer: 'https://idp.example',
    username: 'contract',
    groups: ['admins'],
    role: 'admin',
  });
  const { rawToken } = await createAuthSession(user);
  const body = await (await session(cookieFor(rawToken))).json();
  assert.equal(body.authenticated, true);
  assert.equal(body.user.username, 'contract');
  assert.deepEqual(body.actor, {
    subject: user.id,
    tenantId: 'default',
    authMethod: 'oidc',
    roles: ['admin'],
  });
});

test('a revoked local session answers 401 with user null and clears the cookie', async () => {
  const { POST } = await import('../src/app/api/auth/login/route');
  const login = await POST(
    new Request(`${ORIGIN}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, host: 'localhost:3000' },
      body: JSON.stringify({ username: 'admin', password: 's3cret-pass' }),
    }),
  );
  assert.equal(login.status, 200);
  const [cookie] = (login.headers.get('set-cookie') ?? '').split(';');

  const signedIn = await (await session(cookie)).json();
  assert.equal(signedIn.actor.authMethod, 'local');
  assert.ok('user' in signedIn);

  delete process.env.LOCAL_ADMIN_USERNAME;
  delete process.env.LOCAL_ADMIN_PASSWORD_HASH;
  const res = await session(cookie);
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.authenticated, false);
  assert.equal(body.user, null);
  assert.equal(body.error, 'unauthorized');
  assert.match(res.headers.get('set-cookie') ?? '', /Max-Age=0/);
});

async function callback(query: string) {
  const { GET } = await import('../src/app/api/auth/oidc/callback/route');
  return GET(new NextRequest(`${ORIGIN}/api/auth/oidc/callback${query}`));
}

test('the OIDC callback redirects with 302', async () => {
  const off = await callback('');
  assert.equal(off.status, 302);
  assert.equal(off.headers.get('location'), `${ORIGIN}/?authError=not_configured`);

  process.env.OIDC_ENABLED = 'true';
  process.env.OIDC_ISSUER = 'https://idp.example';
  process.env.OIDC_CLIENT_ID = 'client';
  const badState = await callback('?code=c&state=s');
  assert.equal(badState.status, 302);
  assert.equal(badState.headers.get('location'), `${ORIGIN}/?authError=invalid_state`);
});

test('an unsupported audit method answers 405 before sign-in; GET still needs it', async () => {
  const { GET, PUT } = await import('../src/app/api/audit/route');
  const request = (method: string, headers?: Record<string, string>) =>
    new NextRequest(`${ORIGIN}/api/audit`, { method, headers });

  for (const headers of [undefined, { authorization: 'Bearer not-a-key' }]) {
    const res = await PUT(request('PUT', headers));
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET');
    assert.equal((await res.json()).error, 'method_not_allowed');
  }
  assert.equal((await GET(request('GET'))).status, 401);
});

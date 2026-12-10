import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '@agent-fabric/core/auth';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-auth-local-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
delete process.env.OIDC_ENABLED;

const ENV_KEYS = [
  'LOCAL_ADMIN_USERNAME',
  'LOCAL_ADMIN_PASSWORD',
  'LOCAL_ADMIN_PASSWORD_HASH',
] as const;

function clearLocalEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

function setPlaintextEnv(username = 'admin', password = 's3cret-pass') {
  clearLocalEnv();
  process.env.LOCAL_ADMIN_USERNAME = username;
  process.env.LOCAL_ADMIN_PASSWORD = password;
}

function postLocal(body: unknown, ip = '192.0.2.1') {
  const { POST } = require('../src/app/api/auth/local/route') as typeof import('../src/app/api/auth/local/route');
  const req = new Request('http://localhost/api/auth/local', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': ip,
      origin: 'http://localhost',
      host: 'localhost',
    },
    body: JSON.stringify(body),
  });
  return POST(req as never);
}

test('local auth config: disabled without env credentials', async () => {
  clearLocalEnv();
  const { getLocalAdminConfig, isLocalAuthEnabled, verifyLocalAdmin } = await import(
    '../src/lib/auth/local'
  );
  assert.equal(getLocalAdminConfig(), null);
  assert.equal(isLocalAuthEnabled(), false);
  assert.equal(await verifyLocalAdmin('admin', 'whatever'), false);
});

test('local auth config: enabled by plaintext or hash, username-only is not enough', async () => {
  const { getLocalAdminConfig, isLocalAuthEnabled } = await import('../src/lib/auth/local');

  clearLocalEnv();
  process.env.LOCAL_ADMIN_USERNAME = 'admin';
  assert.equal(isLocalAuthEnabled(), false);

  process.env.LOCAL_ADMIN_PASSWORD_HASH = 'scrypt$16384$8$1$c2FsdA==$aGFzaA==';
  assert.equal(isLocalAuthEnabled(), true);
  assert.equal(getLocalAdminConfig()?.passwordHash, process.env.LOCAL_ADMIN_PASSWORD_HASH);

  clearLocalEnv();
  process.env.LOCAL_ADMIN_USERNAME = 'admin';
  process.env.LOCAL_ADMIN_PASSWORD = 's3cret-pass';
  assert.equal(isLocalAuthEnabled(), true);
  assert.equal(getLocalAdminConfig()?.password, 's3cret-pass');
});

test('verifyLocalAdmin: plaintext comparison and wrong username/password rejection', async () => {
  const { verifyLocalAdmin } = await import('../src/lib/auth/local');
  setPlaintextEnv('admin', 's3cret-pass');

  assert.equal(await verifyLocalAdmin('admin', 's3cret-pass'), true);
  assert.equal(await verifyLocalAdmin('admin', 'wrong'), false);
  assert.equal(await verifyLocalAdmin('root', 's3cret-pass'), false);
  assert.equal(await verifyLocalAdmin('', ''), false);
  clearLocalEnv();
});

test('verifyLocalAdmin: scrypt hash verification', async () => {
  const { verifyLocalAdmin } = await import('../src/lib/auth/local');
  clearLocalEnv();
  process.env.LOCAL_ADMIN_USERNAME = 'admin';
  process.env.LOCAL_ADMIN_PASSWORD_HASH = await hashPassword('hashed-pass');

  assert.equal(await verifyLocalAdmin('admin', 'hashed-pass'), true);
  assert.equal(await verifyLocalAdmin('admin', 'nope'), false);
  clearLocalEnv();
});

test('capabilities route: reports localEnabled and is no-store', async () => {
  const { GET } = await import('../src/app/api/auth/capabilities/route');

  clearLocalEnv();
  const off = await GET();
  assert.equal(off.headers.get('cache-control')?.includes('no-store'), true);
  const offBody = await off.json();
  assert.equal(offBody.localEnabled, false);

  setPlaintextEnv();
  const on = await GET();
  const onBody = await on.json();
  assert.equal(onBody.localEnabled, true);
  clearLocalEnv();
});

test('local route: 404 when local auth is disabled', async () => {
  clearLocalEnv();
  const res = await postLocal({ username: 'admin', password: 'x' }, '192.0.2.2');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'local_auth_disabled');
});

test('local route: rejects bad credentials with 401 and no cookie', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  setPlaintextEnv();

  const res = await postLocal({ username: 'admin', password: 'bad' }, '192.0.2.3');
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, 'invalid_credentials');
  assert.equal(res.headers.get('set-cookie'), null);
});

test('local route: sets af_rsch_session cookie with admin role on success', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  setPlaintextEnv();

  const res = await postLocal({ username: 'admin', password: 's3cret-pass' }, '192.0.2.4');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.user.role, 'admin');

  const cookie = res.headers.get('set-cookie') || '';
  assert.match(cookie, /af_rsch_session=/);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Path=\//);

  const { getAuthContext } = await import('../src/lib/auth/session');
  const raw = cookie.split(';')[0].split('=').slice(1).join('=');
  const req = new Request('http://localhost/', {
    headers: { cookie: `af_rsch_session=${raw}` },
  });
  process.env.OIDC_ENABLED = 'true';
  try {
    const ctx = await getAuthContext(req);
    assert.equal(ctx.authenticated, true);
    assert.equal(ctx.user?.role, 'admin');
    assert.equal(ctx.user?.username, 'admin');
  } finally {
    delete process.env.OIDC_ENABLED;
  }
  clearLocalEnv();
});

test('local route: rate limits repeated attempts', async () => {
  setPlaintextEnv();
  let last: Response | null = null;
  for (let i = 0; i < 12; i += 1) {
    last = await postLocal({ username: 'admin', password: 'bad' }, '192.0.2.5');
  }
  assert.equal(last?.status, 429);
  assert.equal((await last!.json()).error, 'rate_limited');
  clearLocalEnv();
});

test('local route: GET is method not allowed', async () => {
  const { GET } = await import('../src/app/api/auth/local/route');
  const res = await GET();
  assert.equal(res.status, 405);
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

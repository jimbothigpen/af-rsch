import { afterAll, test } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { hashPassword, verifyPassword } from '@agent-fabric/core/auth';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-auth-local-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
delete process.env.OIDC_ENABLED;

const ENV_KEYS = [
  'LOCAL_LOGIN_ENABLED',
  'LOCAL_ADMIN_USERNAME',
  'LOCAL_ADMIN_PASSWORD',
  'LOCAL_ADMIN_PASSWORD_HASH',
  'AUTH_MODE',
  'AUTH_OPEN_DEV_ALLOW_REMOTE',
  'HOSTNAME',
] as const;

function clearLocalEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

async function setAdminEnv(username = 'admin', password = 's3cret-pass') {
  clearLocalEnv();
  process.env.LOCAL_ADMIN_USERNAME = username;
  process.env.LOCAL_ADMIN_PASSWORD_HASH = await hashPassword(password);
}

async function postLocal(body: unknown, ip = '192.0.2.1') {
  const { POST } = await import('../src/app/api/auth/login/route');
  const req = new Request('http://localhost/api/auth/login', {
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

test('local auth config: break-glass enabled by default, opt-out via LOCAL_LOGIN_ENABLED=false', async () => {
  clearLocalEnv();
  const { getLocalAdminConfig, isLocalAuthEnabled, verifyLocalAdmin } = await import(
    '../src/lib/auth/local'
  );
  assert.equal(getLocalAdminConfig(), null);
  assert.equal(isLocalAuthEnabled(), true);
  assert.equal(await verifyLocalAdmin('admin', 'whatever'), false);

  process.env.LOCAL_LOGIN_ENABLED = 'false';
  assert.equal(isLocalAuthEnabled(), false);
  process.env.LOCAL_LOGIN_ENABLED = 'true';
  assert.equal(isLocalAuthEnabled(), true);
  clearLocalEnv();
});

test('local auth config: credentials present by hash only, username-only is not enough', async () => {
  const { getLocalAdminConfig } = await import('../src/lib/auth/local');

  clearLocalEnv();
  process.env.LOCAL_ADMIN_USERNAME = 'admin';
  assert.equal(getLocalAdminConfig(), null);

  process.env.LOCAL_ADMIN_PASSWORD = 's3cret-pass';
  assert.equal(getLocalAdminConfig(), null);

  process.env.LOCAL_ADMIN_PASSWORD_HASH = 'scrypt$16384$8$1$c2FsdA==$aGFzaA==';
  assert.equal(getLocalAdminConfig()?.passwordHash, process.env.LOCAL_ADMIN_PASSWORD_HASH);
  clearLocalEnv();
});

test('clear LOCAL_ADMIN_PASSWORD does not sign in', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { verifyLocalAdmin } = await import('../src/lib/auth/local');
  clearLocalEnv();
  process.env.LOCAL_ADMIN_USERNAME = 'admin';
  process.env.LOCAL_ADMIN_PASSWORD = 's3cret-pass';

  assert.equal(await verifyLocalAdmin('admin', 's3cret-pass'), false);
  const res = await postLocal({ username: 'admin', password: 's3cret-pass' }, '192.0.2.30');
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('set-cookie'), null);
  clearLocalEnv();
});

async function startError(): Promise<Error> {
  const { assertAuthConfigured } = await import('../src/lib/auth/config');
  try {
    await assertAuthConfigured('127.0.0.1');
  } catch (error) {
    return error as Error;
  }
  assert.fail('the start check accepted the configuration');
}

test('start check: a clear LOCAL_ADMIN_PASSWORD stops the start, also beside a hash or OIDC', async () => {
  const secret = 'clear-secret-value';
  const file = path.join(tmpDir, 'clear-password');
  fs.writeFileSync(file, `${secret}\n`);

  for (const setup of [
    async () => {
      process.env.LOCAL_ADMIN_PASSWORD = secret;
    },
    async () => {
      await setAdminEnv();
      process.env.LOCAL_ADMIN_PASSWORD = secret;
    },
    async () => {
      process.env.OIDC_ENABLED = 'true';
      process.env.LOCAL_LOGIN_ENABLED = 'false';
      process.env.LOCAL_ADMIN_PASSWORD = secret;
    },
    async () => {
      process.env.LOCAL_ADMIN_PASSWORD_FILE = file;
    },
  ]) {
    clearLocalEnv();
    await setup();
    try {
      const { message } = await startError();
      assert.match(message, /LOCAL_ADMIN_PASSWORD_HASH/);
      assert.match(message, /scrypt/);
      assert.ok(!message.includes(secret), 'the message must not show the password');
    } finally {
      delete process.env.OIDC_ENABLED;
      delete process.env.LOCAL_ADMIN_PASSWORD_FILE;
      clearLocalEnv();
    }
  }
});

test('start check: the command in the message makes a hash that signs in', async () => {
  clearLocalEnv();
  process.env.LOCAL_ADMIN_PASSWORD = 'unused';
  const command = (await startError()).message.split('\n').find((l) => l.startsWith('read '));
  clearLocalEnv();
  assert.ok(command, 'the message must hold the command on its own line');
  const password = 'a "quoted" $HOME password';
  const hash = execFileSync('bash', ['-c', command], { input: `${password}\n` })
    .toString()
    .trim();
  assert.equal(await verifyPassword(password, hash), true);
});

test('register(): a weak clear password in production stops with the hash message', async () => {
  const { register } = await import('../src/instrumentation');
  clearLocalEnv();
  const env = process.env as Record<string, string | undefined>;
  const before = {
    NEXT_RUNTIME: env.NEXT_RUNTIME,
    NODE_ENV: env.NODE_ENV,
    AF_TEST_ALLOW_LOCAL_STATE: env.AF_TEST_ALLOW_LOCAL_STATE,
  };
  env.NEXT_RUNTIME = 'nodejs';
  env.NODE_ENV = 'production';
  env.AF_TEST_ALLOW_LOCAL_STATE = 'true';
  env.LOCAL_ADMIN_PASSWORD = 'change-me';
  try {
    await assert.rejects(() => register(), /LOCAL_ADMIN_PASSWORD_HASH/);
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    clearLocalEnv();
  }
});

test('start check: users only in the database count as configured', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { getLocalUserStore } = await import('../src/lib/auth/local');
  const { getAuthMode, assertAuthConfigured } = await import('../src/lib/auth/config');
  clearLocalEnv();

  assert.match((await startError()).message, /No authentication is configured/);
  assert.equal((await getAuthMode('127.0.0.1')).configured, false);

  const store = await getLocalUserStore();
  const user = await store!.createUser!({
    username: 'db-only',
    passwordHash: await hashPassword('db-only-pass'),
    role: 'admin',
  });
  try {
    assert.equal((await assertAuthConfigured('127.0.0.1')).reason, 'local-user');
    assert.equal((await getAuthMode('127.0.0.1')).configured, true);

    process.env.LOCAL_LOGIN_ENABLED = 'false';
    assert.match((await startError()).message, /No authentication is configured/);
  } finally {
    const { getCoreDbClient } = await import('../src/lib/db/client');
    const client = getCoreDbClient();
    assert.equal(client.backend, 'sqlite');
    if (client.backend === 'sqlite') {
      client.sqlite.prepare('DELETE FROM local_users WHERE id = ?').run(user.id);
    }
    clearLocalEnv();
  }
});

test('verifyLocalAdmin: scrypt hash verification', async () => {
  const { verifyLocalAdmin } = await import('../src/lib/auth/local');
  clearLocalEnv();
  process.env.LOCAL_ADMIN_USERNAME = 'admin';
  process.env.LOCAL_ADMIN_PASSWORD_HASH = await hashPassword('hashed-pass');

  assert.equal(await verifyLocalAdmin('admin', 'hashed-pass'), true);
  assert.equal(await verifyLocalAdmin('admin', 'nope'), false);
  assert.equal(await verifyLocalAdmin('root', 'hashed-pass'), false);
  assert.equal(await verifyLocalAdmin('', ''), false);
  clearLocalEnv();
});

test('verifyLocalAdmin: unknown and known usernames cost the same scrypt work', async () => {
  const { verifyLocalAdmin } = await import('../src/lib/auth/local');
  clearLocalEnv();
  process.env.LOCAL_ADMIN_USERNAME = 'admin';
  // Non-default params (N=16384): fast enough for a test but a real scrypt cost.
  // A mismatch between the dummy verify's params and the stored hash's params
  // makes the two paths differ by ~8x, which is the leak this asserts against.
  process.env.LOCAL_ADMIN_PASSWORD_HASH = await hashPassword(
    'hashed-pass',
    { N: 16_384, r: 8, p: 1, keylen: 64 },
  );

  // Record what each verify asks of scrypt instead of timing it: wall-clock
  // ratios depend on host load, the calls and their parameters do not.
  const realScrypt = crypto.scrypt;
  const calls: Array<Record<'N' | 'r' | 'p' | 'keylen' | 'saltLength', number>> = [];
  const recordingScrypt = (...args: unknown[]) => {
    const [, salt, keylen, options] = args as [
      unknown,
      Buffer,
      number,
      { N: number; r: number; p: number },
    ];
    const { N, r, p } = options;
    calls.push({ N, r, p, keylen, saltLength: salt.length });
    return (realScrypt as (...a: unknown[]) => void)(...args);
  };

  const scryptCalls = async (user: string) => {
    calls.length = 0;
    assert.equal(await verifyLocalAdmin(user, 'wrong-password'), false);
    return [...calls];
  };

  try {
    crypto.scrypt = recordingScrypt as typeof crypto.scrypt;
    // Core is ESM and imports `{ scrypt }` by name; push the wrapper to it.
    syncBuiltinESMExports();

    // Core builds its dummy hash on the first unknown username per params and
    // caches it (one extra scrypt, once per process). Warm up before counting.
    await scryptCalls('not-the-admin');

    const known = await scryptCalls('admin');
    const unknown = await scryptCalls('not-the-admin');

    assert.equal(known.length, 1, 'known username must cost one scrypt call');
    assert.equal(unknown.length, 1, 'unknown username must cost one scrypt call');
    assert.deepEqual(unknown, known);
  } finally {
    crypto.scrypt = realScrypt;
    syncBuiltinESMExports();
    clearLocalEnv();
  }
});

test('capabilities route: defaults localEnabled to true, respects LOCAL_LOGIN_ENABLED=false', async () => {
  const { GET } = await import('../src/app/api/auth/capabilities/route');

  clearLocalEnv();
  const off = await GET(new Request('http://localhost/api/auth/capabilities'));
  assert.equal(off.headers.get('cache-control')?.includes('no-store'), true);
  assert.equal((await off.json()).localEnabled, true);

  process.env.LOCAL_LOGIN_ENABLED = 'false';
  const disabled = await GET(new Request('http://localhost/api/auth/capabilities'));
  assert.equal((await disabled.json()).localEnabled, false);

  clearLocalEnv();
  await setAdminEnv();
  const on = await GET(new Request('http://localhost/api/auth/capabilities'));
  assert.equal((await on.json()).localEnabled, true);
  clearLocalEnv();
});

test('local route: 403 local_login_disabled before the limiter when LOCAL_LOGIN_ENABLED=false', async () => {
  clearLocalEnv();
  process.env.LOCAL_LOGIN_ENABLED = 'false';
  const res = await postLocal({ username: 'admin', password: 'x' }, '192.0.2.2');
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'local_login_disabled');
  clearLocalEnv();
});

test('local route: 401 (not 404) when enabled but credentials are unset', async () => {
  clearLocalEnv();
  const res = await postLocal({ username: 'admin', password: 'x' }, '192.0.2.6');
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, 'invalid_credentials');
  assert.equal(res.headers.get('set-cookie'), null);
});

test('local route: rejects bad credentials with 401 and no cookie', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  await setAdminEnv();

  const res = await postLocal({ username: 'admin', password: 'bad' }, '192.0.2.3');
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, 'invalid_credentials');
  assert.equal(res.headers.get('set-cookie'), null);
});

test('local route: sets af_rsch_session cookie with admin role on success', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  await setAdminEnv();

  const res = await postLocal({ username: 'admin', password: 's3cret-pass' }, '192.0.2.4');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.authenticated, true);
  assert.equal(body.user.role, 'admin');

  const cookie = res.headers.get('set-cookie') || '';
  assert.match(cookie, /af_rsch_session=/);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Path=\//);

  const { getAuthContext } = await import('../src/lib/auth/session');
  const [pair] = cookie.split(';');
  assert.ok(pair);
  const raw = pair.split('=').slice(1).join('=');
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
    process.env.OIDC_ENABLED = 'false';
  process.env.HOSTNAME = '127.0.0.1';
  delete process.env.AUTH_MODE;
  delete process.env.AUTH_OPEN_DEV_ALLOW_REMOTE;
  }
  clearLocalEnv();
});

test('local route: rate limits repeated attempts', async () => {
  await setAdminEnv();
  let last: Response | null = null;
  for (let i = 0; i < 12; i += 1) {
    last = await postLocal({ username: 'admin', password: 'bad' }, '192.0.2.5');
  }
  assert.equal(last?.status, 429);
  assert.equal((await last!.json()).error, 'rate_limited');
  clearLocalEnv();
});

test('auth guards: OIDC-off anonymous callers are rejected while a local admin session works', async () => {
  const { requireAdmin, requireAuth } = await import('../src/lib/auth/session');
  const username = `admin-session-${Date.now()}`;
  clearLocalEnv();
  delete process.env.AUTH_MODE;
  process.env.OIDC_ENABLED = 'false';

  const anonymous = new Request('http://localhost/api/config');
  const auth = await requireAuth(anonymous);
  assert.equal(auth.ok, false);
  if (!auth.ok) assert.equal(auth.response.status, 401);
  const admin = await requireAdmin(anonymous);
  assert.equal(admin.ok, false);
  if (!admin.ok) assert.equal(admin.response.status, 401);

  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  await setAdminEnv(username);
  const login = await postLocal({ username, password: 's3cret-pass' }, '192.0.2.8');
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie') || '';
  const [pair] = cookie.split(';');
  assert.ok(pair);
  const session = await requireAdmin(
    new Request('http://localhost/api/config', {
      headers: { cookie: pair },
    }),
  );
  assert.equal(session.ok, true);
  if (session.ok) assert.equal(session.user?.role, 'admin');
  clearLocalEnv();
});

test('auth mode: explicit open-dev requires core local topology restrictions', async () => {
  const { getAuthMode } = await import('../src/lib/auth/config');
  clearLocalEnv();
  process.env.AUTH_MODE = 'open-dev';
  process.env.OIDC_ENABLED = 'false';

  const safe = await getAuthMode('127.0.0.1');
  assert.equal(safe.mode, 'open-dev');
  await assert.rejects(() => getAuthMode('0.0.0.0'), /non-loopback bind/);
  process.env.AUTH_OPEN_DEV_ALLOW_REMOTE = 'true';
  const overridden = await getAuthMode('0.0.0.0');
  assert.equal(overridden.mode, 'open-dev');

  delete process.env.AUTH_MODE;
  delete process.env.AUTH_OPEN_DEV_ALLOW_REMOTE;
});

test('auth mode: ordinary actor helpers never become admin only because OIDC is off', async () => {
  const { actorFromAuth } = await import('../src/lib/rag/service');
  const actor = actorFromAuth({
    oidcEnabled: false,
    user: {
      id: 'ordinary',
      groups: [],
      role: 'user',
      tenantId: 'tenant-a',
    },
  });
  assert.equal(actor.role, 'user');
  assert.equal(actor.tenantId, 'tenant-a');
});

test('local route: guardLoginRequest rejects cross-site Origin with 403 and non-JSON with 415', async () => {
  const { POST } = await import('../src/app/api/auth/login/route');
  clearLocalEnv();
  await setAdminEnv();

  const crossSite = await POST(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://evil.example',
        host: 'localhost',
      },
      body: JSON.stringify({ username: 'admin', password: 's3cret-pass' }),
    }),
  );
  assert.equal(crossSite.status, 403);
  assert.equal((await crossSite.json()).error, 'csrf_origin_mismatch');
  assert.equal(crossSite.headers.get('cache-control'), 'no-store');

  const wrongMedia = await POST(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        origin: 'http://localhost',
        host: 'localhost',
      },
      body: 'username=admin&password=s3cret-pass',
    }),
  );
  assert.equal(wrongMedia.status, 415);
  assert.equal((await wrongMedia.json()).error, 'unsupported_media_type');
  clearLocalEnv();
});

async function signOut(cookie: string) {
  const { POST } = await import('../src/app/api/auth/logout/route');
  return POST(
    new Request('http://localhost/api/auth/logout', {
      method: 'POST',
      headers: { cookie, origin: 'http://localhost', host: 'localhost' },
    }),
  );
}

async function isSignedIn(cookie: string): Promise<boolean> {
  const { getAuthContext } = await import('../src/lib/auth/session');
  const req = new Request('http://localhost/api/config', { headers: { cookie } });
  return (await getAuthContext(req)).authenticated;
}

async function localCookie(ip: string): Promise<string> {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const username = `signout-${ip}`;
  await setAdminEnv(username);
  const res = await postLocal({ username, password: 's3cret-pass' }, ip);
  assert.equal(res.status, 200);
  const [pair] = (res.headers.get('set-cookie') || '').split(';');
  assert.ok(pair);
  return pair;
}

async function oidcCookie(): Promise<string> {
  const { dbRepo } = await import('../src/lib/db/repository');
  const { createAuthSession, SESSION_COOKIE_NAME } = await import('../src/lib/auth/session');
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const user = await dbRepo.upsertOidcUser({
    oidcSub: 'signout-oidc',
    issuer: 'https://issuer.example.test',
    username: 'signout-oidc',
    email: null,
    name: null,
    groups: [],
    role: 'user',
  });
  const { rawToken } = await createAuthSession(user);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`;
}

test('sign-out: a copied env-admin session cookie is refused afterwards', async () => {
  const cookie = await localCookie('192.0.2.20');
  assert.equal(await isSignedIn(cookie), true);
  assert.equal((await signOut(cookie)).status, 204);
  assert.equal(await isSignedIn(cookie), false);
  clearLocalEnv();
});

test('sign-out: a copied OIDC session cookie is refused afterwards', async () => {
  clearLocalEnv();
  const cookie = await oidcCookie();
  assert.equal(await isSignedIn(cookie), true);
  assert.equal((await signOut(cookie)).status, 204);
  assert.equal(await isSignedIn(cookie), false);
});

test('csrf: a session cookie with a foreign bearer key does not pass, for both kinds of users', async () => {
  const { enforceCsrf } = await import('../src/lib/auth/session');
  for (const cookie of [await localCookie('192.0.2.21'), await oidcCookie()]) {
    const req = new Request('http://localhost/api/config', {
      method: 'POST',
      headers: {
        cookie,
        authorization: 'Bearer foreign-key',
        origin: 'http://evil.example',
        host: 'localhost',
      },
    });
    assert.equal(enforceCsrf(req)?.status, 403);
  }
  clearLocalEnv();
});

test('sessions: an OIDC session keeps the configured length', async () => {
  clearLocalEnv();
  const { getSessionManager } = await import('../src/lib/auth/session');
  const { getOidcConfig } = await import('../src/lib/auth/config');
  const cookie = await oidcCookie();
  const session = await getSessionManager().get(
    new Request('http://localhost/', { headers: { cookie } }),
  );
  assert.ok(session);
  assert.equal(session.exp - session.iat, getOidcConfig().sessionTtlSeconds);
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

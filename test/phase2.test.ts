import { afterAll, afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { NextRequest } from 'next/server';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-auth-test-'));
const ISSUER = 'https://idp.example.com';
const ORIGIN = 'https://rsch.example.com';
const BASE_ENV: Record<string, string> = {
  DATA_DIR: tmpDir,
  DB_BACKEND: 'sqlite',
  REDIS_ENABLED: 'false',
  S3_ENABLED: 'false',
  APP_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  AUTH_SESSION_SECRET: 'test-session-secret-for-phase2-suite',
  PUBLIC_URL: ORIGIN,
  OIDC_ENABLED: 'true',
  OIDC_ISSUER: ISSUER,
  OIDC_CLIENT_ID: 'af-rsch',
  OIDC_ROLE_MAPPING: 'admins:admin,Staff:user',
};
Object.assign(process.env, BASE_ENV);
delete process.env.OIDC_DEFAULT_ROLE;
delete process.env.OIDC_ALLOWED_GROUPS;
delete process.env.OIDC_SCOPES;
delete process.env.OIDC_FIRST_USER_ADMIN;
delete process.env.NEXTAUTH_URL;

import configManager from '../src/lib/config';
import { getOidcConfig, resolvePublicBaseUrl } from '../src/lib/auth/config';
import { createAuthSession, getAuthContext, SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import { closeDbConnections, getSqliteDb } from '../src/lib/db/client';
import { runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';
import { users } from '../src/lib/db/schema.sqlite';
import { logger } from '../src/lib/logger';
import { mockSafeFetchTransport } from './mockSafeFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

let migrated: Promise<void> | null = null;
function ensureDb(): Promise<void> {
  migrated ??= runMigrations();
  return migrated;
}

afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// One key for the whole file: core caches the key set per client.
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

function signIdToken(claims: Record<string, unknown>): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({ iss: ISSUER, aud: 'af-rsch', iat: now, exp: now + 600, ...claims }),
  ).toString('base64url');
  const sig = crypto
    .sign('RSA-SHA256', Buffer.from(`${header}.${body}`), keys.privateKey)
    .toString('base64url');
  return `${header}.${body}.${sig}`;
}

function mockProvider(
  claims: () => Record<string, unknown>,
  userInfo?: Record<string, unknown>,
) {
  return mockSafeFetchTransport(async (req) => {
    if (req.url.endsWith('/.well-known/openid-configuration')) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks.json`,
        ...(userInfo ? { userinfo_endpoint: `${ISSUER}/userinfo` } : {}),
      });
    }
    if (userInfo && req.url.endsWith('/userinfo')) return Response.json(userInfo);
    if (req.url.endsWith('/jwks.json')) {
      const jwk = keys.publicKey.export({ format: 'jwk' });
      return Response.json({ keys: [{ ...jwk, kid: 'k1', use: 'sig', alg: 'RS256' }] });
    }
    if (req.url.endsWith('/token')) {
      return Response.json({
        access_token: 'at',
        token_type: 'Bearer',
        id_token: signIdToken(claims()),
      });
    }
    return new Response('not found', { status: 404 });
  });
}

async function startLogin(returnTo?: string) {
  const { GET } = await import('../src/app/api/auth/oidc/login/route');
  const query = returnTo === undefined ? '' : `?returnTo=${encodeURIComponent(returnTo)}`;
  const res = await GET(new NextRequest(`${ORIGIN}/api/auth/oidc/login${query}`));
  const authorize = new URL(res.headers.get('location')!);
  const txCookie = res.headers.getSetCookie()[0]!.split(';')[0]!;
  return { authorize, txCookie };
}

async function signIn(
  claims: Record<string, unknown>,
  returnTo?: string,
): Promise<Response> {
  await ensureDb();
  let nonce = '';
  mockProvider(() => ({ nonce, ...claims }));
  const { authorize, txCookie } = await startLogin(returnTo);
  nonce = authorize.searchParams.get('nonce')!;
  const { GET } = await import('../src/app/api/auth/oidc/callback/route');
  const state = authorize.searchParams.get('state')!;
  return GET(
    new NextRequest(`${ORIGIN}/api/auth/oidc/callback?code=c&state=${encodeURIComponent(state)}`, {
      headers: { cookie: txCookie },
    }),
  );
}

async function signedInUser(res: Response) {
  const cookie = res.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`))!
    .split(';')[0]!;
  const ctx = await getAuthContext(new Request(`${ORIGIN}/`, { headers: { cookie } }));
  assert.ok(ctx.user);
  return ctx.user;
}

async function userRows(sub: string) {
  const rows = await getSqliteDb().select().from(users);
  return rows.filter((row) => row.oidcSubject === sub);
}

test('sign-in returns to the asked page', async () => {
  const res = await signIn({ sub: 's-return', groups: ['admins'] }, '/chat/42?tab=files');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/chat/42?tab=files');
  assert.equal((await signedInUser(res)).role, 'admin');
});

test("a return address of '//host' leads to '/'", async () => {
  for (const target of ['//evil.example', '/%2F%2Fevil.example', 'https://evil.example/']) {
    const res = await signIn({ sub: 's-evil', groups: ['admins'] }, target);
    assert.equal(res.headers.get('location'), '/', target);
    vi.restoreAllMocks();
  }
});

test('a group in other case gives no role', async () => {
  const res = await signIn({ sub: 's-case', groups: ['ADMINS', 'staff'] });
  assert.match(res.headers.get('location')!, /authError=(group_not_allowed|no_role)$/);
  assert.ok(!res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)));
  assert.equal((await userRows('s-case')).length, 0);
});

test('OIDC_DEFAULT_ROLE admits people without a mapped group as user', async () => {
  process.env.OIDC_DEFAULT_ROLE = 'user';
  onTestFinished(() => {
    delete process.env.OIDC_DEFAULT_ROLE;
  });
  const res = await signIn({ sub: 's-default', groups: ['ADMINS'] });
  assert.equal((await signedInUser(res)).role, 'user');
});

test('the name is name, else preferred_username, else email', async () => {
  const cases = [
    [{ sub: 'n-1', name: 'Ada L', preferred_username: 'ada', email: 'ada@example.com' }, 'Ada L'],
    [{ sub: 'n-2', preferred_username: 'grace', email: 'grace@example.com' }, 'grace'],
    [{ sub: 'n-3', email: 'joan@example.com' }, 'joan@example.com'],
  ] as const;
  for (const [claims, expected] of cases) {
    const res = await signIn({ ...claims, groups: ['Staff'] });
    assert.equal((await signedInUser(res)).name, expected);
    vi.restoreAllMocks();
  }
});

test('a saved setting that changes is used by the next sign-in', async () => {
  mockProvider(() => ({}));
  onTestFinished(() => {
    configManager.updateConfig('auth.oidc', {});
  });
  assert.equal((await startLogin()).authorize.searchParams.get('client_id'), 'af-rsch');
  await configManager.updateConfig('auth.oidc', { clientId: 'from-the-interface' });
  const { authorize } = await startLogin();
  assert.equal(authorize.searchParams.get('client_id'), 'from-the-interface');
  assert.equal(authorize.searchParams.get('redirect_uri'), `${ORIGIN}/api/auth/oidc/callback`);
});

test('offline_access is not requested, also when it is configured', async () => {
  mockProvider(() => ({}));
  assert.equal(
    (await startLogin()).authorize.searchParams.get('scope'),
    'openid profile groups email',
  );
  process.env.OIDC_SCOPES = 'openid offline_access email';
  onTestFinished(() => {
    delete process.env.OIDC_SCOPES;
  });
  assert.equal((await startLogin()).authorize.searchParams.get('scope'), 'openid email');
});

test('admins:admin applies only when no mapping is configured, with one log line', () => {
  const info = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  assert.equal(getOidcConfig().roleMapping, 'admins:admin,Staff:user');
  assert.equal(info.mock.calls.length, 0);
  delete process.env.OIDC_ROLE_MAPPING;
  onTestFinished(() => {
    Object.assign(process.env, BASE_ENV);
  });
  assert.equal(getOidcConfig().roleMapping, 'admins:admin');
  assert.equal(getOidcConfig().roleMapping, 'admins:admin');
  assert.equal(info.mock.calls.length, 1);
});

test('the public address comes from PUBLIC_URL only', async () => {
  await configManager.updateConfig('auth.oidc', { publicUrl: 'https://saved.example.com' });
  process.env.NEXTAUTH_URL = 'https://nextauth.example.com';
  onTestFinished(async () => {
    delete process.env.NEXTAUTH_URL;
    Object.assign(process.env, BASE_ENV);
    await configManager.updateConfig('auth.oidc', {});
  });
  assert.equal(getOidcConfig().publicUrl, ORIGIN);
  delete process.env.PUBLIC_URL;
  assert.equal(getOidcConfig().publicUrl, '');
  assert.equal(
    resolvePublicBaseUrl(new Request('http://internal:3000/x')),
    'http://internal:3000',
  );
});

test('a username claim that only UserInfo sends is used', async () => {
  await ensureDb();
  // A client of its own: discovery is cached per client.
  await configManager.updateConfig('auth.oidc', { clientId: 'ui-claim', usernameClaim: 'login' });
  onTestFinished(() => {
    configManager.updateConfig('auth.oidc', {});
  });
  let nonce = '';
  mockProvider(() => ({ nonce, sub: 'u-info', aud: 'ui-claim', groups: ['Staff'] }), {
    sub: 'u-info',
    login: 'from-userinfo',
  });
  const { authorize, txCookie } = await startLogin();
  nonce = authorize.searchParams.get('nonce')!;
  const { GET } = await import('../src/app/api/auth/oidc/callback/route');
  const res = await GET(
    new NextRequest(
      `${ORIGIN}/api/auth/oidc/callback?code=c&state=${authorize.searchParams.get('state')}`,
      { headers: { cookie: txCookie } },
    ),
  );
  assert.equal((await signedInUser(res)).username, 'from-userinfo');
});

test('the issuer test reads discovery and refuses a loopback address', async () => {
  await ensureDb();
  const admin = await dbRepo.upsertOidcUser({
    oidcSub: 's-tester',
    issuer: ISSUER,
    username: 'tester',
    groups: ['admins'],
    role: 'admin',
  });
  const { rawToken } = await createAuthSession(admin);
  const { POST } = await import('../src/app/api/admin/auth/test/route');
  const run = async () => {
    const res = await POST(
      new NextRequest(`${ORIGIN}/api/admin/auth/test`, {
        method: 'POST',
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ issuer: ISSUER }),
      }),
    );
    return (await res.json()) as { ok: boolean; issuer?: string; tokenEndpoint?: string };
  };

  mockProvider(() => ({}));
  const reached = await run();
  assert.equal(reached.ok, true);
  assert.equal(reached.issuer, ISSUER);
  assert.equal(reached.tokenEndpoint, `${ISSUER}/token`);

  vi.restoreAllMocks();
  mockSafeFetchTransport(() => new Response('{}'), { dnsAddress: '127.0.0.1' });
  assert.equal((await run()).ok, false);
});

test('dbRepo isolates chats and sessions per OIDC user', async () => {
  await ensureDb();
  const before = await dbRepo.countUsers();
  const alice = await dbRepo.upsertOidcUser({
    oidcSub: 'sub-alice',
    issuer: 'https://auth.example.com',
    username: 'alice',
    email: 'alice@example.com',
    name: 'Alice',
    groups: ['admins'],
    role: 'admin',
  });
  const bob = await dbRepo.upsertOidcUser({
    oidcSub: 'sub-bob',
    issuer: 'https://auth.example.com',
    username: 'bob',
    email: 'bob@example.com',
    name: 'Bob',
    groups: ['users'],
    role: 'user',
  });

  assert.equal(alice.role, 'admin');
  assert.equal(bob.role, 'user');
  assert.equal(await dbRepo.countUsers(), before + 2);

  await dbRepo.ensureChatExists({
    id: 'alice-chat',
    userId: alice.id,
    title: 'Alice private chat',
    createdAt: '2026-12-01T10:00:00.000Z',
    sources: ['web'],
    files: [],
  });
  await dbRepo.ensureChatExists({
    id: 'bob-chat',
    userId: bob.id,
    title: 'Bob private chat',
    createdAt: '2026-12-01T10:05:00.000Z',
    sources: ['web'],
    files: [],
  });

  const aliceChats = await dbRepo.listChats(alice.id);
  const bobChats = await dbRepo.listChats(bob.id);
  assert.equal(aliceChats.length, 1);
  assert.ok(aliceChats[0]);
  assert.equal(aliceChats[0].id, 'alice-chat');
  assert.equal(bobChats.length, 1);
  assert.ok(bobChats[0]);
  assert.equal(bobChats[0].id, 'bob-chat');

  // Cross-user lookup & delete must fail
  assert.equal(await dbRepo.findChatById('bob-chat', alice.id), null);
  assert.equal(await dbRepo.deleteChatWithMessages('bob-chat', alice.id), false);

  // User preferences persist cleanly
  const updatedAlice = await dbRepo.updateUserSettings(alice.id, {
    preferences: { theme: 'dark' },
    personalization: { systemInstructions: 'Be concise.' },
  });
  assert.equal(updatedAlice?.preferences.theme, 'dark');
  assert.equal(updatedAlice?.personalization.systemInstructions, 'Be concise.');

});

/** POST /api/auth/oidc/logout with the session cookie of `signedIn`. */
async function signOut(signedIn: Response, origin: string) {
  const cookie = signedIn.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`))!
    .split(';')[0]!;
  const { POST } = await import('../src/app/api/auth/oidc/logout/route');
  const res = await POST(
    new NextRequest(`${ORIGIN}/api/auth/oidc/logout`, {
      method: 'POST',
      headers: { cookie, origin },
    }),
  );
  const ctx = await getAuthContext(new Request(`${ORIGIN}/`, { headers: { cookie } }));
  return { res, authenticated: ctx.authenticated };
}

test('signing out ends the session', async () => {
  const signedIn = await signIn({ sub: 's-out', groups: ['admins'] });
  const { res, authenticated } = await signOut(signedIn, ORIGIN);
  assert.equal(res.status, 204);
  assert.ok(
    res.headers
      .getSetCookie()
      .some((c) => c.startsWith(`${SESSION_COOKIE_NAME}=;`) && c.includes('Max-Age=0')),
  );
  assert.equal(authenticated, false);
});

test('another site cannot sign a user out', async () => {
  const signedIn = await signIn({ sub: 's-csrf', groups: ['admins'] });
  const { res, authenticated } = await signOut(signedIn, 'https://evil.example');
  assert.equal(res.status, 403);
  assert.equal(authenticated, true);
});

test('a session store that is away gives an error reply', async () => {
  await ensureDb();
  getSqliteDb().run(sql`DROP TABLE user_sessions`);
  const res = await signIn({ sub: 's-away', groups: ['admins'] });
  assert.equal(res.status, 503);
  assert.equal(((await res.json()) as { error: string }).error, 'service_unavailable');
  assert.ok(!res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)));
});

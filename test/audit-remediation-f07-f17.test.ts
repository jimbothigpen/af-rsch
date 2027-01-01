import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';

await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-audit-f07-f17-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.APP_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-for-audit-f07-f17-suite';
  delete process.env.AF_KEYS_URL;
  delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  delete process.env.OIDC_FIRST_USER_ADMIN;
});

import configManager from '../src/lib/config';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections, getSqliteDb } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { apiKeys, localUsers, users } from '../src/lib/db/schema.sqlite';
import {
  authenticateApiKey,
  generateApiKeyToken,
  hashApiKey,
  type ApiKeyScope,
} from '../src/lib/auth/apiKeys';
import { getOidcConfig } from '../src/lib/auth/config';
import { getLocalUserStore } from '../src/lib/auth/local';
import { OIDC_STATE_COOKIE } from '../src/lib/auth/session';
import { startAsyncResearchJob } from '../src/lib/agents/deep/jobRunner';
import { mockSafeFetchTransport } from './mockSafeFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

let migrated: Promise<void> | null = null;
function ensureDb(): Promise<void> {
  if (!migrated) migrated = runMigrations();
  return migrated;
}

async function seedApiKey(
  scopes: ApiKeyScope[],
  userId: string | null = 'f07-user',
  tenantId = 'default',
): Promise<string> {
  await ensureDb();
  const token = generateApiKeyToken();
  await getSqliteDb()
    .insert(apiKeys)
    .values({
      id: `key-${crypto.randomUUID()}`,
      userId: null,
      createdBy: userId,
      name: `test-${scopes.join(',')}`,
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes,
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

test('F07: saveToCollection requires rag:write scope on A2A, AG-UI, /api/searches, and jobRunner', async () => {
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await ensureDb();

  const searchOnlyKey = await seedApiKey(['rsch:research:run'], 'f07-user');
  const headers = {
    authorization: `Bearer ${searchOnlyKey}`,
    'content-type': 'application/json',
  };

  // A2A SendMessage
  const a2aRoute = await import('../src/app/api/a2a/route');
  const a2aSendRes = await a2aRoute.POST(
    new Request('http://localhost:3000/api/a2a', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: {
          message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hello' }] },
          metadata: { saveToCollection: 'col-1' },
        },
      }),
    }),
  );
  assert.equal(a2aSendRes.status, 403);

  // A2A SendStreamingMessage
  const a2aStreamRes = await a2aRoute.POST(
    new Request('http://localhost:3000/api/a2a', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'SendStreamingMessage',
        params: {
          message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hello' }] },
          metadata: { saveToCollection: 'col-1' },
        },
      }),
    }),
  );
  assert.equal(a2aStreamRes.status, 403);

  // AG-UI
  const aguiRoute = await import('../src/app/api/ag-ui/route');
  const aguiRes = await aguiRoute.POST(
    new Request('http://localhost:3000/api/ag-ui', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        threadId: 'thread-f07',
        runId: 'run-f07',
        messages: [{ id: 'm1', role: 'user', content: 'hello' }],
        forwardedProps: { saveToCollection: 'col-1' },
      }),
    }),
  );
  assert.equal(aguiRes.status, 403);

  // /api/searches
  const searchRoute = await import('../src/app/api/searches/route');
  const searchRes = await searchRoute.POST(
    new Request('http://localhost:3000/api/searches', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        query: 'hello',
        saveToCollection: 'col-1',
      }),
    }),
  );
  assert.equal(searchRes.status, 403);

  // jobRunner defense-in-depth
  await assert.rejects(
    () =>
      startAsyncResearchJob({
        query: 'hello',
        saveToCollection: 'col-1',
        ragActor: {
          userId: 'f07-user',
          scopes: ['search', 'a2a'],
          groups: [],
          role: 'user',
          oidcEnabled: true,
          tenantId: 'default',
        },
      }),
    /rag:write/,
  );
});

test('F08: scrape-only API key is rejected (403) on chats*, mcp-servers*, tts, and stt', async () => {
  await ensureDb();
  const scrapeOnlyKey = await seedApiKey(['rsch:rag:read'], 'f08-user');
  const searchKey = await seedApiKey(['rsch:search:read'], 'f08-user');

  const authScrape = { authorization: `Bearer ${scrapeOnlyKey}` };
  const authSearch = { authorization: `Bearer ${searchKey}` };

  const chatsRoute = await import('../src/app/api/chats/route');
  const chatByIdRoute = await import('../src/app/api/chats/[id]/route');
  const mcpRoute = await import('../src/app/api/mcp-servers/route');
  const mcpByIdRoute = await import('../src/app/api/mcp-servers/[id]/route');
  const mcpTestRoute = await import('../src/app/api/mcp-servers/test/route');
  const ttsRoute = await import('../src/app/api/tts/route');
  const sttRoute = await import('../src/app/api/transcriptions/route');

  assert.equal(
    (await chatsRoute.GET(new Request('http://localhost:3000/api/chats', { headers: authScrape }))).status,
    403,
  );
  assert.equal(
    (await chatsRoute.GET(new Request('http://localhost:3000/api/chats', { headers: authSearch }))).status,
    200,
  );

  assert.equal(
    (
      await chatByIdRoute.GET(
        new Request('http://localhost:3000/api/chats/c1', { headers: authScrape }),
        { params: Promise.resolve({ id: 'c1' }) },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await chatByIdRoute.DELETE(
        new Request('http://localhost:3000/api/chats/c1', { method: 'DELETE', headers: authScrape }),
        { params: Promise.resolve({ id: 'c1' }) },
      )
    ).status,
    403,
  );

  assert.equal(
    (await mcpRoute.GET(new Request('http://localhost:3000/api/mcp-servers', { headers: authScrape }))).status,
    403,
  );
  assert.equal(
    (await mcpRoute.GET(new Request('http://localhost:3000/api/mcp-servers', { headers: authSearch }))).status,
    200,
  );
  const configKey = await seedApiKey(['rsch:config:write'], 'f08-user');
  assert.equal(
    (
      await mcpRoute.GET(
        new Request('http://localhost:3000/api/mcp-servers', {
          headers: { authorization: `Bearer ${configKey}` },
        }),
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await mcpRoute.POST(
        new Request('http://localhost:3000/api/mcp-servers', {
          method: 'POST',
          headers: { ...authScrape, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'x', url: 'https://example.com' }),
        }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await mcpByIdRoute.PATCH(
        new Request('http://localhost:3000/api/mcp-servers/m1', {
          method: 'PATCH',
          headers: { ...authScrape, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'y' }),
        }),
        { params: Promise.resolve({ id: 'm1' }) },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await mcpByIdRoute.DELETE(
        new Request('http://localhost:3000/api/mcp-servers/m1', { method: 'DELETE', headers: authScrape }),
        { params: Promise.resolve({ id: 'm1' }) },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await mcpTestRoute.POST(
        new Request('http://localhost:3000/api/mcp-servers/test', {
          method: 'POST',
          headers: { ...authScrape, 'content-type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com' }),
        }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await ttsRoute.POST(
        new NextRequest('http://localhost:3000/api/tts', {
          method: 'POST',
          headers: { ...authScrape, 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'hello' }),
        }),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await sttRoute.POST(
        new NextRequest('http://localhost:3000/api/transcriptions', {
          method: 'POST',
          headers: authScrape,
        }),
      )
    ).status,
    403,
  );
});

test('F09: authenticateApiKey rejects disabled local users and strips admin scope when demoted', async () => {
  await ensureDb();
  const store = await getLocalUserStore();
  assert.ok(store);

  const created = await store.createUser({
    username: `f09-admin-${crypto.randomBytes(4).toString('hex')}`,
    passwordHash: 'unused-hash',
    role: 'admin',
  });
  const token = await seedApiKey(['rsch:admin', 'rsch:search:read'], created.id, 'default');

  // Active admin succeeds with admin scope
  const activeRes = await authenticateApiKey(
    new Request('http://localhost:3000/api/config', {
      headers: { authorization: `Bearer ${token}` },
    }),
    ['rsch:admin'],
  );
  assert.equal(activeRes.ok, true);
  if (activeRes.ok) {
    assert.equal(activeRes.actor.role, 'admin');
  }

  // Demote local user to 'user' -> loses admin scope
  await getSqliteDb()
    .update(localUsers)
    .set({ role: 'user' })
    .where(eq(localUsers.id, created.id));

  const demotedAdminRes = await authenticateApiKey(
    new Request('http://localhost:3000/api/config', {
      headers: { authorization: `Bearer ${token}` },
    }),
    ['rsch:admin'],
  );
  assert.equal(demotedAdminRes.ok, false);
  if (!demotedAdminRes.ok) {
    assert.equal(demotedAdminRes.status, 403);
  }

  const demotedSearchRes = await authenticateApiKey(
    new Request('http://localhost:3000/api/chats', {
      headers: { authorization: `Bearer ${token}` },
    }),
    ['rsch:search:read'],
  );
  assert.equal(demotedSearchRes.ok, true);
  if (demotedSearchRes.ok) {
    assert.equal(demotedSearchRes.actor.role, 'user');
    assert.ok(!demotedSearchRes.apiKey.scopes.includes('rsch:admin'));
    assert.ok(!demotedSearchRes.apiKey.scopes.includes('rsch:rag:write'));
    assert.ok(!demotedSearchRes.apiKey.scopes.includes('rsch:research:run'));
  }

  // Disable local user -> rejected completely
  assert.ok(store.setActive);
  await store.setActive(created.id, false);
  const disabledRes = await authenticateApiKey(
    new Request('http://localhost:3000/api/chats', {
      headers: { authorization: `Bearer ${token}` },
    }),
    ['rsch:search:read'],
  );
  assert.equal(disabledRes.ok, false);
  if (!disabledRes.ok) {
    assert.equal(disabledRes.status, 403);
  }
});

test('F10 & F11: OIDC login sets httpOnly SameSite=Lax state cookie, callback enforces it and does not auto-admin first user', async () => {
  await ensureDb();
  // Clear users table so countUsers() === 0
  await getSqliteDb().delete(users);

  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) => {
    if (key === 'auth.oidc') {
      return {
        enabled: true,
        issuer: 'https://idp.example.com',
        clientId: 'af-rsch-client',
        clientSecret: 'secret',
        scopes: 'openid profile email',
        groupsClaim: 'groups',
        usernameClaim: 'preferred_username',
        roleMapping: 'admins:admin,users:user',
        allowedGroups: '',
        publicUrl: 'https://af-rsch.example.com',
      };
    }
    return fallback;
  });

  // Mock fetch for OIDC discovery, token exchange, and userinfo
  const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = kp.publicKey.export({ format: 'jwk' });
  const kid = 'test-kid-1';

  let capturedNonce = '';
  const signIdToken = (nonce: string) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
      JSON.stringify({
        iss: 'https://idp.example.com',
        aud: 'af-rsch-client',
        sub: 'oidc-first-user',
        nonce,
        iat: now,
        exp: now + 300,
        preferred_username: 'firstuser',
        email: 'first@example.com',
        groups: ['users'],
      }),
    ).toString('base64url');
    const sig = crypto
      .createSign('RSA-SHA256')
      .update(`${header}.${payload}`)
      .sign(kp.privateKey)
      .toString('base64url');
    return `${header}.${payload}.${sig}`;
  };

  mockSafeFetchTransport(async (req) => {
    const u = req.url;
    if (u.endsWith('/.well-known/openid-configuration')) {
      return new Response(
        JSON.stringify({
          issuer: 'https://idp.example.com',
          authorization_endpoint: 'https://idp.example.com/authorize',
          token_endpoint: 'https://idp.example.com/token',
          userinfo_endpoint: 'https://idp.example.com/userinfo',
          jwks_uri: 'https://idp.example.com/jwks.json',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.endsWith('/jwks.json')) {
      return new Response(
        JSON.stringify({ keys: [{ ...publicJwk, kid, use: 'sig', alg: 'RS256' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.endsWith('/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'at-123',
          token_type: 'Bearer',
          id_token: signIdToken(capturedNonce),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.endsWith('/userinfo')) {
      return new Response(
        JSON.stringify({
          sub: 'oidc-first-user',
          preferred_username: 'firstuser',
          email: 'first@example.com',
          groups: ['users'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  });

  const loginRoute = await import('../src/app/api/auth/oidc/login/route');
  const callbackRoute = await import('../src/app/api/auth/oidc/callback/route');

  const loginRes = await loginRoute.GET(
    new NextRequest('https://af-rsch.example.com/api/auth/oidc/login?returnTo=/chat'),
  );
  assert.equal(loginRes.status, 302);
  const location = new URL(loginRes.headers.get('location')!);
  const state = location.searchParams.get('state')!;
  capturedNonce = location.searchParams.get('nonce')!;
  assert.ok(state);

  const txCookie = loginRes.cookies.get(OIDC_STATE_COOKIE);
  assert.ok(txCookie?.value, 'login must set OIDC_STATE_COOKIE');
  assert.equal(txCookie?.httpOnly, true);
  assert.equal(txCookie?.sameSite, 'lax');

  // Callback WITHOUT state cookie must fail with invalid_state and NOT consume tx
  const noCookieRes = await callbackRoute.GET(
    new NextRequest(
      `https://af-rsch.example.com/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state)}`,
    ),
  );
  assert.equal(noCookieRes.status, 302);
  assert.match(noCookieRes.headers.get('location') || '', /authError=invalid_state/);

  // Callback WITH valid state cookie succeeds, clears tx cookie, and provisions first user as 'user' (not admin)
  const validCallbackRes = await callbackRoute.GET(
    new NextRequest(
      `https://af-rsch.example.com/api/auth/oidc/callback?code=abc&state=${encodeURIComponent(state)}`,
      {
        headers: {
          cookie: `${OIDC_STATE_COOKIE}=${encodeURIComponent(txCookie!.value)}`,
        },
      },
    ),
  );
  assert.equal(validCallbackRes.status, 302);
  assert.equal(validCallbackRes.headers.get('location'), '/chat');
  const clearedCookie = validCallbackRes.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${OIDC_STATE_COOKIE}=`));
  assert.match(clearedCookie ?? '', new RegExp(`^${OIDC_STATE_COOKIE}=;.*Max-Age=0`));

  const [provisioned] = await getSqliteDb()
    .select()
    .from(users)
    .where(eq(users.oidcSubject, 'oidc-first-user'));
  assert.ok(provisioned);
  assert.equal(provisioned?.role, 'user');
});

test('F12: sessionTtlSeconds defaults to 3600, reads AUTH_SESSION_MAX_AGE_SECONDS, and ignores legacy OIDC_SESSION_TTL_SECONDS', () => {
  const prevOidc = process.env.OIDC_SESSION_TTL_SECONDS;
  const prevAuth = process.env.AUTH_SESSION_MAX_AGE_SECONDS;
  try {
    delete process.env.OIDC_SESSION_TTL_SECONDS;
    delete process.env.AUTH_SESSION_MAX_AGE_SECONDS;
    assert.equal(getOidcConfig().sessionTtlSeconds, 3600);

    process.env.AUTH_SESSION_MAX_AGE_SECONDS = '7200';
    assert.equal(getOidcConfig().sessionTtlSeconds, 7200);

    process.env.OIDC_SESSION_TTL_SECONDS = '1800';
    assert.equal(getOidcConfig().sessionTtlSeconds, 7200);
  } finally {
    if (prevOidc === undefined) delete process.env.OIDC_SESSION_TTL_SECONDS;
    else process.env.OIDC_SESSION_TTL_SECONDS = prevOidc;
    if (prevAuth === undefined) delete process.env.AUTH_SESSION_MAX_AGE_SECONDS;
    else process.env.AUTH_SESSION_MAX_AGE_SECONDS = prevAuth;
  }
});

test('F16: multipart upload routes return 413 payload_too_large when exceeding MAX_UPLOAD_BYTES', async () => {
  await ensureDb();
  const prevMax = process.env.AF_RSCH_MAX_UPLOAD_BYTES;
  const prevAuthMode = process.env.AUTH_MODE;
  const prevHostname = process.env.HOSTNAME;
  process.env.AF_RSCH_MAX_UPLOAD_BYTES = '64';
  process.env.AUTH_MODE = 'open-dev';
  process.env.HOSTNAME = '127.0.0.1';
  try {
    const ragWriteKey = await seedApiKey(['rsch:search:read', 'rsch:rag:write'], 'f16-user');
    const authHeader = { authorization: `Bearer ${ragWriteKey}` };

    const uploadsRoute = await import('../src/app/api/uploads/route');
    const ragDocsRoute = await import('../src/app/api/documents/route');
    const sttRoute = await import('../src/app/api/transcriptions/route');

    // Content-Length precheck -> 413
    const clReq = new Request('http://localhost:3000/api/uploads', {
      method: 'POST',
      headers: { 'content-length': '999999' },
    });
    const clRes = await uploadsRoute.POST(clReq);
    assert.equal(clRes.status, 413);
    assert.equal((await clRes.json()).error, 'payload_too_large');

    // Multipart formData file size > 64 bytes -> 413 on /api/documents
    const bigForm = new FormData();
    bigForm.append('file', new File(['x'.repeat(128)], 'big.txt', { type: 'text/plain' }));
    const ragRes = await ragDocsRoute.POST(
      new Request('http://localhost:3000/api/documents', {
        method: 'POST',
        headers: authHeader,
        body: bigForm,
      }),
    );
    assert.equal(ragRes.status, 413);
    assert.equal((await ragRes.json()).error, 'payload_too_large');

    // Multipart formData file size > 64 bytes -> 413 on /api/transcriptions
    const sttForm = new FormData();
    sttForm.append('file', new File(['y'.repeat(128)], 'audio.webm', { type: 'audio/webm' }));
    const sttRes = await sttRoute.POST(
      new NextRequest('http://localhost:3000/api/transcriptions', {
        method: 'POST',
        headers: authHeader,
        body: sttForm,
      }),
    );
    assert.equal(sttRes.status, 413);
    assert.equal((await sttRes.json()).error, 'payload_too_large');
  } finally {
    if (prevMax === undefined) delete process.env.AF_RSCH_MAX_UPLOAD_BYTES;
    else process.env.AF_RSCH_MAX_UPLOAD_BYTES = prevMax;
    if (prevAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = prevAuthMode;
    if (prevHostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = prevHostname;
  }
});

test('RFC 9728: oauth-protected-resource enforces strict slug allowlist', async () => {
  const prevPublic = process.env.PUBLIC_URL;
  const prevAuthServer = process.env.AF_OAUTH_AUTHORIZATION_SERVER;
  process.env.PUBLIC_URL = 'https://af-rsch.example.com';
  process.env.AF_OAUTH_AUTHORIZATION_SERVER = 'https://idp.example.com';
  try {
    const route = await import(
      '../src/app/.well-known/oauth-protected-resource/[[...slug]]/route'
    );

    const rootRes = await route.GET(
      new Request('https://af-rsch.example.com/.well-known/oauth-protected-resource'),
      { params: Promise.resolve({ slug: undefined }) },
    );
    assert.equal(rootRes.status, 200);

    const mcpRes = await route.GET(
      new Request('https://af-rsch.example.com/.well-known/oauth-protected-resource/api/mcp'),
      { params: Promise.resolve({ slug: ['api', 'mcp'] }) },
    );
    assert.equal(mcpRes.status, 200);

    const badRes = await route.GET(
      new Request('https://af-rsch.example.com/.well-known/oauth-protected-resource/other'),
      { params: Promise.resolve({ slug: ['other'] }) },
    );
    assert.equal(badRes.status, 404);
  } finally {
    if (prevPublic === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = prevPublic;
    if (prevAuthServer === undefined) delete process.env.AF_OAUTH_AUTHORIZATION_SERVER;
    else process.env.AF_OAUTH_AUTHORIZATION_SERVER = prevAuthServer;
  }
});

test('sign-in settings are adminOnly: rsch:config:write changes preferences but not auth', async () => {
  const { handleSettingsRequest } = await import('../src/lib/config');
  const writer = await seedApiKey(['rsch:config:write']);
  const patch = (token: string, body: unknown) =>
    handleSettingsRequest(
      new Request('http://localhost:3000/api/settings', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );

  assert.equal((await patch(writer, { preferences: { compact: true } })).status, 200);
  assert.equal((await patch(writer, { auth: {} })).status, 403);
  assert.equal((await patch(await seedApiKey(['rsch:admin']), { auth: {} })).status, 200);
});

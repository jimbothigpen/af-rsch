import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-audit-f18-f27-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.APP_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.AUTH_SESSION_SECRET = 'test-session-secret-for-audit-f18-f27-suite';
process.env.AUTH_MODE = 'local';
process.env.OIDC_ENABLED = 'false';
delete process.env.AF_KEYS_URL;
delete process.env.AF_KEYS_INTROSPECT_TOKEN;

import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections, connectDb, getSqliteDb } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';
import { localUsers } from '../src/lib/db/schema.sqlite';
import { authenticateApiKey } from '../src/lib/auth/apiKeys';
import {
  getLocalAdminConfig,
  verifyLocalAdmin,
} from '../src/lib/auth/local';
import { getSessionManager } from '../src/lib/auth/session';
import { addMcpServer, removeMcpServer } from './addMcpServer';

// The shape tests/mockSafeFetch.ts takes, while node:test files still share it (rsch-941).
const transportMock = {
  mock: {
    method: (target: any, name: string, impl: (...args: any[]) => any) =>
      vi.spyOn(target, name as never).mockImplementation(impl as never),
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

let migrated: Promise<void> | null = null;
function ensureDb(): Promise<void> {
  if (!migrated) migrated = runMigrations();
  return migrated;
}

async function makeLocalSessionCookie(opts: {
  subject: string;
  tenantId?: string;
  roles?: string[];
}): Promise<string> {
  const { setCookie } = await getSessionManager().create({
    sub: opts.subject,
    tenantId: opts.tenantId ?? 'default',
    authMethod: 'local',
    roles: opts.roles ?? ['user'],
  });
  return setCookie.split(';')[0] ?? setCookie;
}

async function seedLocalUser(opts: {
  id: string;
  username: string;
  role?: 'admin' | 'user';
  tenantId?: string;
}) {
  await connectDb();
  await ensureDb();
  const now = new Date();
  await getSqliteDb()
    .insert(localUsers)
    .values({
      id: opts.id,
      username: opts.username,
      passwordHash: 'scrypt$16384$8$1$00$00',
      role: opts.role ?? 'user',
      isActive: true,
      sessionVersion: 1,
      tenantId: opts.tenantId ?? 'default',
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: localUsers.id });
}

test('F18: /api/chat enforces fileId ownership and tenantId (403 on mismatch)', async () => {
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await ensureDb();

  await seedLocalUser({ id: 'owner-user', username: 'owner-u', role: 'user', tenantId: 'tenant-a' });
  await seedLocalUser({ id: 'other-user', username: 'other-u', role: 'user', tenantId: 'tenant-a' });
  await seedLocalUser({ id: 'other-tenant-admin', username: 'other-adm', role: 'admin', tenantId: 'tenant-b' });

  const fileId = `file-${crypto.randomUUID()}`;
  await dbRepo.createUploadFile({
    id: fileId,
    userId: 'owner-user',
    tenantId: 'tenant-a',
    name: 'secret.txt',
    mimeType: 'text/plain',
    sizeBytes: 12,
    createdAt: new Date().toISOString(),
  });

  const chatRoute = await import('../src/app/api/chat/route');
  const baseBody = (chatId: string) =>
    JSON.stringify({
      message: {
        messageId: `msg-${crypto.randomUUID()}`,
        chatId,
        content: 'Summarize uploaded file',
      },
      optimizationMode: 'fast',
      chatModel: { providerId: 'missing-provider', key: 'missing-model' },
      embeddingModel: { providerId: 'missing-provider', key: 'missing-emb' },
      files: [fileId],
    });

  // Same tenant, different non-admin user -> 403
  const otherUserCookie = await makeLocalSessionCookie({
    subject: 'other-user',
    tenantId: 'tenant-a',
    roles: ['user'],
  });
  const resOtherUser = await chatRoute.POST(
    new Request('http://localhost:3000/api/chat', {
      method: 'POST',
      headers: {
        cookie: otherUserCookie,
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: baseBody(`chat-${crypto.randomUUID()}`),
    }),
  );
  assert.equal(resOtherUser.status, 403);

  // Different tenant, even admin -> 403
  const otherTenantCookie = await makeLocalSessionCookie({
    subject: 'other-tenant-admin',
    tenantId: 'tenant-b',
    roles: ['admin'],
  });
  const resOtherTenant = await chatRoute.POST(
    new Request('http://localhost:3000/api/chat', {
      method: 'POST',
      headers: {
        cookie: otherTenantCookie,
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: baseBody(`chat-${crypto.randomUUID()}`),
    }),
  );
  assert.equal(resOtherTenant.status, 403);
});

test('F19: central af_live_* API keys are rate-limited per key', async () => {
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await ensureDb();

  const prevUrl = process.env.AF_KEYS_URL;
  const prevTok = process.env.AF_KEYS_INTROSPECT_TOKEN;
  const prevRpm = process.env.AF_RSCH_CENTRAL_KEY_DEFAULT_RPM;
  const origFetch = globalThis.fetch;

  process.env.AF_KEYS_URL = 'https://keys.example.com';
  process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret';
  process.env.AF_RSCH_CENTRAL_KEY_DEFAULT_RPM = '2';

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        active: true,
        killSwitch: false,
        subject: 'central-user-1',
        tenantId: 'default',
        grants: ['rsch:search:read'],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;

  try {
    const token = `af_live_${crypto.randomBytes(12).toString('hex')}`;
    const makeReq = () =>
      new Request('http://localhost:3000/api/search', {
        headers: { authorization: `Bearer ${token}` },
      });

    const r1 = await authenticateApiKey(makeReq(), ['search']);
    assert.equal(r1.ok, true);
    if (r1.ok) assert.equal(r1.apiKey.rateLimitRpm, 2);

    const r2 = await authenticateApiKey(makeReq(), ['search']);
    assert.equal(r2.ok, true);

    const r3 = await authenticateApiKey(makeReq(), ['search']);
    assert.equal(r3.ok, false);
    if (!r3.ok) {
      assert.equal(r3.status, 429);
      assert.equal(r3.error, 'rate limit exceeded');
      assert.equal(r3.headers?.['X-RateLimit-Limit'], '2');
      assert.equal(r3.headers?.['X-RateLimit-Remaining'], '0');
    }
  } finally {
    globalThis.fetch = origFetch;
    if (prevUrl === undefined) delete process.env.AF_KEYS_URL;
    else process.env.AF_KEYS_URL = prevUrl;
    if (prevTok === undefined) delete process.env.AF_KEYS_INTROSPECT_TOKEN;
    else process.env.AF_KEYS_INTROSPECT_TOKEN = prevTok;
    if (prevRpm === undefined) delete process.env.AF_RSCH_CENTRAL_KEY_DEFAULT_RPM;
    else process.env.AF_RSCH_CENTRAL_KEY_DEFAULT_RPM = prevRpm;
  }
});

test('F23: LOCAL_ADMIN_ENABLED=false disables break-glass env admin login', async () => {
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await ensureDb();

  const prevUser = process.env.LOCAL_ADMIN_USERNAME;
  const prevPass = process.env.LOCAL_ADMIN_PASSWORD;
  const prevEnabled = process.env.LOCAL_ADMIN_ENABLED;

  process.env.LOCAL_ADMIN_USERNAME = 'breakglass-admin';
  process.env.LOCAL_ADMIN_PASSWORD = 'correct-horse-battery-staple';
  process.env.LOCAL_ADMIN_ENABLED = 'false';

  try {
    assert.equal(getLocalAdminConfig(), null);
    assert.equal(
      await verifyLocalAdmin('breakglass-admin', 'correct-horse-battery-staple'),
      false,
    );

    const sessionRoute = await import('../src/app/api/auth/session/route');
    const res = await sessionRoute.POST(
      new Request('http://localhost:3000/api/auth/session', {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          username: 'breakglass-admin',
          password: 'correct-horse-battery-staple',
        }),
      }),
    );
    assert.equal(res.status, 401);
  } finally {
    if (prevUser === undefined) delete process.env.LOCAL_ADMIN_USERNAME;
    else process.env.LOCAL_ADMIN_USERNAME = prevUser;
    if (prevPass === undefined) delete process.env.LOCAL_ADMIN_PASSWORD;
    else process.env.LOCAL_ADMIN_PASSWORD = prevPass;
    if (prevEnabled === undefined) delete process.env.LOCAL_ADMIN_ENABLED;
    else process.env.LOCAL_ADMIN_ENABLED = prevEnabled;
  }
});

test('F27: /api/auth/login returns generic 500 message without leaking error.message', async () => {
  const prevAuthMode = process.env.AUTH_MODE;
  const prevOidcEnabled = process.env.OIDC_ENABLED;
  const prevIssuer = process.env.OIDC_ISSUER;
  const prevClientId = process.env.OIDC_CLIENT_ID;
  const origFetch = globalThis.fetch;

  process.env.AUTH_MODE = 'oidc';
  process.env.OIDC_ENABLED = 'true';
  process.env.OIDC_ISSUER = 'https://idp.example.com/realms/af';
  process.env.OIDC_CLIENT_ID = 'af-rsch';

  globalThis.fetch = (async () => {
    throw new Error('ECONNREFUSED internal-idp.example.com:8443 internal-secret-detail');
  }) as typeof fetch;

  try {
    const loginRoute = await import('../src/app/api/auth/login/route');
    const res = await loginRoute.GET(
      new NextRequest('http://localhost:3000/api/auth/login'),
    );
    assert.equal(res.status, 500);
    const body = (await res.json()) as { error: string; message: string };
    assert.equal(body.error, 'oidc_login_failed');
    assert.equal(body.message, 'OIDC login initiation failed');
    assert.equal(body.message.includes('internal-secret-detail'), false);
  } finally {
    globalThis.fetch = origFetch;
    if (prevAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = prevAuthMode;
    if (prevOidcEnabled === undefined) delete process.env.OIDC_ENABLED;
    else process.env.OIDC_ENABLED = prevOidcEnabled;
    if (prevIssuer === undefined) delete process.env.OIDC_ISSUER;
    else process.env.OIDC_ISSUER = prevIssuer;
    if (prevClientId === undefined) delete process.env.OIDC_CLIENT_ID;
    else process.env.OIDC_CLIENT_ID = prevClientId;
  }
});

test('POST /api/mcp-servers/test rejects cross-tenant id and sends the stored authHeader only to the stored url', async () => {
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await ensureDb();

  await seedLocalUser({
    id: 'admin-tenant-a',
    username: 'admin-a',
    role: 'admin',
    tenantId: 'tenant-a',
  });
  const adminACookie = await makeLocalSessionCookie({
    subject: 'admin-tenant-a',
    tenantId: 'tenant-a',
    roles: ['admin'],
  });

  const srvA = await addMcpServer({
    name: 'admin-test-srv-a',
    url: 'https://93.184.216.34/mcp',
    authHeaderName: 'Authorization',
    authHeader: 'Bearer secret-token-a',
    tenantId: 'tenant-a',
  });
  const srvB = await addMcpServer({
    name: 'admin-test-srv-b',
    url: 'https://93.184.216.35/mcp',
    authHeaderName: 'Authorization',
    authHeader: 'Bearer secret-token-b',
    tenantId: 'tenant-b',
  });

  const testRoute = await import(
    '../src/app/api/mcp-servers/test/route'
  );

  // 1. Cross-tenant id must be rejected (404)
  const resCrossTenant = await testRoute.POST(
    new Request('http://localhost:3000/api/mcp-servers/test', {
      method: 'POST',
      headers: {
        cookie: adminACookie,
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: srvB.id }),
    }),
  );
  assert.equal(resCrossTenant.status, 404);

  const byId = await import('../src/app/api/mcp-servers/[id]/route');
  for (const method of ['PATCH', 'DELETE'] as const) {
    const res = await byId[method](
      new Request(`http://localhost:3000/api/mcp-servers/${srvB.id}`, {
        method,
        headers: {
          cookie: adminACookie,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: method === 'PATCH' ? JSON.stringify({ name: 'hijacked' }) : undefined,
      }),
      { params: Promise.resolve({ id: srvB.id }) },
    );
    assert.equal(res.status, 404);
  }

  // 2. Stored authHeader must NOT be sent when url changes, but IS sent when url matches
  const capturedRequests: Array<{
    hostname: string;
    auth: string | undefined;
  }> = [];
  const { mockSafeFetchTransport } = await import('./mockSafeFetch');
  mockSafeFetchTransport(transportMock, (request) => {
    const headers = new Headers(request.headers);
    capturedRequests.push({ hostname: new URL(request.url).hostname, auth: headers.get('authorization') ?? undefined });
    const rpc = JSON.parse(request.body || '{}');
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 204 });
    if (request.method === 'GET') return new Response(null, { status: 405 });
    return Response.json({ jsonrpc: '2.0', id: rpc.id, result: rpc.method === 'initialize'
      ? { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } }
      : { tools: [] } });
  });

  try {
    // A stored server is tested as stored: another url with its id is refused.
    const resUrlChanged = await testRoute.POST(
      new Request('http://localhost:3000/api/mcp-servers/test', {
        method: 'POST',
        headers: {
          cookie: adminACookie,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ id: srvA.id, url: 'https://93.184.216.36/mcp' }),
      }),
    );
    assert.equal(resUrlChanged.status, 400);
    assert.equal(capturedRequests.length, 0);

    const resSameUrl = await testRoute.POST(
      new Request('http://localhost:3000/api/mcp-servers/test', {
        method: 'POST',
        headers: {
          cookie: adminACookie,
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ id: srvA.id }),
      }),
    );
    assert.equal(resSameUrl.status, 200);
    assert.equal(capturedRequests.length > 0, true);
    for (const r of capturedRequests) {
      assert.equal(r.auth, 'Bearer secret-token-a');
    }
  } finally {
    await removeMcpServer(srvA.id, 'tenant-a');
    await removeMcpServer(srvB.id, 'tenant-b');
  }
});

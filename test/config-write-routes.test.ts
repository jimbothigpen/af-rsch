import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterAll, beforeAll, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-config-write-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.AF_RSCH_DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  process.env.AUTH_MODE = 'local';
  process.env.OIDC_ENABLED = 'false';
  process.env.HOSTNAME = '127.0.0.1';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-for-config-write-routes';
  process.env.APP_ENCRYPTION_KEY =
    process.env.APP_ENCRYPTION_KEY ||
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  delete process.env.AF_KEYS_URL;
  delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  return { tmpDir };
});

import configManager from '../src/lib/config';
import { closeDbConnections, getSqliteDb } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { apiKeys } from '../src/lib/db/schema.sqlite';
import {
  createApiKey,
  generateApiKeyToken,
  hashApiKey,
} from '../src/lib/auth/apiKeys';
import { getLocalUserStore } from '../src/lib/auth/local';
import {
  getSessionManager,
  SESSION_COOKIE_NAME,
} from '../src/lib/auth/session';
import { getRedisClient } from '../src/lib/cache';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';

let configWriteHeaders: Record<string, string>;
let adminKeyHeaders: Record<string, string>;
let searchReadHeaders: Record<string, string>;
let coreAdminHeaders: Record<string, string>;
let mmryAdminHeaders: Record<string, string>;
let nonAdminCookieHeaders: Record<string, string>;
let adminCookieHeaders: Record<string, string>;

function jsonReq(
  url: string,
  body: unknown,
  method = 'POST',
  headers: Record<string, string> = {},
): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

async function seedRawScopeKey(name: string, scopes: string[]): Promise<string> {
  const token = generateApiKeyToken();
  const db = getSqliteDb();
  await db.insert(apiKeys).values({
    id: crypto.randomUUID(),
    userId: null,
    name,
    keyPrefix: token.slice(0, 18),
    keyHash: hashApiKey(token),
    scopes,
    rateLimitRpm: 60,
    tenantId: 'default',
  });
  return token;
}

async function createSessionHeaders(role: 'admin' | 'user'): Promise<Record<string, string>> {
  const store = await getLocalUserStore();
  assert.ok(store);
  const user = await store.createUser({
    username: `cfg-write-${role}-${crypto.randomUUID().slice(0, 8)}`,
    passwordHash: 'unused-hash',
    role,
  });
  const { token } = await getSessionManager(process.env, 3600).create({
    sub: user.id,
    role,
    roles: [role],
    tenantId: 'default',
    authMethod: 'local',
  });
  return {
    cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    origin: 'http://localhost:3000',
  };
}

beforeAll(async () => {
  await runMigrations();
  await configManager.hydrateFromDatabase(true);

  const [configWriteKey, adminKey, searchReadKey, coreAdminToken, mmryAdminToken] =
    await Promise.all([
      createApiKey({ name: 'cfg-write', scopes: ['rsch:config:write'] }, SYSTEM_ADMIN_ACTOR),
      createApiKey({ name: 'cfg-admin', scopes: ['rsch:admin'] }, SYSTEM_ADMIN_ACTOR),
      createApiKey({ name: 'cfg-read', scopes: ['rsch:search:read'] }, SYSTEM_ADMIN_ACTOR),
      seedRawScopeKey('core-admin', ['core:admin']),
      seedRawScopeKey('mmry-admin', ['mmry:admin']),
    ]);

  configWriteHeaders = { authorization: `Bearer ${configWriteKey.token}` };
  adminKeyHeaders = { authorization: `Bearer ${adminKey.token}` };
  searchReadHeaders = { authorization: `Bearer ${searchReadKey.token}` };
  coreAdminHeaders = { authorization: `Bearer ${coreAdminToken}` };
  mmryAdminHeaders = { authorization: `Bearer ${mmryAdminToken}` };

  nonAdminCookieHeaders = await createSessionHeaders('user');
  adminCookieHeaders = await createSessionHeaders('admin');
});

afterAll(async () => {
  getRedisClient()?.disconnect();
  await closeDbConnections();
  resetMigrationsState();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

type RouteCase = {
  name: string;
  expectedOkStatus: number;
  call: (headers: Record<string, string>) => Promise<Response>;
};

const routeCases: RouteCase[] = [
  {
    name: 'PATCH /api/settings (setup complete)',
    expectedOkStatus: 200,
    call: async (headers) => {
      const { PATCH } = await import('../src/app/api/settings/route');
      return PATCH(
        jsonReq(
          'http://localhost:3000/api/settings',
          { setupComplete: { value: true } },
          'PATCH',
          headers,
        ),
      );
    },
  },
  {
    name: 'GET /api/infra-settings',
    expectedOkStatus: 200,
    call: async (headers) => {
      const { GET } = await import('../src/app/api/infra-settings/route');
      return GET(
        new NextRequest('http://localhost:3000/api/infra-settings', {
          method: 'GET',
          headers,
        }),
      );
    },
  },
  {
    name: 'POST /api/infra-settings',
    expectedOkStatus: 200,
    call: async (headers) => {
      const { POST } = await import('../src/app/api/infra-settings/route');
      return POST(
        jsonReq('http://localhost:3000/api/infra-settings', {}, 'POST', headers),
      );
    },
  },
  {
    name: 'POST /api/infra-settings/test',
    expectedOkStatus: 400,
    call: async (headers) => {
      const { POST } = await import('../src/app/api/infra-settings/test/route');
      return POST(
        jsonReq(
          'http://localhost:3000/api/infra-settings/test',
          { target: 'invalid' },
          'POST',
          headers,
        ),
      );
    },
  },
  {
    name: 'GET /api/scraping-settings',
    expectedOkStatus: 200,
    call: async (headers) => {
      const { GET } = await import('../src/app/api/scraping-settings/route');
      return GET(
        new NextRequest('http://localhost:3000/api/scraping-settings', {
          method: 'GET',
          headers,
        }),
      );
    },
  },
  {
    name: 'POST /api/scraping-settings',
    expectedOkStatus: 200,
    call: async (headers) => {
      const { POST } = await import('../src/app/api/scraping-settings/route');
      return POST(
        jsonReq('http://localhost:3000/api/scraping-settings', {}, 'POST', headers),
      );
    },
  },
  {
    name: 'POST /api/scraping-settings/test',
    expectedOkStatus: 400,
    call: async (headers) => {
      const { POST } = await import('../src/app/api/scraping-settings/test/route');
      return POST(
        jsonReq(
          'http://localhost:3000/api/scraping-settings/test',
          { testUrl: 'http://169.254.169.254/latest/meta-data' },
          'POST',
          headers,
        ),
      );
    },
  },
];

for (const rc of routeCases) {
  test(`${rc.name}: accepts rsch:config:write, rsch:admin, and admin session`, async () => {
    const writeRes = await rc.call(configWriteHeaders);
    assert.equal(writeRes.status, rc.expectedOkStatus);

    const adminKeyRes = await rc.call(adminKeyHeaders);
    assert.equal(adminKeyRes.status, rc.expectedOkStatus);

    const adminSessionRes = await rc.call(adminCookieHeaders);
    assert.equal(adminSessionRes.status, rc.expectedOkStatus);
  });

  test(`${rc.name}: returns 403 for rsch:search:read, other service admin rights, and non-admin session`, async () => {
    const readRes = await rc.call(searchReadHeaders);
    assert.equal(readRes.status, 403);

    const coreRes = await rc.call(coreAdminHeaders);
    assert.equal(coreRes.status, 403);

    const mmryRes = await rc.call(mmryAdminHeaders);
    assert.equal(mmryRes.status, 403);

    const userSessionRes = await rc.call(nonAdminCookieHeaders);
    assert.equal(userSessionRes.status, 403);
  });
}

test('OIDC settings and discovery test: reject rsch:config:write with 401 or 403', async () => {
  const settings = await import('../src/app/api/settings/route');
  const oidcTests = await import('../src/app/api/oidc-tests/route');

  const patchRes = await settings.PATCH(
    jsonReq('http://localhost:3000/api/settings', { auth: {} }, 'PATCH', configWriteHeaders),
  );
  assert.equal(patchRes.status, 403);

  const testRes = await oidcTests.POST(
    jsonReq(
      'http://localhost:3000/api/oidc-tests',
      { issuer: 'https://example.com' },
      'POST',
      configWriteHeaders,
    ),
  );
  assert.ok(
    testRes.status === 401 || testRes.status === 403,
    `Expected 401 or 403, got ${testRes.status}`,
  );
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-311-'));
process.env.DATA_DIR = tmpDir;
const postgresUrl = process.env.PROVIDER_TEST_POSTGRES_URL;
process.env.DB_BACKEND = postgresUrl ? 'postgres' : 'sqlite';
process.env.AF_RSCH_DB_BACKEND = process.env.DB_BACKEND;
if (postgresUrl) {
  process.env.DATABASE_URL = postgresUrl;
  process.env.DB_SSL = 'disable';
} else delete process.env.DATABASE_URL;
process.env.AUTH_MODE = 'open-dev';
process.env.OIDC_ENABLED = 'false';
process.env.AUTH_OPEN_DEV_ALLOW_REMOTE = 'true';
process.env.HOSTNAME = '127.0.0.1';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.APP_ENCRYPTION_KEY =
  process.env.APP_ENCRYPTION_KEY ||
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

import configManager from '../src/lib/config';
import {
  closeDbConnections,
  getCoreDbClient,
  getSqliteDb,
} from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { createApiKey } from '../src/lib/auth/apiKeys';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';
import { getLocalUserStore } from '../src/lib/auth/local';
import {
  getSessionManager,
  SESSION_COOKIE_NAME,
} from '../src/lib/auth/session';
import { getRedisClient } from '../src/lib/cache';

afterEach(() => {
  vi.restoreAllMocks();
});

async function assertApiError(
  res: Response,
  expectedStatus: number,
  expectedCode: string,
): Promise<Record<string, unknown>> {
  assert.equal(res.status, expectedStatus);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.error, expectedCode);
  assert.equal(typeof body.message, 'string');
  assert.ok((body.message as string).length > 0);
  return body;
}

function jsonReq(
  url: string,
  body: unknown,
  method = 'POST',
  headers: Record<string, string> = {},
) {
  return new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  await runMigrations();
});

afterAll(async () => {
  getRedisClient()?.disconnect();
  await closeDbConnections();
  resetMigrationsState();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('error-codes: service-specific codes for admin and preferences are defined', async () => {
  const { errorCodes } = await import('../src/lib/error-codes');
  assert.equal(errorCodes.audit_logs_unavailable.status, 500);
  assert.equal(errorCodes.failed_to_save_oidc_config.status, 500);
  assert.equal(errorCodes.failed_to_save_model_roles.status, 500);
  assert.equal(errorCodes.failed_to_save_preferences.status, 500);
});

test('api/config: route is deleted so /api/config answers 404', async () => {
  const routePath = path.join(process.cwd(), 'src/app/api/config/route.ts');
  assert.equal(fs.existsSync(routePath), false);
});

test('api/settings: API key with UI_ENABLED=false reads all, changes one, refuses wrong value, and hides secrets', async () => {
  const previous = { auth: process.env.AUTH_MODE, ui: process.env.UI_ENABLED };
  delete process.env.AUTH_MODE;
  process.env.UI_ENABLED = 'false';
  try {
    await configManager.hydrateFromDatabase(true);
    await configManager.updateConfig('scraping.crawl4aiApiToken', 'super-secret-crawl-token');

    const { token: adminToken } = await createApiKey(
      { name: 'settings-admin', scopes: ['rsch:admin'] },
      SYSTEM_ADMIN_ACTOR,
    );
    const { token: readerToken } = await createApiKey(
      { name: 'settings-reader', scopes: ['rsch:search:read'] },
      SYSTEM_ADMIN_ACTOR,
    );
    const adminHeaders = { authorization: `Bearer ${adminToken}` };
    const readerHeaders = { authorization: `Bearer ${readerToken}` };

    const settingsRoute = await import('../src/app/api/settings/route');

    await assertApiError(
      await settingsRoute.GET(new NextRequest('http://localhost:3000/api/settings')),
      401,
      'unauthorized',
    );
    await assertApiError(
      await settingsRoute.GET(
        new NextRequest('http://localhost:3000/api/settings', { headers: readerHeaders }),
      ),
      403,
      'forbidden',
    );

    const readRes = await settingsRoute.GET(
      new NextRequest('http://localhost:3000/api/settings', { headers: adminHeaders }),
    );
    assert.equal(readRes.status, 200);
    const snapshot = (await readRes.json()) as {
      fields: Array<{ key: string }>;
      values: Record<string, Record<string, unknown>>;
      sources: Record<string, string>;
    };
    assert.ok(Array.isArray(snapshot.fields));
    assert.ok(snapshot.fields.some((f) => f.key === 'search'));
    assert.equal(snapshot.values.scraping?.crawl4aiApiToken, '********');
    assert.equal(JSON.stringify(snapshot).includes('super-secret-crawl-token'), false);

    const patchRes = await settingsRoute.PATCH(
      jsonReq(
        'http://localhost:3000/api/settings',
        { search: { searxngURL: 'http://searx.example.com:8080' } },
        'PATCH',
        adminHeaders,
      ),
    );
    assert.equal(patchRes.status, 200, await patchRes.clone().text());
    const updated = (await patchRes.json()) as { values: Record<string, Record<string, unknown>> };
    assert.equal(updated.values.search?.searxngURL, 'http://searx.example.com:8080');
    assert.equal(configManager.getConfig('search.searxngURL'), 'http://searx.example.com:8080');

    const badType = await settingsRoute.PATCH(
      jsonReq(
        'http://localhost:3000/api/settings',
        { search: 'not-an-object' },
        'PATCH',
        adminHeaders,
      ),
    );
    await assertApiError(badType, 400, 'validation_error');

    const unknownKey = await settingsRoute.PATCH(
      jsonReq(
        'http://localhost:3000/api/settings',
        { unknownSettingKey: {} },
        'PATCH',
        adminHeaders,
      ),
    );
    await assertApiError(unknownKey, 400, 'unknown_setting');

    const secretPatch = await settingsRoute.PATCH(
      jsonReq(
        'http://localhost:3000/api/settings',
        { scraping: { crawl4aiApiToken: 'new-crawl-secret' } },
        'PATCH',
        adminHeaders,
      ),
    );
    assert.equal(secretPatch.status, 200);
    const secretBody = await secretPatch.json();
    assert.equal(secretBody.values.scraping?.crawl4aiApiToken, '********');
    assert.equal(JSON.stringify(secretBody).includes('new-crawl-secret'), false);
  } finally {
    if (previous.auth === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = previous.auth;
    if (previous.ui === undefined) delete process.env.UI_ENABLED;
    else process.env.UI_ENABLED = previous.ui;
  }
});

test('api/config/setup-complete: POST failure returns apiError 500 internal_error', async () => {
  vi.spyOn(configManager, 'markSetupComplete').mockImplementation(async () => {
    throw new Error('DISK_FULL: driver detail');
  });
  const { POST } = await import('../src/app/api/config/setup-complete/route');
  const res = await POST(
    new NextRequest('http://localhost:3000/api/config/setup-complete', {
      method: 'POST',
    }),
  );
  const body = await assertApiError(res, 500, 'internal_error');
  assert.equal(String(body.message).includes('DISK_FULL'), false);
});

test('api/providers: POST missing fields returns apiError 400 validation_error', async () => {
  const { POST } = await import('../src/app/api/providers/route');
  const res = await POST(
    jsonReq('http://localhost:3000/api/providers', { type: 'openai' }),
  );
  await assertApiError(res, 400, 'validation_error');
});

test('api/providers/[id]: DELETE unknown id returns apiError 404 not_found', async () => {
  const { DELETE } = await import('../src/app/api/providers/[id]/route');
  const res = await DELETE(
    new NextRequest('http://localhost:3000/api/providers/missing', {
      method: 'DELETE',
    }),
  );
  await assertApiError(res, 404, 'not_found');
});

test('api/providers/[id]/models: POST unknown provider returns apiError 404 not_found', async () => {
  const { POST } = await import('../src/app/api/providers/[id]/models/route');
  const res = await POST(
    jsonReq('http://localhost:3000/api/providers/p1/models', { type: 'chat' }),
  );
  await assertApiError(res, 404, 'not_found');
});

test('api/providers: API key manages providers and models with UI disabled', async () => {
  const previous = { auth: process.env.AUTH_MODE, ui: process.env.UI_ENABLED };
  delete process.env.AUTH_MODE;
  process.env.UI_ENABLED = 'false';
  try {
    await configManager.hydrateFromDatabase();
    const { token } = await createApiKey(
      { name: 'provider-admin', scopes: ['rsch:admin'] },
      SYSTEM_ADMIN_ACTOR,
    );
    const headers = { authorization: `Bearer ${token}` };
    const collection = await import('../src/app/api/providers/route');
    await assertApiError(await collection.GET(new NextRequest('http://localhost:3000/api/providers')), 401, 'unauthorized');
    const reader = await createApiKey({ name: 'provider-reader', scopes: ['rsch:search:read'] }, SYSTEM_ADMIN_ACTOR);
    await assertApiError(await collection.GET(new NextRequest('http://localhost:3000/api/providers', { headers: { authorization: `Bearer ${reader.token}` } })), 403, 'forbidden');
    const item = await import('../src/app/api/providers/[id]/route');
    const models = await import('../src/app/api/providers/[id]/models/route');
    const secret = 'provider-test-secret';
    const created = await collection.POST(
      jsonReq(
        'http://localhost:3000/api/providers',
        {
          type: 'openai',
          name: 'test provider',
          config: { apiKey: secret, baseURL: 'http://127.0.0.1:1/v1' },
        },
        'POST',
        headers,
      ),
    );
    assert.equal(created.status, 201);
    const provider = await created.json();
    assert.equal(provider.config.apiKey, '********');
    assert.equal(JSON.stringify(provider).includes(secret), false);
    const url = `http://localhost:3000/api/providers/${provider.id}`;
    const updated = await item.PATCH(
      jsonReq(
        url,
        {
          name: 'renamed',
          config: { apiKey: '********', baseURL: 'http://127.0.0.1:1/v1' },
        },
        'PATCH',
        headers,
      ),
    );
    assert.equal(updated.status, 200, await updated.clone().text());
    assert.equal((await updated.json()).name, 'renamed');
    for (const name of ['first', 'changed']) {
      const added = await models.POST(
        jsonReq(
          `${url}/models`,
          { type: 'chat', key: 'test-model', name },
          'POST',
          headers,
        ),
      );
      assert.equal(added.status, 201);
    }
    const listed = await collection.GET(
      new NextRequest('http://localhost:3000/api/providers', { headers }),
    );
    assert.equal(listed.status, 200);
    const snapshot = await listed.json();
    assert.equal(JSON.stringify(snapshot).includes(secret), false);
    assert.equal(
      snapshot.providers
        .find((p: { id: string }) => p.id === provider.id)
        .chatModels.filter((m: { key: string }) => m.key === 'test-model')
        .length,
      1,
    );
    assert.equal(
      snapshot.providers
        .find((p: { id: string }) => p.id === provider.id)
        .chatModels.find((m: { key: string }) => m.key === 'test-model').name,
      'changed',
    );
    assert.equal(
      configManager
        .getProviderStore()
        .loadProviders()
        .find((p) => p.id === provider.id)?.config.apiKey,
      secret,
    );
    const { createDbConfigStore } = await import('@agent-fabric/core/config');
    assert.equal(
      JSON.stringify(
        await createDbConfigStore(getCoreDbClient()).loadAll(),
      ).includes(secret),
      false,
    );
    const removedModel = await models.DELETE(
      jsonReq(
        `${url}/models`,
        { type: 'chat', key: 'test-model' },
        'DELETE',
        headers,
      ),
    );
    assert.equal(removedModel.status, 200);
    const removed = await item.DELETE(
      new NextRequest(url, { method: 'DELETE', headers }),
    );
    assert.equal(removed.status, 200);
    await assertApiError(
      await item.DELETE(new NextRequest(url, { method: 'DELETE', headers })),
      404,
      'not_found',
    );
  } finally {
    if (previous.auth === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = previous.auth;
    if (previous.ui === undefined) delete process.env.UI_ENABLED;
    else process.env.UI_ENABLED = previous.ui;
  }
});

test('api/mcp-servers: POST blocked private URL returns apiError 400 blocked_address', async () => {
  const { POST } = await import('../src/app/api/mcp-servers/route');
  const res = await POST(
    jsonReq('http://localhost:3000/api/mcp-servers', {
      name: 'bad-mcp',
      url: 'http://169.254.169.254/latest/meta-data',
      scope: 'global_optional',
    }),
  );
  await assertApiError(res, 400, 'blocked_address');
});

test('api/mcp-servers/[id]: PATCH unknown id returns apiError 404 not_found', async () => {
  const { PATCH } = await import('../src/app/api/mcp-servers/[id]/route');
  const res = await PATCH(
    jsonReq(
      'http://localhost:3000/api/mcp-servers/nonexistent',
      { name: 'x' },
      'PATCH',
    ),
    { params: Promise.resolve({ id: 'nonexistent' }) },
  );
  await assertApiError(res, 404, 'not_found');
});

test('api/mcp-servers/test: POST invalid URL returns apiError 400 validation_error', async () => {
  const { POST } = await import('../src/app/api/mcp-servers/test/route');
  const res = await POST(jsonReq('http://localhost:3000/api/mcp-servers/test', { url: 'ftp://example.com' }));
  await assertApiError(res, 400, 'validation_error');
});

test('api/admin/audit-logs: GET db failure returns apiError 500 audit_logs_unavailable', async () => {
  const db = getSqliteDb() as unknown as {
    $client: { exec: (sql: string) => void };
  };
  db.$client.exec('ALTER TABLE audit_logs RENAME TO audit_logs_bak');
  try {
    const { GET } = await import('../src/app/api/admin/audit-logs/route');
    const res = await GET(
      new NextRequest('http://localhost:3000/api/admin/audit-logs'),
    );
    const body = await assertApiError(res, 500, 'audit_logs_unavailable');
    assert.equal(String(body.message).includes('no such table'), false);
  } finally {
    db.$client.exec('ALTER TABLE audit_logs_bak RENAME TO audit_logs');
  }
});

test('api/admin/auth: POST save failure returns apiError 500 failed_to_save_oidc_config', async () => {
  vi.spyOn(configManager, 'updateConfig').mockImplementation(async () => {
    throw new Error('SQLITE_BUSY: driver text');
  });
  const { POST } = await import('../src/app/api/admin/auth/route');
  const res = await POST(
    jsonReq('http://localhost:3000/api/admin/auth', { enabled: false }),
  );
  const body = await assertApiError(res, 500, 'failed_to_save_oidc_config');
  assert.equal(String(body.message).includes('SQLITE_BUSY'), false);
});

test('api/admin/auth/test: POST missing issuer returns apiError 400 invalid_request', async () => {
  const { POST } = await import('../src/app/api/admin/auth/test/route');
  const res = await POST(
    jsonReq('http://localhost:3000/api/admin/auth/test', {}),
  );
  await assertApiError(res, 400, 'invalid_request');
});

test('api/admin/infra: POST when locked returns apiError 403 infra_config_locked', async () => {
  const prev = process.env.INFRA_CONFIG_LOCKED;
  process.env.INFRA_CONFIG_LOCKED = 'true';
  try {
    const { POST } = await import('../src/app/api/admin/infra/route');
    const res = await POST(
      jsonReq('http://localhost:3000/api/admin/infra', {}),
    );
    await assertApiError(res, 403, 'infra_config_locked');
  } finally {
    if (prev === undefined) delete process.env.INFRA_CONFIG_LOCKED;
    else process.env.INFRA_CONFIG_LOCKED = prev;
  }
});

test('api/admin/infra/test: POST invalid target returns apiError 400 invalid_target', async () => {
  const { POST } = await import('../src/app/api/admin/infra/test/route');
  const res = await POST(
    jsonReq('http://localhost:3000/api/admin/infra/test', {
      target: 'unknown',
    }),
  );
  await assertApiError(res, 400, 'invalid_target');
});

test('api/model-roles: PUT save failure returns apiError 503 service_unavailable', async () => {
  vi.spyOn(configManager, 'updateConfig').mockImplementation(async () => {
    throw new Error('EACCES: driver text');
  });
  const { PUT } = await import('../src/app/api/model-roles/route');
  const res = await PUT(
    new Request('http://localhost:3000/api/model-roles', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        roles: { writerQuality: { targets: [] } },
      }),
    }),
  );
  const body = await assertApiError(res, 503, 'service_unavailable');
  assert.equal(String(body.message).includes('EACCES'), false);
});

test('api/model-roles/test: POST unauthenticated returns apiError 401 unauthorized', async () => {
  const prevAuth = process.env.AUTH_MODE;
  delete process.env.AUTH_MODE;
  try {
    const { POST } = await import('../src/app/api/model-roles/test/route');
    const res = await POST(
      jsonReq('http://localhost:3000/api/model-roles/test', { role: 'agent' }),
    );
    await assertApiError(res, 401, 'unauthorized');
  } finally {
    if (prevAuth === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = prevAuth;
  }
});

test('api/admin/scraping: POST save failure returns apiError 400 invalid_request', async () => {
  vi.spyOn(configManager, 'updateConfig').mockImplementation(async () => {
    throw new Error('SQLITE_ERROR: driver text');
  });
  const { POST } = await import('../src/app/api/admin/scraping/route');
  const res = await POST(
    jsonReq('http://localhost:3000/api/admin/scraping', {
      backend: 'crawl4ai',
    }),
  );
  const body = await assertApiError(res, 400, 'invalid_request');
  assert.equal(String(body.message).includes('SQLITE_ERROR'), false);
});

test('api/admin/scraping/test: POST blocked URL returns apiError 400 blocked_address', async () => {
  const { POST } = await import('../src/app/api/admin/scraping/test/route');
  const res = await POST(
    jsonReq('http://localhost:3000/api/admin/scraping/test', {
      testUrl: 'http://169.254.169.254/latest/meta-data',
    }),
  );
  await assertApiError(res, 400, 'blocked_address');
});

test('api/user/preferences: PATCH db failure returns apiError 503 service_unavailable', async () => {
  const store = await getLocalUserStore();
  assert.ok(store);
  const user = await store.createUser({
    username: `pref-user-${Date.now()}`,
    passwordHash: 'unused-hash',
    role: 'user',
  });
  const { token: sessionToken } = await getSessionManager(
    process.env,
    3600,
  ).create({
    sub: user.id,
    role: 'user',
    roles: ['user'],
    tenantId: 'default',
    authMethod: 'local',
  });
  const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}`;
  const client = getCoreDbClient();
  assert.ok(client.backend === 'sqlite');
  const db = client.sqlite;
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    if (sql.startsWith('UPDATE local_users SET preferences')) {
      throw new Error('SQLITE_CORRUPT: driver text');
    }
    return prepare(sql);
  });
  const prevAuth = process.env.AUTH_MODE;
  delete process.env.AUTH_MODE;
  try {
    const { PATCH } = await import('../src/app/api/user/preferences/route');
    const res = await PATCH(
      jsonReq(
        'http://localhost:3000/api/user/preferences',
        { theme: 'dark' },
        'PATCH',
        { cookie, origin: 'http://localhost:3000' },
      ),
    );
    const body = await assertApiError(res, 503, 'service_unavailable');
    assert.equal(String(body.message).includes('SQLITE_CORRUPT'), false);
  } finally {
    if (prevAuth === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = prevAuth;
  }
});

test('api/a2a: POST invalid JSON-RPC and missing scope return apiError', async () => {
  const { POST } = await import('../src/app/api/a2a/route');
  const badRpc = await POST(
    jsonReq('http://localhost:3000/api/a2a', { foo: 'bar' }),
  );
  assert.equal(badRpc.status, 400);
  assert.equal((await badRpc.json()).error.code, -32600);

  const { token } = await createApiKey(
    { name: 'scrape-only-311', scopes: ['rsch:search:read'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const forbidden = await POST(
    jsonReq(
      'http://localhost:3000/api/a2a',
      { jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'j1' } },
      'POST',
      { authorization: `Bearer ${token}` },
    ),
  );
  await assertApiError(forbidden, 403, 'forbidden');
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterAll, beforeAll, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-audit-actor-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.AF_RSCH_DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  process.env.AUTH_MODE = 'local';
  process.env.OIDC_ENABLED = 'false';
  process.env.HOSTNAME = '127.0.0.1';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-for-audit-actor';
  process.env.APP_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  delete process.env.AF_KEYS_URL;
  delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  return { tmpDir };
});

import configManager from '../src/lib/config';
import { listAuditLogs } from '../src/lib/audit/logger';
import { getLocalUserStore } from '../src/lib/auth/local';
import { getSessionManager, SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import { getRedisClient } from '../src/lib/cache';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';

let userId: string;
let headers: Record<string, string>;

beforeAll(async () => {
  await runMigrations();
  await configManager.hydrateFromDatabase(true);
  const store = await getLocalUserStore();
  assert.ok(store);
  const user = await store.createUser({
    username: 'audit-admin',
    passwordHash: 'unused-hash',
    role: 'admin',
  });
  userId = user.id;
  const { token } = await getSessionManager(process.env, 3600).create({
    sub: user.id,
    role: 'admin',
    roles: ['admin'],
    tenantId: 'default',
    authMethod: 'local',
  });
  headers = {
    'content-type': 'application/json',
    cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    origin: 'http://localhost:3000',
  };
});

afterAll(async () => {
  getRedisClient()?.disconnect();
  await closeDbConnections();
  resetMigrationsState();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function req(url: string, method: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost:3000${url}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });
}

/** The actors of the stored audit rows for `resource`, once one is written. */
async function auditActors(resource: string): Promise<Array<string | null>> {
  return vi.waitFor(async () => {
    const rows = (await listAuditLogs(100)).filter(
      (row) => row.resourceType === resource,
    );
    assert.ok(rows.length > 0, `no audit row for ${resource}`);
    return rows.map((row) => row.actor);
  });
}

test('a settings change records the signed-in user as the audit actor', async () => {
  const { PATCH } = await import('../src/app/api/settings/route');
  const res = await PATCH(
    req('/api/settings', 'PATCH', { setupComplete: { value: true } }),
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await auditActors('/api/settings'), [userId]);
});

test('a provider change records the signed-in user as the audit actor', async () => {
  const { POST } = await import('../src/app/api/providers/route');
  const res = await POST(
    req('/api/providers', 'POST', {
      type: 'openai',
      name: 'audited provider',
      config: { apiKey: 'audit-test-key', baseURL: 'http://127.0.0.1:1/v1' },
    }),
  );
  assert.equal(res.status, 201, await res.clone().text());
  assert.deepEqual(await auditActors('/api/providers'), [userId]);
});

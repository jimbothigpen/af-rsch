import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { NextRequest } from 'next/server';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-infra-db-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.AF_RSCH_DB_BACKEND = 'sqlite';
delete process.env.DATABASE_URL;
delete process.env.PGHOST;
delete process.env.INFRA_CONFIG_LOCKED;
process.env.AUTH_MODE = 'open-dev';
process.env.OIDC_ENABLED = 'false';
process.env.AUTH_OPEN_DEV_ALLOW_REMOTE = 'true';
process.env.HOSTNAME = '127.0.0.1';
process.env.APP_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const { handleInfraSettingsRequest } = await import(
  '../src/app/api/infra-settings/handler'
);
const { closeDbConnections } = await import('../src/lib/db/client');
const { runMigrations } = await import('../src/lib/db/migrate');

afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function call(method: 'GET' | 'PATCH', body?: unknown) {
  await runMigrations();
  const res = await handleInfraSettingsRequest(
    new NextRequest('http://127.0.0.1/api/infra-settings', {
      method,
      ...(body
        ? {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {}),
    }),
  );
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

test('GET /api/infra-settings reports database settings in non-production', async () => {
  const { status, json } = await call('GET');
  assert.equal(status, 200);
  const config = json.config as Record<string, unknown>;
  assert.ok(config.database && typeof config.database === 'object');
});

test('PATCH /api/infra-settings rejects database and postgres saves with 400', async () => {
  const dbRes = await call('PATCH', { database: { host: 'db.edited.test' } });
  assert.equal(dbRes.status, 400);

  const pgRes = await call('PATCH', { postgres: { host: 'db.api.test' } });
  assert.equal(pgRes.status, 400);
});

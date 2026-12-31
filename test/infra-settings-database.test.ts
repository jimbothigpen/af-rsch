import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { NextRequest } from 'next/server';

// Core's Infrastructure panel reads and writes the database group as
// `config.database`; the service stores it as `postgres`.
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
const { getBootstrapConfig, saveBootstrapConfig } = await import(
  '../src/lib/config/bootstrap'
);
const { closeDbConnections } = await import('../src/lib/db/client');

afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

type Part = Record<string, unknown>;

async function call(method: 'GET' | 'PATCH', body?: unknown) {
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
  assert.equal(res.status, 200);
  return (await res.json()) as {
    config: { postgres: Part; database: Part } & Record<string, unknown>;
  };
}

function seed() {
  saveBootstrapConfig({
    postgres: {
      ...getBootstrapConfig().postgres,
      host: 'db.saved.test',
      port: 6432,
      password: 'synthetic-secret',
    },
  });
}

test('saved database settings are reported as the database group', async () => {
  seed();
  const { config } = await call('GET');
  assert.equal(config.database?.host, 'db.saved.test');
  assert.equal(config.database?.port, 6432);
  assert.deepEqual(config.database, config.postgres);
  assert.notEqual(config.database.password, 'synthetic-secret');
});

test("the panel's edit of the database group is saved and keeps the secret", async () => {
  seed();
  const { config } = await call('GET');
  // The panel sends the whole draft, the untouched `postgres` part included.
  await call('PATCH', {
    ...config,
    database: { ...config.database, host: 'db.edited.test' },
  });
  const saved = getBootstrapConfig().postgres;
  assert.equal(saved.host, 'db.edited.test');
  assert.equal(saved.port, 6432);
  assert.equal(saved.password, 'synthetic-secret');
  assert.equal('database' in getBootstrapConfig(), false);
});

test('a client that edits `postgres` and returns `database` unchanged is saved', async () => {
  seed();
  const { config } = await call('GET');
  await call('PATCH', {
    ...config,
    postgres: { ...config.postgres, host: 'db.api.test' },
  });
  assert.equal(getBootstrapConfig().postgres.host, 'db.api.test');
  assert.equal(getBootstrapConfig().postgres.password, 'synthetic-secret');
});

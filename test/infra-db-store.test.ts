import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const savedEnv = { ...process.env };
let tmpDir = '';

function clearInfraEnv() {
  for (const key of Object.keys(process.env)) {
    if (
      /^(DATA_DIR|AF_BOOTSTRAP_PATH|APP_ENCRYPTION_KEY|INFRA_CONFIG_LOCKED|DB_|DATABASE_|PG|REDIS_|S3_|AUTH_|OIDC_|HOSTNAME|NODE_ENV)/.test(
        key,
      )
    ) {
      delete process.env[key];
    }
  }
}

async function callInfraApi(
  method: 'GET' | 'PATCH' | 'POST',
  body?: unknown,
  pathname = '/api/infra-settings',
) {
  const { handleInfraSettingsRequest } = await import(
    '../src/app/api/infra-settings/handler'
  );
  const res = await handleInfraSettingsRequest(
    new NextRequest(`http://127.0.0.1${pathname}`, {
      method,
      ...(body !== undefined
        ? {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }
        : {}),
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  clearInfraEnv();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-infra-db-store-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.APP_ENCRYPTION_KEY = ENCRYPTION_KEY;
  process.env.AUTH_MODE = 'open-dev';
  process.env.OIDC_ENABLED = 'false';
  process.env.AUTH_OPEN_DEV_ALLOW_REMOTE = 'true';
  process.env.HOSTNAME = '127.0.0.1';
});

afterEach(async () => {
  const { closeDbConnections } = await import('../src/lib/db/client');
  const { resetMigrationsState } = await import('../src/lib/db/migrate');
  const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
  await closeDbConnections();
  resetMigrationsState();
  clearInfraEnv();
  Object.assign(process.env, savedEnv);
  getBootstrapConfig(true);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('createDbInfraStore and /api/infra-settings', () => {
  test('imports old bootstrap.json redis and s3 into DB once, ignores database, keeps file, and encrypts secrets', async () => {
    const bootstrapPath = path.join(tmpDir, 'data', 'bootstrap.json');
    fs.mkdirSync(path.dirname(bootstrapPath), { recursive: true });
    fs.writeFileSync(
      bootstrapPath,
      JSON.stringify({
        version: 1,
        dbBackend: 'postgres',
        postgres: {
          host: 'ignored-pg-from-file.test',
          password: 'ignored-pg-password',
        },
        redis: {
          backend: 'standalone',
          url: 'redis://:redis-file-pass@redis.file.test:6379/0',
          password: 'redis-file-pass',
          keyPrefix: 'file_prefix:',
        },
        s3: {
          enabled: true,
          endpoint: 'https://s3.file.test',
          bucket: 'file-bucket',
          accessKey: 'file-access-key',
          secretKey: 's3-file-secret',
        },
      }),
    );

    const { runMigrations } = await import('../src/lib/db/migrate');
    await runMigrations();

    const { status, json } = await callInfraApi('GET');
    expect(status).toBe(200);

    const config = json.config as Record<string, Record<string, unknown>>;
    expect(config.redis?.url).toBe('********');
    expect(config.redis?.keyPrefix).toBe('file_prefix:');
    expect(config.s3?.endpoint).toBe('https://s3.file.test');
    expect(config.s3?.bucket).toBe('file-bucket');
    expect(config.s3?.secretKey).toBe('********');
    // Database settings in bootstrap.json are ignored.
    expect((config.database as Record<string, unknown>)?.host).not.toBe(
      'ignored-pg-from-file.test',
    );

    // Old bootstrap.json is never deleted.
    expect(fs.existsSync(bootstrapPath)).toBe(true);

    // Secrets are stored encrypted in app_config.
    const { getCoreDbClient } = await import('../src/lib/db/client');
    const db = getCoreDbClient();
    assert.equal(db.backend, 'sqlite');
    const rows = db.sqlite
      .prepare("SELECT key, value, is_secret FROM app_config WHERE key LIKE 'infra_settings.%'")
      .all() as Array<{ key: string; value: string; is_secret: number }>;

    const byKey = new Map(rows.map((r) => [r.key, r]));
    const redisRow = byKey.get('infra_settings.redis');
    const s3Row = byKey.get('infra_settings.s3');
    expect(redisRow).toBeDefined();
    expect(s3Row).toBeDefined();
    expect(redisRow!.value).toMatch(/^enc:v1:/);
    expect(s3Row!.value).toMatch(/^enc:v1:/);
    expect(redisRow!.value).not.toContain('redis-file-pass');
    expect(s3Row!.value).not.toContain('s3-file-secret');

    // Mutate bootstrap.json on disk: already-imported DB values must win.
    fs.writeFileSync(
      bootstrapPath,
      JSON.stringify({
        redis: { backend: 'standalone', keyPrefix: 'second_file_prefix:' },
        s3: { enabled: true, bucket: 'second-file-bucket' },
      }),
    );
    const second = await callInfraApi('GET');
    expect(second.status).toBe(200);
    const secondConfig = second.json.config as Record<string, Record<string, unknown>>;
    expect(secondConfig.redis?.keyPrefix).toBe('file_prefix:');
    expect(secondConfig.s3?.bucket).toBe('file-bucket');
  });

  test('saved database value wins over bootstrap.json', async () => {
    const bootstrapPath = path.join(tmpDir, 'data', 'bootstrap.json');
    fs.mkdirSync(path.dirname(bootstrapPath), { recursive: true });
    fs.writeFileSync(
      bootstrapPath,
      JSON.stringify({
        s3: {
          enabled: true,
          endpoint: 'https://s3.file.test',
          bucket: 'file-bucket',
          accessKey: 'file-ak',
          secretKey: 'file-sk',
        },
      }),
    );

    const { runMigrations } = await import('../src/lib/db/migrate');
    await runMigrations();

    const patch = await callInfraApi('PATCH', {
      s3: {
        enabled: true,
        endpoint: 'https://s3.saved.test',
        bucket: 'saved-bucket',
        accessKey: 'saved-ak',
        secretKey: 'saved-sk',
      },
    });
    expect(patch.status).toBe(200);

    const getRes = await callInfraApi('GET');
    expect(getRes.status).toBe(200);
    const s3 = (getRes.json.config as Record<string, Record<string, unknown>>).s3;
    expect(s3?.endpoint).toBe('https://s3.saved.test');
    expect(s3?.bucket).toBe('saved-bucket');
  });

  test('/api/infra-settings rejects database saves with 400 and hides/blocks database in production', async () => {
    const { runMigrations } = await import('../src/lib/db/migrate');
    await runMigrations();

    const saveDb = await callInfraApi('PATCH', {
      database: { host: 'db.example.test' },
    });
    expect(saveDb.status).toBe(400);

    const savePg = await callInfraApi('PATCH', {
      postgres: { host: 'db.example.test' },
    });
    expect(savePg.status).toBe(400);

    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    const prodGet = await callInfraApi('GET');
    expect(prodGet.status).toBe(200);
    const prodConfig = prodGet.json.config as Record<string, unknown>;
    expect(prodConfig.database).toBeUndefined();
    expect(prodConfig.postgres).toBeUndefined();
    expect(prodConfig.dbBackend).toBeUndefined();
    expect(prodGet.json.hidden).toEqual(['database']);

    const prodTest = await callInfraApi(
      'POST',
      { target: 'postgres' },
      '/api/infra-settings/test',
    );
    expect(prodTest.status).toBe(400);
  });
});

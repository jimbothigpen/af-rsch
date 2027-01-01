import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterAll, beforeAll, test, vi } from 'vitest';
import { Client } from 'pg';

// SQLite by default; PostgreSQL when TEST_POSTGRES_URL names a server.
const { PG_ADMIN_URL, PG_NAME, tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const PG_ADMIN_URL = process.env.TEST_POSTGRES_URL;
  const PG_NAME = `key_purge_${process.pid}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-purge-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = PG_ADMIN_URL ? 'postgres' : 'sqlite';
  process.env.AF_RSCH_DB_BACKEND = process.env.DB_BACKEND;
  delete process.env.DATABASE_URL;
  if (PG_ADMIN_URL) {
    const url = new URL(PG_ADMIN_URL);
    url.pathname = `/${PG_NAME}`;
    process.env.DATABASE_URL = url.href;
    process.env.DB_SSL = 'disable';
  }
  process.env.AUTH_MODE = 'open-dev';
  process.env.OIDC_ENABLED = 'false';
  process.env.HOSTNAME = '127.0.0.1';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.NEXT_RUNTIME = 'nodejs';
  return { PG_ADMIN_URL, PG_NAME, tmpDir };
});

import { closeDbConnections, getCoreDbClient } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';

const DAY = 86_400_000;

async function rows<T>(sql: string): Promise<T[]> {
  const client = getCoreDbClient();
  if (client.backend === 'postgres') return (await client.pool.query(sql)).rows as T[];
  return client.sqlite.prepare(sql).all() as T[];
}

async function insert(
  name: string,
  at: { revoked?: number; expires?: number },
  prefix = 'af_rsch_live_abcde',
) {
  const { getPgDb, getSqliteDb } = await import('../src/lib/db/client');
  const ago = (days?: number) => (days === undefined ? null : new Date(Date.now() - days * DAY));
  const values = {
    id: crypto.randomUUID(),
    name,
    keyPrefix: prefix,
    keyHash: crypto.randomUUID(),
    scopes: ['rsch:rag:read'],
    rateLimitRpm: 60,
    revokedAt: ago(at.revoked),
    expiresAt: ago(at.expires),
    createdAt: new Date(Date.now() - 100 * DAY),
    updatedAt: new Date(),
    tenantId: 'default',
  };
  if (PG_ADMIN_URL) {
    const { apiKeysPg } = await import('../src/lib/db/schema.pg');
    await getPgDb().insert(apiKeysPg).values(values);
  } else {
    const { apiKeys } = await import('../src/lib/db/schema.sqlite');
    await getSqliteDb().insert(apiKeys).values(values);
  }
  return values.id;
}

beforeAll(async () => {
  if (PG_ADMIN_URL) {
    const admin = new Client({ connectionString: PG_ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${PG_NAME}`);
    await admin.end();
  }
  resetMigrationsState();
  await runMigrations();
assert.equal(getCoreDbClient().backend, PG_ADMIN_URL ? 'postgres' : 'sqlite');
});
afterAll(async () => {
  vi.useRealTimers();
  await closeDbConnections();
  if (PG_ADMIN_URL) {
    const admin = new Client({ connectionString: PG_ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${PG_NAME} WITH (FORCE)`);
    await admin.end();
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('no table of the migrated database has a foreign key to api_keys', async () => {
  const found = PG_ADMIN_URL
    ? await rows(
        `SELECT conrelid::regclass::text AS tbl FROM pg_constraint
         WHERE contype = 'f' AND confrelid = 'api_keys'::regclass`,
      )
    : await rows(
        `SELECT m.name AS tbl FROM sqlite_master m, pragma_foreign_key_list(m.name) f
         WHERE m.type = 'table' AND f."table" = 'api_keys'`,
      );
  assert.deepEqual(found, []);
});

test('a started service purges keys dead for more than 7 days, with an audit entry each', async () => {
  const gone = [
    await insert('revoked-long', { revoked: 8 }),
    await insert('expired-long', { expires: 8 }),
  ];
  await insert('revoked-lately', { revoked: 6 });
  await insert('expired-lately', { expires: 6 });
  await insert('live', {});
  await insert('central', { revoked: 30, expires: 30 }, 'af_live_abcdefgh');

  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
  const { register } = await import('../src/instrumentation');
  await register();
  await vi.advanceTimersByTimeAsync(60_000);
  vi.useRealTimers();

  await vi.waitFor(
    async () =>
      assert.deepEqual(
        (await rows<{ name: string }>('SELECT name FROM api_keys ORDER BY name')).map((r) => r.name),
        ['central', 'expired-lately', 'live', 'revoked-lately'],
      ),
    { timeout: 20_000, interval: 100 },
  );
  const audited = await rows<{ resource_id: string }>(
    `SELECT resource_id FROM audit_logs WHERE action = 'api_key.purge'`,
  );
  assert.deepEqual(audited.map((r) => r.resource_id).sort(), [...gone].sort());
});

test('the list pages and searches the remaining keys on this backend', async () => {
  const { listApiKeys } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const list = async (query: string) => {
    const res = await listApiKeys(
      new Request(`http://localhost:3000/api/keys?all=true${query}`),
      { ...SYSTEM_ADMIN_ACTOR, userId: null, tenantId: 'default' },
    );
    assert.equal(res.status, 200);
    return (await res.json()) as { items: { name: string }[]; nextCursor: string | null };
  };
  assert.deepEqual((await list('')).items.map((k) => k.name), ['live']);
  assert.deepEqual((await list('&q=LIV')).items.map((k) => k.name), ['live']);
  const first = await list('&include=inactive&limit=3');
  const rest = await list(`&include=inactive&limit=3&cursor=${first.nextCursor}`);
  assert.equal(rest.nextCursor, null);
  assert.deepEqual([...first.items, ...rest.items].map((k) => k.name).sort(), [
    'central', 'expired-lately', 'live', 'revoked-lately',
  ]);
});

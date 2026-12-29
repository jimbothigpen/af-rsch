import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { Client } from 'pg';

const execFileAsync = promisify(execFile);

const SETTINGS_KEY = Buffer.alloc(32, 7).toString('base64');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function repoImport(relPath: string): string {
  return JSON.stringify(path.join(process.cwd(), relPath));
}

type ChildResult = { shapes: Record<'users' | 'api_keys' | 'audit_logs', { matches: boolean; differences: unknown[] }> };

async function runInChild<T = ChildResult>(env: Record<string, string>, body: string): Promise<T> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', body],
    {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH!,
        HOME: process.env.HOME!,
        NODE_ENV: 'test',
        AUTH_MODE: 'open-dev',
        APP_ENCRYPTION_KEY: SETTINGS_KEY,
        ...env,
      },
    },
  );
  const last = stdout.trim().split(/\r?\n/).pop() || 'null';
  return JSON.parse(last);
}

interface TestDb {
  backend: 'sqlite' | 'postgres';
  env: Record<string, string>;
  exec: (sql: string) => Promise<unknown>;
  query: (sql: string) => Promise<Record<string, unknown>[]>;
  close: () => Promise<unknown>;
}

async function openSqlite(): Promise<TestDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-core-tables-sqlite-'));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const dbPath = path.join(dir, 'data', 'db.sqlite');
  const withDb = <T>(fn: (db: InstanceType<typeof Database>) => T): T => {
    const db = new Database(dbPath);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  return {
    backend: 'sqlite',
    env: { DATA_DIR: dir, DB_BACKEND: 'sqlite' },
    exec: async (sql) => withDb((db) => db.exec(sql)),
    query: async (sql) => withDb((db) => db.prepare(sql).all() as Record<string, unknown>[]),
    close: async () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

async function openPostgres(): Promise<TestDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-core-tables-pg-'));
  const name = `core_tbl_${path.basename(dir).slice(-6).toLowerCase()}`;
  const admin = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(process.env.TEST_POSTGRES_URL!);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.href });
  await client.connect();
  return {
    backend: 'postgres',
    env: {
      DATA_DIR: dir,
      DB_BACKEND: 'postgres',
      DATABASE_URL: url.href,
      DB_SSL: 'disable',
    },
    exec: (sql) => client.query(sql),
    query: async (sql) => (await client.query(sql)).rows,
    close: async () => {
      await client.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const PRESENT_SCHEMA_SQLITE = `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    oidcSub TEXT NOT NULL,
    issuer TEXT NOT NULL,
    username TEXT NOT NULL,
    email TEXT,
    name TEXT,
    groups TEXT NOT NULL DEFAULT '[]',
    role TEXT NOT NULL DEFAULT 'user',
    preferences TEXT NOT NULL DEFAULT '{}',
    personalization TEXT NOT NULL DEFAULT '{}',
    createdAt TEXT NOT NULL,
    lastLoginAt TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE UNIQUE INDEX idx_users_issuer_sub ON users(issuer, oidcSub);

  CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    userId TEXT,
    name TEXT NOT NULL,
    keyPrefix TEXT NOT NULL,
    keyHash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL DEFAULT '[]',
    rateLimitRpm INTEGER NOT NULL DEFAULT 60,
    expiresAt TEXT,
    lastUsedAt TEXT,
    revokedAt TEXT,
    createdAt TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE UNIQUE INDEX idx_api_keys_hash ON api_keys(keyHash);
  CREATE INDEX idx_api_keys_user ON api_keys(userId);

  CREATE TABLE audit_logs (
    id TEXT PRIMARY KEY,
    actor TEXT,
    auth_method TEXT,
    resource_type TEXT,
    resource_id TEXT,
    action TEXT NOT NULL,
    summary TEXT,
    detail TEXT,
    tenant_id TEXT NOT NULL DEFAULT 'default',
    created_at TEXT NOT NULL
  );
  CREATE INDEX audit_logs_created_at_idx ON audit_logs(created_at);

  CREATE TABLE user_sessions (
    id TEXT PRIMARY KEY,
    userId TEXT NOT NULL,
    expiresAt TEXT NOT NULL,
    createdAt TEXT NOT NULL
  );

  CREATE TABLE rag_idempotency_keys (
    tenant_id TEXT NOT NULL DEFAULT 'default',
    actor_key TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    document_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX idx_rag_idempotency_keys_unique ON rag_idempotency_keys(tenant_id, actor_key, idempotency_key);
`;

const PRESENT_SCHEMA_PG = `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    oidc_sub TEXT NOT NULL,
    issuer TEXT NOT NULL,
    username TEXT NOT NULL,
    email TEXT,
    name TEXT,
    groups JSONB NOT NULL DEFAULT '[]'::jsonb,
    role TEXT NOT NULL DEFAULT 'user',
    preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
    personalization JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TEXT NOT NULL,
    last_login_at TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default',
    UNIQUE (issuer, oidc_sub)
  );

  CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
    rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
    expires_at TEXT,
    last_used_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE INDEX idx_api_keys_user ON api_keys(user_id);

  CREATE TABLE audit_logs (
    id TEXT PRIMARY KEY,
    actor TEXT,
    auth_method TEXT,
    resource_type TEXT,
    resource_id TEXT,
    action TEXT NOT NULL,
    summary TEXT,
    detail TEXT,
    tenant_id TEXT NOT NULL DEFAULT 'default',
    created_at TEXT NOT NULL
  );
  CREATE INDEX audit_logs_created_at_idx ON audit_logs(created_at);

  CREATE TABLE user_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE rag_idempotency_keys (
    tenant_id TEXT NOT NULL DEFAULT 'default',
    actor_key TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    document_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX idx_rag_idempotency_keys_unique ON rag_idempotency_keys(tenant_id, actor_key, idempotency_key);
`;

const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';
const USER_3 = '33333333-3333-4333-8333-333333333333';

const KEY_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_2_NON_UUID = 'legacy-key-non-uuid';
const KEY_3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const AUDIT_1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const AUDIT_2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const AUDIT_3 = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const T_MICRO = '2026-12-27T10:20:30.123456Z';
const T_EXPIRED = '2020-01-01T00:00:00.000000Z';

const SEED_SQL = `
  INSERT INTO users VALUES
    ('${USER_1}', 'sub-1', 'https://idp.example', 'alice', 'alice@example.com', 'Alice', '["admins"]', 'admin', '{"theme":"dark"}', '{"systemInstructions":"be brief"}', '${T_MICRO}', '2026-12-27T11:22:33.654321Z', 'default'),
    ('${USER_2}', 'sub-2', 'https://idp.example', 'bob', NULL, NULL, '[]', 'user', '{}', '{"tone":"casual"}', '2026-12-26T01:02:03.000000Z', '2026-12-26T02:03:04.000000Z', 'tenant-a'),
    ('${USER_3}', 'sub-3', 'https://idp.example', 'carol', 'carol@example.com', 'Carol', '["readers"]', 'user', '{"lang":"en"}', '{}', '2026-12-25T00:00:00.000000Z', '2026-12-25T00:00:00.000000Z', 'default');

  INSERT INTO api_keys VALUES
    ('${KEY_1}', '${USER_1}', 'alice-key', 'af_rsch_live_1', 'hash-1', '["rsch:search:read","rsch:rag:read"]', 120, '2027-01-01T00:00:00.111222Z', '${T_MICRO}', NULL, '2026-12-20T00:00:00.000000Z', 'default'),
    ('${KEY_2_NON_UUID}', 'env:admin', 'legacy-env-key', 'af_rsch_live_2', 'hash-2', '["rsch:admin"]', 60, NULL, NULL, NULL, '2026-12-21T00:00:00.000000Z', 'default'),
    ('${KEY_3}', NULL, 'unbound-revoked', 'af_rsch_live_3', 'hash-3', '[]', 30, NULL, NULL, '2026-12-22T05:06:07.789012Z', '2026-12-21T01:00:00.000000Z', 'tenant-a');

  INSERT INTO audit_logs VALUES
    ('${AUDIT_1}', '${USER_1}', 'oidc_session', 'chat', 'c1', 'chat.create', 'Created chat', 'detail-1', 'default', '${T_MICRO}'),
    ('${AUDIT_2}', NULL, NULL, NULL, NULL, 'system.boot', NULL, NULL, 'default', '2026-12-27T01:02:03.000000Z'),
    ('${AUDIT_3}', 'env:admin', 'local', 'api_key', '${KEY_1}', 'api_key.revoke', 'Revoked key', NULL, 'tenant-a', '2026-12-27T04:05:06.987654Z');

  INSERT INTO user_sessions VALUES
    ('sess-1', '${USER_1}', '2027-01-02T00:00:00.123456Z', '${T_MICRO}'),
    ('sess-2', '${USER_2}', '2027-01-03T00:00:00.000000Z', '2026-12-26T00:00:00.000000Z'),
    ('sess-3', 'env:admin', '2027-01-04T00:00:00.000000Z', '2026-12-27T00:00:00.000000Z');

  INSERT INTO rag_idempotency_keys VALUES
    ('default', 'u:1', 'k-1', 'doc-1', '${T_EXPIRED}'),
    ('default', 'u:2', 'k-2', 'doc-2', '${T_EXPIRED}'),
    ('tenant-a', 'u:3', 'k-3', 'doc-3', '${T_EXPIRED}');
`;

for (const [backend, open, skip] of [
  ['SQLite', openSqlite, false],
  ['PostgreSQL', openPostgres, !process.env.TEST_POSTGRES_URL],
] as const) {
  test(`${backend}: converts present-form shared tables (3 rows + nulls) to core form, drops expired rag_idempotency_keys, and second start changes nothing`, { skip }, async () => {
    const db = await open();
    try {
      await db.exec(backend === 'SQLite' ? PRESENT_SCHEMA_SQLITE : PRESENT_SCHEMA_PG);
      await db.exec(SEED_SQL);

      const checkScript = `
        import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
        import { getCoreDbClient } from ${repoImport('src/lib/db/client.ts')};
        import { checkTableShape } from '@agent-fabric/core/db';

        await runMigrations();
        const client = getCoreDbClient();
        const shapes = {
          users: await checkTableShape(client, 'users'),
          api_keys: await checkTableShape(client, 'api_keys'),
          audit_logs: await checkTableShape(client, 'audit_logs'),
        };
        console.log(JSON.stringify({ shapes }));
      `;

      const first = await runInChild(db.env, checkScript);
      assert.equal(first.shapes.users.matches, true, `users shape mismatch: ${first.shapes.users.differences}`);
      assert.equal(first.shapes.api_keys.matches, true, `api_keys shape mismatch: ${first.shapes.api_keys.differences}`);
      assert.equal(first.shapes.audit_logs.matches, true, `audit_logs shape mismatch: ${first.shapes.audit_logs.differences}`);

      // Every *_before_core backup table exists with 3 rows
      for (const tbl of ['users_before_core', 'api_keys_before_core', 'audit_logs_before_core', 'user_sessions_before_core']) {
        const cnt = await db.query(`SELECT COUNT(*) AS c FROM ${tbl}`);
        assert.ok(cnt[0]);
        assert.equal(Number(cnt[0].c), 3, `${tbl} should keep 3 rows`);
      }

      // Expired rag_idempotency_keys is dropped
      const ragIdemExists = backend === 'SQLite'
        ? await db.query(`SELECT name FROM sqlite_master WHERE type='table' AND name='rag_idempotency_keys'`)
        : await db.query(`SELECT to_regclass('rag_idempotency_keys') AS name`);
      if (backend === 'SQLite') {
        assert.equal(ragIdemExists.length, 0, 'rag_idempotency_keys should be dropped when expired');
      } else {
        assert.ok(ragIdemExists[0]);
        assert.equal(ragIdemExists[0].name, null, 'rag_idempotency_keys should be dropped when expired');
      }

      // Users: all 3 rows, nulls preserved, personalization moved into preferences
      const userRows = await db.query(
        backend === 'SQLite'
          ? `SELECT id, email, display_name, oidc_subject, preferences, tenant_id, created_at FROM users ORDER BY username`
          : `SELECT id::text AS id, email, display_name, oidc_subject, preferences::text AS preferences, tenant_id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at FROM users ORDER BY username`,
      );
      assert.equal(userRows.length, 3);
      assert.ok(userRows[0]);
      assert.equal(userRows[0].id, USER_1);
      assert.equal(userRows[0].display_name, 'Alice');
      assert.equal(userRows[0].oidc_subject, 'sub-1');
      const alicePrefs = typeof userRows[0].preferences === 'string' ? JSON.parse(userRows[0].preferences) : userRows[0].preferences;
      assert.equal(alicePrefs.theme, 'dark');
      assert.deepEqual(alicePrefs.personalization, { systemInstructions: 'be brief' });
      assert.ok(userRows[1]);
      assert.equal(userRows[1].email, null);
      assert.equal(userRows[1].display_name, null);
      assert.equal(userRows[1].tenant_id, 'tenant-a');
      if (backend === 'PostgreSQL') {
        assert.ok(userRows[0]);
        assert.equal(userRows[0].created_at, T_MICRO, 'users.created_at should keep microseconds on PG');
      }

      // api_keys: all 3 rows, non-UUID id replaced with UUID, non-user user_id moved to created_by, nulls preserved
      const keyRows = await db.query(
        backend === 'SQLite'
          ? `SELECT id, user_id, name, created_by, expires_at, last_used_at, revoked_at, tenant_id FROM api_keys ORDER BY name`
          : `SELECT id::text AS id, user_id::text AS user_id, name, created_by, expires_at, to_char(last_used_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_used_at, revoked_at, tenant_id FROM api_keys ORDER BY name`,
      );
      assert.equal(keyRows.length, 3);
      assert.ok(keyRows[0]);
      assert.equal(keyRows[0].id, KEY_1);
      assert.equal(keyRows[0].user_id, USER_1);
      if (backend === 'PostgreSQL') {
        assert.ok(keyRows[0]);
        assert.equal(keyRows[0].last_used_at, T_MICRO, 'api_keys.last_used_at should keep microseconds on PG');
      }
      assert.ok(keyRows[1]);
      assert.notEqual(keyRows[1].id, KEY_2_NON_UUID);
      assert.match(keyRows[1].id as string, UUID_RE, 'non-UUID api_keys.id must become a UUID');
      assert.equal(keyRows[1].user_id, null);
      assert.equal(keyRows[1].created_by, 'env:admin');
      assert.equal(keyRows[1].expires_at, null);
      assert.ok(keyRows[2]);
      assert.equal(keyRows[2].id, KEY_3);
      assert.equal(keyRows[2].user_id, null);
      assert.equal(keyRows[2].tenant_id, 'tenant-a');

      // audit_logs: all 3 rows, nulls preserved, microseconds kept on PG
      const auditRows = await db.query(
        backend === 'SQLite'
          ? `SELECT id, actor, summary, detail, action FROM audit_logs ORDER BY action`
          : `SELECT id::text AS id, actor, summary, detail, action, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at FROM audit_logs ORDER BY action`,
      );
      assert.equal(auditRows.length, 3);
      assert.ok(auditRows[1]);
      assert.equal(auditRows[1].id, AUDIT_1);
      if (backend === 'PostgreSQL') {
        assert.ok(auditRows[1]);
        assert.equal(auditRows[1].created_at, T_MICRO, 'audit_logs.created_at should keep microseconds on PG');
      }
      assert.ok(auditRows[2]);
      assert.equal(auditRows[2].actor, null);
      assert.equal(auditRows[2].summary, null);
      assert.equal(auditRows[2].detail, null);

      // user_sessions: all 3 rows arrived
      const sessRows = await db.query(
        backend === 'SQLite'
          ? `SELECT id, subject, user_id, created_at FROM user_sessions ORDER BY id`
          : `SELECT id, subject, user_id::text AS user_id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at FROM user_sessions ORDER BY id`,
      );
      assert.equal(sessRows.length, 3);
      assert.ok(sessRows[0]);
      assert.equal(sessRows[0].subject, USER_1);
      assert.equal(sessRows[0].user_id, USER_1);
      assert.ok(sessRows[2]);
      assert.equal(sessRows[2].subject, 'env:admin');
      assert.equal(sessRows[2].user_id, null);
      if (backend === 'PostgreSQL') {
        assert.ok(sessRows[0]);
        assert.equal(sessRows[0].created_at, T_MICRO, 'user_sessions.created_at should keep microseconds on PG');
      }

      // Second start changes nothing
      const ranBefore = await db.query(`SELECT id FROM ran_migrations ORDER BY id`);
      await runInChild(db.env, checkScript);
      const ranAfter = await db.query(`SELECT id FROM ran_migrations ORDER BY id`);
      assert.deepEqual(ranAfter, ranBefore, 'second start must not change ran_migrations');
      for (const tbl of ['users', 'api_keys', 'audit_logs', 'user_sessions']) {
        const cnt = await db.query(`SELECT COUNT(*) AS c FROM ${tbl}`);
        assert.ok(cnt[0]);
        assert.equal(Number(cnt[0].c), 3, `${tbl} must still have 3 rows after second start`);
      }
    } finally {
      await db.close();
    }
  });

  test(`${backend}: rag_idempotency_keys stays when an unexpired key exists`, { skip }, async () => {
    const db = await open();
    try {
      await db.exec(backend === 'SQLite' ? PRESENT_SCHEMA_SQLITE : PRESENT_SCHEMA_PG);
      const freshIso = new Date().toISOString();
      await db.exec(`
        INSERT INTO rag_idempotency_keys VALUES
          ('default', 'u:1', 'k-fresh', 'doc-1', '${freshIso}');
      `);
      await runInChild(
        db.env,
        `import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')}; await runMigrations(); console.log('true');`,
      );
      const rows = await db.query(`SELECT idempotency_key FROM rag_idempotency_keys`);
      assert.equal(rows.length, 1);
      assert.ok(rows[0]);
      assert.equal(rows[0].idempotency_key, 'k-fresh');
    } finally {
      await db.close();
    }
  });
}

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

function repoImport(relPath: string): string {
  return JSON.stringify(path.join(process.cwd(), relPath));
}

type JobRow = { id: string; chatId: string | null; messageId: string | null; userId: string | null; createdBy: string };
type ChildResult = { j1: JobRow | null; j2: JobRow | null; j3: JobRow | null; j4: JobRow | null; j5: JobRow | null };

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
  // The logger writes JSON lines to stdout too; they start with "ts".
  const last =
    stdout
      .trim()
      .split(/\r?\n/)
      .filter((line) => !line.startsWith('{"ts":'))
      .pop() || 'null';
  return JSON.parse(last);
}

interface TestDb {
  backend: 'sqlite' | 'postgres';
  env: Record<string, string>;
  dbFile?: string;
  dbUrlFile?: string;
  exec: (sql: string) => Promise<unknown>;
  query: (sql: string) => Promise<Record<string, unknown>[]>;
  close: () => Promise<unknown>;
}

async function openSqlite(): Promise<TestDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-jobs-opt2-sqlite-'));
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
    dbFile: dbPath,
    exec: async (sql) => withDb((db) => db.exec(sql)),
    query: async (sql) => withDb((db) => db.prepare(sql).all() as Record<string, unknown>[]),
    close: async () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

async function openPostgres(): Promise<TestDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-jobs-opt2-pg-'));
  const name = `jobs_o2_${path.basename(dir).slice(-6).toLowerCase()}`;
  const admin = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(process.env.TEST_POSTGRES_URL!);
  url.pathname = `/${name}`;
  const urlFile = path.join(dir, 'db-url.txt');
  fs.writeFileSync(urlFile, url.href, 'utf8');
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
    dbUrlFile: urlFile,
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

const U1 = '11111111-1111-4111-8111-111111111111';
const U_MISSING = '22222222-2222-4222-8222-222222222222';
const CHAT_UUID = '33333333-3333-4333-8333-333333333333';
const MSG_UUID = '44444444-4444-4444-8444-444444444444';
const JOB1_UUID = '55555555-5555-4555-8555-555555555551';
const JOB2_UUID = '55555555-5555-4555-8555-555555555552';
const JOB3_UUID = '55555555-5555-4555-8555-555555555553';
const JOB4_UUID = '55555555-5555-4555-8555-555555555554';
const JOB5_UUID = '55555555-5555-4555-8555-555555555555';

void `
  CREATE TABLE drizzle_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    run_on DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO drizzle_migrations (name) VALUES ('0000'), ('0001'), ('0002');

  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    oidc_subject TEXT NOT NULL,
    issuer TEXT NOT NULL,
    username TEXT NOT NULL,
    email TEXT,
    display_name TEXT,
    password_hash TEXT,
    groups TEXT NOT NULL DEFAULT '[]',
    role TEXT NOT NULL DEFAULT 'user',
    is_active INTEGER NOT NULL DEFAULT 1,
    session_version INTEGER NOT NULL DEFAULT 1,
    preferences TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    last_login_at INTEGER NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  INSERT INTO users (id, oidc_subject, issuer, username, role, created_at, updated_at, last_login_at)
  VALUES ('${U1}', 'sub-u1', 'https://idp.example', 'alice', 'user', 1768472430123, 1768472430123, 1768472430123);

  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    external_id TEXT,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    sources TEXT NOT NULL DEFAULT '[]',
    files TEXT NOT NULL DEFAULT '[]',
    mcp_server_ids TEXT NOT NULL DEFAULT '[]',
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  INSERT INTO chats (id, external_id, user_id, title, created_at)
  VALUES ('${CHAT_UUID}', 'chat_ext_1', '${U1}', 'Real Chat', 1768472430123);

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    external_id TEXT NOT NULL,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    backend_id TEXT NOT NULL,
    query TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    response_blocks TEXT NOT NULL DEFAULT '[]',
    agentic_digest TEXT,
    status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('answering', 'completed', 'error')),
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  INSERT INTO messages (id, external_id, chat_id, backend_id, query, created_at)
  VALUES ('${MSG_UUID}', 'msg_ext_1', '${CHAT_UUID}', 'b1', 'Real Msg', 1768472430123);

  CREATE TABLE research_jobs (
    id TEXT PRIMARY KEY,
    external_id TEXT,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    user_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'planning', 'awaiting_approval', 'running', 'verifying', 'synthesizing', 'completed', 'failed', 'cancelled')),
    effort TEXT NOT NULL DEFAULT 'deep',
    query TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    plan TEXT,
    source_registry TEXT NOT NULL DEFAULT '[]',
    agentic_digest TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  INSERT INTO research_jobs (id, external_id, chat_id, message_id, user_id, status, effort, query, created_at, updated_at) VALUES
    ('${JOB1_UUID}', 'job_real', '${CHAT_UUID}', '${MSG_UUID}', '${U1}', 'completed', 'deep', 'q1', 1768472430123, 1768472430123),
    ('${JOB2_UUID}', 'job_key', 'async_job_key', 'msg_job_key', 'key:k1', 'completed', 'deep', 'q2', 1768472430123, 1768472430123),
    ('${JOB3_UUID}', 'job_env', 'async_job_env', 'msg_job_env', 'env:admin', 'completed', 'deep', 'q3', 1768472430123, 1768472430123),
    ('${JOB4_UUID}', 'job_null', 'async_job_null', 'msg_job_null', NULL, 'queued', 'fast', 'q4', 1768472430123, 1768472430123),
    ('${JOB5_UUID}', 'job_ext_ref', 'chat_ext_1', 'msg_ext_1', '${U_MISSING}', 'completed', 'deep', 'q5', 1768472430123, 1768472430123);

  CREATE TABLE research_job_subagents (
    id TEXT PRIMARY KEY,
    external_id TEXT,
    job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
    specialist TEXT NOT NULL,
    goal TEXT NOT NULL,
    model_role TEXT NOT NULL DEFAULT 'deepSubagent',
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    steps_used INTEGER NOT NULL DEFAULT 0,
    max_steps INTEGER NOT NULL DEFAULT 5,
    summary TEXT,
    scratchpad_key TEXT,
    started_at INTEGER,
    finished_at INTEGER,
    error TEXT,
    created_at INTEGER NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  CREATE TABLE research_job_artifacts (
    id TEXT PRIMARY KEY,
    external_id TEXT,
    job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    content_text TEXT,
    s3_key TEXT,
    created_by TEXT NOT NULL DEFAULT 'orchestrator',
    created_at INTEGER NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  CREATE TABLE upload_files (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    name TEXT NOT NULL DEFAULT 'f',
    created_at INTEGER NOT NULL DEFAULT 0,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  CREATE TABLE upload_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id TEXT NOT NULL REFERENCES upload_files(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    content TEXT NOT NULL,
    embedding_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS chats_user_id_idx ON chats(user_id);
  CREATE INDEX IF NOT EXISTS messages_chat_id_idx ON messages(chat_id);
  CREATE INDEX IF NOT EXISTS messages_chat_id_external_id_idx ON messages(chat_id, external_id);
  CREATE INDEX IF NOT EXISTS upload_files_user_id_idx ON upload_files(user_id);
  CREATE UNIQUE INDEX IF NOT EXISTS research_job_artifacts_job_id_key_key ON research_job_artifacts(job_id, key);
`;

void `
  CREATE TABLE IF NOT EXISTS ran_migrations (
    id text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now(),
    tenant_id text NOT NULL DEFAULT 'default',
    created_at timestamptz NOT NULL DEFAULT now()
  );
  INSERT INTO ran_migrations (id) VALUES ('af_rsch_schema_tables') ON CONFLICT DO NOTHING;

  CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    oidc_subject TEXT NOT NULL,
    issuer TEXT NOT NULL,
    username TEXT NOT NULL,
    email TEXT,
    display_name TEXT,
    password_hash TEXT,
    groups JSONB NOT NULL DEFAULT '[]'::jsonb,
    role TEXT NOT NULL DEFAULT 'user',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    session_version INTEGER NOT NULL DEFAULT 1,
    preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_login_at TIMESTAMPTZ NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  INSERT INTO users (id, oidc_subject, issuer, username, role, created_at, updated_at, last_login_at)
  VALUES ('${U1}', 'sub-u1', 'https://idp.example', 'alice', 'user', NOW(), NOW(), NOW());

  CREATE TABLE chats (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_id TEXT,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    sources JSONB NOT NULL DEFAULT '[]'::jsonb,
    files JSONB NOT NULL DEFAULT '[]'::jsonb,
    mcp_server_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  INSERT INTO chats (id, external_id, user_id, title, created_at)
  VALUES ('${CHAT_UUID}', 'chat_ext_1', '${U1}', 'Real Chat', NOW());

  CREATE TABLE messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_id TEXT NOT NULL,
    chat_id UUID NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    backend_id TEXT NOT NULL,
    query TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    response_blocks JSONB NOT NULL DEFAULT '[]'::jsonb,
    agentic_digest TEXT,
    status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('answering', 'completed', 'error')),
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  INSERT INTO messages (id, external_id, chat_id, backend_id, query, created_at)
  VALUES ('${MSG_UUID}', 'msg_ext_1', '${CHAT_UUID}', 'b1', 'Real Msg', NOW());

  CREATE TABLE research_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_id TEXT,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    user_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'planning', 'awaiting_approval', 'running', 'verifying', 'synthesizing', 'completed', 'failed', 'cancelled')),
    effort TEXT NOT NULL DEFAULT 'deep',
    query TEXT NOT NULL,
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    plan JSONB,
    source_registry JSONB NOT NULL DEFAULT '[]'::jsonb,
    agentic_digest TEXT,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    completed_at TIMESTAMPTZ,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  INSERT INTO research_jobs (id, external_id, chat_id, message_id, user_id, status, effort, query, created_at, updated_at) VALUES
    ('${JOB1_UUID}', 'job_real', '${CHAT_UUID}', '${MSG_UUID}', '${U1}', 'completed', 'deep', 'q1', NOW(), NOW()),
    ('${JOB2_UUID}', 'job_key', 'async_job_key', 'msg_job_key', 'key:k1', 'completed', 'deep', 'q2', NOW(), NOW()),
    ('${JOB3_UUID}', 'job_env', 'async_job_env', 'msg_job_env', 'env:admin', 'completed', 'deep', 'q3', NOW(), NOW()),
    ('${JOB4_UUID}', 'job_null', 'async_job_null', 'msg_job_null', NULL, 'queued', 'fast', 'q4', NOW(), NOW()),
    ('${JOB5_UUID}', 'job_ext_ref', 'chat_ext_1', 'msg_ext_1', '${U_MISSING}', 'completed', 'deep', 'q5', NOW(), NOW());

  CREATE TABLE research_job_subagents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_id TEXT,
    job_id UUID NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
    specialist TEXT NOT NULL,
    goal TEXT NOT NULL,
    model_role TEXT NOT NULL DEFAULT 'deepSubagent',
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
    steps_used INTEGER NOT NULL DEFAULT 0,
    max_steps INTEGER NOT NULL DEFAULT 5,
    summary TEXT,
    scratchpad_key TEXT,
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  CREATE TABLE research_job_artifacts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_id TEXT,
    job_id UUID NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    content_text TEXT,
    s3_key TEXT,
    created_by TEXT NOT NULL DEFAULT 'orchestrator',
    created_at TIMESTAMPTZ NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  CREATE TABLE upload_files (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id TEXT,
    name TEXT NOT NULL DEFAULT 'f',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  CREATE TABLE upload_chunks (
    id SERIAL PRIMARY KEY,
    file_id UUID NOT NULL REFERENCES upload_files(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    content TEXT NOT NULL,
    embedding_json JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL
  );

  CREATE INDEX IF NOT EXISTS chats_user_id_idx ON chats(user_id);
  CREATE INDEX IF NOT EXISTS messages_chat_id_idx ON messages(chat_id);
  CREATE INDEX IF NOT EXISTS messages_chat_id_external_id_idx ON messages(chat_id, external_id);
  CREATE INDEX IF NOT EXISTS upload_files_user_id_idx ON upload_files(user_id);
  CREATE UNIQUE INDEX IF NOT EXISTS research_job_artifacts_job_id_key_key ON research_job_artifacts(job_id, key);
`;

const SEED_USERS_CHATS_JOBS_SQL = `
  INSERT INTO users (id, oidc_subject, issuer, username, role, created_at, updated_at, last_login_at, tenant_id)
  VALUES ('${U1}', 'sub-u1', 'https://idp.example', 'alice', 'user', 1768472430123, 1768472430123, 1768472430123, 'default');

  INSERT INTO chats (id, external_id, user_id, title, created_at, tenant_id)
  VALUES ('${CHAT_UUID}', 'chat_ext_1', '${U1}', 'Real Chat', 1768472430123, 'default');

  INSERT INTO messages (id, external_id, chat_id, backend_id, query, created_at, status, tenant_id)
  VALUES ('${MSG_UUID}', 'msg_ext_1', '${CHAT_UUID}', 'b1', 'Real Msg', 1768472430123, 'completed', 'default');

  CREATE TABLE _af_rj_pre17 (
    id TEXT PRIMARY KEY,
    external_id TEXT,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    user_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'planning', 'awaiting_approval', 'running', 'verifying', 'synthesizing', 'completed', 'failed', 'cancelled')),
    effort TEXT NOT NULL DEFAULT 'deep',
    query TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    plan TEXT,
    source_registry TEXT NOT NULL DEFAULT '[]',
    agentic_digest TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  DROP TABLE research_jobs;
  ALTER TABLE _af_rj_pre17 RENAME TO research_jobs;

  INSERT INTO research_jobs (id, external_id, chat_id, message_id, user_id, status, effort, query, created_at, updated_at) VALUES
    ('${JOB1_UUID}', 'job_real', '${CHAT_UUID}', '${MSG_UUID}', '${U1}', 'completed', 'deep', 'q1', 1768472430123, 1768472430123),
    ('${JOB2_UUID}', 'job_key', 'async_job_key', 'msg_job_key', 'key:k1', 'completed', 'deep', 'q2', 1768472430123, 1768472430123),
    ('${JOB3_UUID}', 'job_env', 'async_job_env', 'msg_job_env', 'env:admin', 'completed', 'deep', 'q3', 1768472430123, 1768472430123),
    ('${JOB4_UUID}', 'job_null', 'async_job_null', 'msg_job_null', NULL, 'queued', 'fast', 'q4', 1768472430123, 1768472430123),
    ('${JOB5_UUID}', 'job_ext_ref', 'chat_ext_1', 'msg_ext_1', '${U_MISSING}', 'completed', 'deep', 'q5', 1768472430123, 1768472430123);

  DELETE FROM ran_migrations WHERE id = 'af_rsch_0017_research_jobs_option2';
`;

const SEED_PG_PRE17_SQL = `
  INSERT INTO users (id, oidc_subject, issuer, username, role, created_at, updated_at, last_login_at, tenant_id)
  VALUES ('${U1}', 'sub-u1', 'https://idp.example', 'alice', 'user', NOW(), NOW(), NOW(), 'default');

  INSERT INTO chats (id, external_id, user_id, title, created_at, tenant_id)
  VALUES ('${CHAT_UUID}', 'chat_ext_1', '${U1}', 'Real Chat', NOW(), 'default');

  INSERT INTO messages (id, external_id, chat_id, backend_id, query, created_at, status, tenant_id)
  VALUES ('${MSG_UUID}', 'msg_ext_1', '${CHAT_UUID}', 'b1', 'Real Msg', NOW(), 'completed', 'default');

  ALTER TABLE research_jobs DROP CONSTRAINT IF EXISTS research_jobs_chat_id_fkey;
  ALTER TABLE research_jobs DROP CONSTRAINT IF EXISTS research_jobs_message_id_fkey;
  ALTER TABLE research_jobs DROP CONSTRAINT IF EXISTS research_jobs_user_id_fkey;
  ALTER TABLE research_jobs DROP COLUMN IF EXISTS created_by;
  ALTER TABLE research_jobs ALTER COLUMN chat_id TYPE text USING chat_id::text;
  ALTER TABLE research_jobs ALTER COLUMN chat_id SET NOT NULL;
  ALTER TABLE research_jobs ALTER COLUMN message_id TYPE text USING message_id::text;
  ALTER TABLE research_jobs ALTER COLUMN message_id SET NOT NULL;
  ALTER TABLE research_jobs ALTER COLUMN user_id TYPE text USING user_id::text;

  INSERT INTO research_jobs (id, external_id, chat_id, message_id, user_id, status, effort, query, created_at, updated_at) VALUES
    ('${JOB1_UUID}', 'job_real', '${CHAT_UUID}', '${MSG_UUID}', '${U1}', 'completed', 'deep', 'q1', NOW(), NOW()),
    ('${JOB2_UUID}', 'job_key', 'async_job_key', 'msg_job_key', 'key:k1', 'completed', 'deep', 'q2', NOW(), NOW()),
    ('${JOB3_UUID}', 'job_env', 'async_job_env', 'msg_job_env', 'env:admin', 'completed', 'deep', 'q3', NOW(), NOW()),
    ('${JOB4_UUID}', 'job_null', 'async_job_null', 'msg_job_null', NULL, 'queued', 'fast', 'q4', NOW(), NOW()),
    ('${JOB5_UUID}', 'job_ext_ref', 'chat_ext_1', 'msg_ext_1', '${U_MISSING}', 'completed', 'deep', 'q5', NOW(), NOW());

  DELETE FROM ran_migrations WHERE id = 'af_rsch_0017_research_jobs_option2';
`;

for (const [backend, open, skip] of [
  ['SQLite', openSqlite, false],
  ['PostgreSQL', openPostgres, !process.env.TEST_POSTGRES_URL],
] as const) {
  test(`${backend}: Option 2 migration preserves all 5 rows, sets nullable FKs + created_by, passes strict-db, and preserves ON DELETE SET NULL`, { skip }, async () => {
    const db = await open();
    try {
      await runInChild(db.env, `
        import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
        await runMigrations();
        console.log('true');
      `);
      await db.exec(backend === 'SQLite' ? SEED_USERS_CHATS_JOBS_SQL : SEED_PG_PRE17_SQL);

      const inspectScript = `
        import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
        import { dbRepo } from ${repoImport('src/lib/db/repository.ts')};

        await runMigrations();

        const j1 = await dbRepo.getResearchJob('job_real');
        const j2 = await dbRepo.getResearchJob('job_key');
        const j3 = await dbRepo.getResearchJob('job_env');
        const j4 = await dbRepo.getResearchJob('job_null');
        const j5 = await dbRepo.getResearchJob('job_ext_ref');

        console.log(JSON.stringify({ j1, j2, j3, j4, j5 }));
      `;

      const first = await runInChild(db.env, inspectScript);

      // All 5 rows preserved
      assert.equal(first.j1?.id, 'job_real');
      assert.equal(first.j1?.chatId, CHAT_UUID);
      assert.equal(first.j1?.messageId, MSG_UUID);
      assert.equal(first.j1?.userId, U1);
      assert.equal(first.j1?.createdBy, U1);

      assert.equal(first.j2?.id, 'job_key');
      assert.equal(first.j2?.chatId, null);
      assert.equal(first.j2?.messageId, null);
      assert.equal(first.j2?.userId, null);
      assert.equal(first.j2?.createdBy, 'key:k1');

      assert.equal(first.j3?.id, 'job_env');
      assert.equal(first.j3?.chatId, null);
      assert.equal(first.j3?.messageId, null);
      assert.equal(first.j3?.userId, null);
      assert.equal(first.j3?.createdBy, 'env:admin');

      assert.equal(first.j4?.id, 'job_null');
      assert.equal(first.j4?.chatId, null);
      assert.equal(first.j4?.messageId, null);
      assert.equal(first.j4?.userId, null);
      assert.equal(first.j4?.createdBy, '');

      assert.equal(first.j5?.id, 'job_ext_ref');
      assert.equal(first.j5?.chatId, CHAT_UUID);
      assert.equal(first.j5?.messageId, MSG_UUID);
      assert.equal(first.j5?.userId, null);
      assert.equal(first.j5?.createdBy, U_MISSING);

      if (backend === 'PostgreSQL') {
        const rows = await db.query(`
          SELECT column_name, udt_name, is_nullable
          FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name = 'research_jobs'
            AND column_name IN ('chat_id', 'message_id', 'user_id', 'created_by')
        `);
        const col = (name: string) => rows.find((r) => r.column_name === name);
        assert.equal(col('chat_id')?.udt_name, 'uuid');
        assert.equal(col('chat_id')?.is_nullable, 'YES');
        assert.equal(col('message_id')?.udt_name, 'uuid');
        assert.equal(col('message_id')?.is_nullable, 'YES');
        assert.equal(col('user_id')?.udt_name, 'uuid');
        assert.equal(col('user_id')?.is_nullable, 'YES');
        assert.equal(col('created_by')?.udt_name, 'text');
        assert.equal(col('created_by')?.is_nullable, 'NO');
      }

      // af-verify --only db --strict-db must report 0 findings on research_jobs, research_job_subagents, research_job_artifacts
      const verifyArgs = [
        'node_modules/@agent-fabric/verify/dist/cli.js',
        '.',
        '--only',
        'db',
        '--strict-db',
        ...(db.dbUrlFile ? ['--db-url-file', db.dbUrlFile] : ['--db-file', db.dbFile!]),
      ];
      let verifyOutput = '';
      try {
        const res = await execFileAsync(process.execPath, verifyArgs, { cwd: process.cwd() });
        verifyOutput = res.stdout + res.stderr;
      } catch (err: unknown) {
        const output = err as { stdout?: string; stderr?: string };
        verifyOutput = (output.stdout || '') + (output.stderr || '');
      }
      const targetFindings = verifyOutput
        .split(/\r?\n/)
        .filter((line) => /^\s*rule \d+: (research_jobs|research_job_subagents|research_job_artifacts)\b/.test(line));
      assert.deepEqual(
        targetFindings,
        [],
        `Expected 0 strict-db findings for target tables, got:\n${targetFindings.join('\n')}`,
      );

      // Idempotent second run
      const second = await runInChild(db.env, inspectScript);
      assert.deepEqual(second, first);

      // Deleting message, chat, and user leaves job intact with NULL FK and preserved created_by
      const deleteScript = `
        import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
        import { dbRepo } from ${repoImport('src/lib/db/repository.ts')};
        import { getDbBackend, getPgPool, getSqliteInstance } from ${repoImport('src/lib/db/index.ts')};

        await runMigrations();
        if (getDbBackend() === 'postgres') {
          const pool = getPgPool();
          await pool.query("DELETE FROM messages WHERE id = '${MSG_UUID}'");
        } else {
          getSqliteInstance().prepare("DELETE FROM messages WHERE id = '${MSG_UUID}'").run();
        }
        const afterMsg = await dbRepo.getResearchJob('job_real');

        await dbRepo.deleteChatWithMessages('${CHAT_UUID}');
        const afterChat = await dbRepo.getResearchJob('job_real');

        if (getDbBackend() === 'postgres') {
          const pool = getPgPool();
          await pool.query("DELETE FROM users WHERE id = '${U1}'");
        } else {
          getSqliteInstance().prepare("DELETE FROM users WHERE id = '${U1}'").run();
        }
        const afterUser = await dbRepo.getResearchJob('job_real');

        console.log(JSON.stringify({ afterMsg, afterChat, afterUser }));
      `;
      const del = await runInChild<{ afterMsg: JobRow | null; afterChat: JobRow | null; afterUser: JobRow | null }>(db.env, deleteScript);
      assert.equal(del.afterMsg?.id, 'job_real');
      assert.equal(del.afterMsg?.messageId, null);
      assert.equal(del.afterMsg?.chatId, CHAT_UUID);
      assert.equal(del.afterMsg?.createdBy, U1);

      assert.equal(del.afterChat?.id, 'job_real');
      assert.equal(del.afterChat?.chatId, null);
      assert.equal(del.afterChat?.createdBy, U1);

      assert.equal(del.afterUser?.id, 'job_real');
      assert.equal(del.afterUser?.userId, null);
      assert.equal(del.afterUser?.createdBy, U1);
    } finally {
      await db.close();
    }
  });
}

test('startAsyncResearchJob stores null chatId/messageId and resolves createdBy + nullable userId', async () => {
  const db = await openSqlite();
  try {
    const script = `
      import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
      import { dbRepo } from ${repoImport('src/lib/db/repository.ts')};
      import { startAsyncResearchJob } from ${repoImport('src/lib/agents/deep/jobRunner.ts')};
      import { getDbBackend, getSqliteInstance } from ${repoImport('src/lib/db/index.ts')};

      await runMigrations();
      const sqlite = getSqliteInstance();
      sqlite.prepare(\`
        INSERT INTO users (id, oidc_subject, issuer, username, role, created_at, updated_at, last_login_at, tenant_id)
        VALUES ('${U1}', 'sub-u1', 'https://idp.example', 'alice', 'user', 1768472430123, 1768472430123, 1768472430123, 'default')
      \`).run();

      const jUser = await startAsyncResearchJob({
        query: 'q user',
        mode: 'fast',
        ragActor: { userId: '${U1}', groups: [], role: 'user', oidcEnabled: true, tenantId: 'default' },
      });
      const jKey = await startAsyncResearchJob({
        query: 'q key',
        mode: 'fast',
        ragActor: { userId: null, keyId: 'k_abc', groups: [], role: 'user', oidcEnabled: true, tenantId: 'default' },
      });
      const jAdmin = await startAsyncResearchJob({
        query: 'q admin',
        mode: 'fast',
        ragActor: { userId: 'env:admin', groups: [], role: 'admin', oidcEnabled: false, tenantId: 'default' },
      });

      const rUser = await dbRepo.getResearchJob(jUser.jobId);
      const rKey = await dbRepo.getResearchJob(jKey.jobId);
      const rAdmin = await dbRepo.getResearchJob(jAdmin.jobId);

      console.log(JSON.stringify({ rUser, rKey, rAdmin }));
    `;
    const res = await runInChild<{ rUser: JobRow | null; rKey: JobRow | null; rAdmin: JobRow | null }>({
      ...db.env,
      AUTH_MODE: 'local',
      LOCAL_ADMIN_USERNAME: 'admin',
      LOCAL_ADMIN_PASSWORD: 'admin-password-123456',
    }, script);
    assert.equal(res.rUser?.chatId, null);
    assert.equal(res.rUser?.messageId, null);
    assert.equal(res.rUser?.userId, U1);
    assert.equal(res.rUser?.createdBy, U1);

    assert.equal(res.rKey?.chatId, null);
    assert.equal(res.rKey?.messageId, null);
    assert.equal(res.rKey?.userId, null);
    assert.equal(res.rKey?.createdBy, 'key:k_abc');

    assert.equal(res.rAdmin?.chatId, null);
    assert.equal(res.rAdmin?.messageId, null);
    assert.equal(res.rAdmin?.userId, null);
    assert.equal(res.rAdmin?.createdBy, 'env:admin');
  } finally {
    await db.close();
  }
});

test('owner access checks use created_by across user, API key, and local admin', async () => {
  const db = await openSqlite();
  try {
    const script = `
      import { NextRequest } from 'next/server';
      import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
      import { dbRepo } from ${repoImport('src/lib/db/repository.ts')};
      import { getSqliteInstance } from ${repoImport('src/lib/db/index.ts')};
      import { createApiKey } from ${repoImport('src/lib/auth/apiKeys.ts')};
      import { hashPassword } from '@agent-fabric/core/auth';
      import { createAuthSession, SESSION_COOKIE_NAME } from ${repoImport('src/lib/auth/session.ts')};
      import { POST as localLogin } from ${repoImport('src/app/api/auth/login/route.ts')};
      import { GET as getJob } from ${repoImport('src/app/api/jobs/[id]/route.ts')};
      import { GET as streamJob } from ${repoImport('src/app/api/jobs/[id]/stream/route.ts')};
      import { POST as a2aPost } from ${repoImport('src/app/api/a2a/route.ts')};

      process.env.AUTH_MODE = 'local';
      await runMigrations();

      const sqlite = getSqliteInstance();
      const U2 = '22222222-2222-4222-8222-222222222299';
      sqlite.prepare(\`
        INSERT INTO users (id, oidc_subject, issuer, username, role, created_at, updated_at, last_login_at, tenant_id)
        VALUES
          ('${U1}', 'sub-u1', 'https://idp.example', 'alice', 'user', 1768472430123, 1768472430123, 1768472430123, 'default'),
          ('\${U2}', 'sub-u2', 'https://idp.example', 'bob', 'user', 1768472430123, 1768472430123, 1768472430123, 'default')
      \`).run();

      const now = new Date().toISOString();
      const k1 = await createApiKey(
        { name: 'k1', scopes: ['rsch:search:read', 'rsch:research:run'] },
        { userId: null, keyId: 'k1_creator', groups: [], role: 'user', oidcEnabled: true, tenantId: 'default' },
      );
      const k2 = await createApiKey(
        { name: 'k2', scopes: ['rsch:search:read', 'rsch:research:run'] },
        { userId: null, keyId: 'k2_creator', groups: [], role: 'user', oidcEnabled: true, tenantId: 'default' },
      );

      await dbRepo.createResearchJob({
        id: 'job_own_u1',
        chatId: null,
        messageId: null,
        userId: '${U1}',
        createdBy: '${U1}',
        tenantId: 'default',
        status: 'completed',
        effort: 'fast',
        query: 'u1 query',
        configJson: {},
        planJson: null,
        sourceRegistryJson: [],
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      });
      await dbRepo.createResearchJob({
        id: 'job_own_k1',
        chatId: null,
        messageId: null,
        userId: null,
        createdBy: \`key:\${k1.apiKey.id}\`,
        tenantId: 'default',
        status: 'completed',
        effort: 'fast',
        query: 'k1 query',
        configJson: {},
        planJson: null,
        sourceRegistryJson: [],
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      });
      await dbRepo.createResearchJob({
        id: 'job_own_env',
        chatId: null,
        messageId: null,
        userId: null,
        createdBy: 'env:admin',
        tenantId: 'default',
        status: 'completed',
        effort: 'fast',
        query: 'env query',
        configJson: {},
        planJson: null,
        sourceRegistryJson: [],
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      });

      const cookieName = SESSION_COOKIE_NAME;
      const u1Session = await createAuthSession({
        id: '${U1}', oidcSub: 'sub-u1', issuer: 'https://idp.example', username: 'alice',
        groups: [], role: 'user', preferences: {}, personalization: {}, createdAt: now, lastLoginAt: now, tenantId: 'default',
      });
      const u2Session = await createAuthSession({
        id: U2, oidcSub: 'sub-u2', issuer: 'https://idp.example', username: 'bob',
        groups: [], role: 'user', preferences: {}, personalization: {}, createdAt: now, lastLoginAt: now, tenantId: 'default',
      });
      process.env.LOCAL_ADMIN_PASSWORD_HASH = await hashPassword('admin-password-123456');
      const loginRes = await localLogin(new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost',
          host: 'localhost',
        },
        body: JSON.stringify({ username: 'admin', password: 'admin-password-123456' }),
      }));
      const setCookie = loginRes.headers.get('set-cookie') || '';
      const adminCookie = setCookie.split(';')[0].split('=').slice(1).join('=');
      const u1Cookie = u1Session.rawToken;
      const u2Cookie = u2Session.rawToken;

      const callGetJob = async (id, cookie) => {
        const req = new NextRequest(\`http://localhost/api/jobs/\${id}\`, { headers: { cookie: \`\${cookieName}=\${cookie}\` } });
        const res = await getJob(req, { params: Promise.resolve({ id }) });
        return res.status;
      };

      const callStreamBearer = async (id, token) => {
        const req = new NextRequest(\`http://localhost/api/jobs/\${id}/stream\`, { headers: { authorization: \`Bearer \${token}\` } });
        const res = await streamJob(req, { params: Promise.resolve({ id }) });
        await res.body?.cancel();
        return res.status;
      };

      const callA2AGet = async (id, header) => {
        const req = new Request('http://localhost/api/a2a', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...header },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { id } }),
        });
        const res = await a2aPost(req);
        const json = await res.json();
        return Boolean(json.result && !json.error);
      };

      console.log(JSON.stringify({
        u1Own: await callGetJob('job_own_u1', u1Cookie),
        u2OnU1: await callGetJob('job_own_u1', u2Cookie),
        u1OnK1: await callGetJob('job_own_k1', u1Cookie),
        u1OnEnv: await callGetJob('job_own_env', u1Cookie),
        adminOnU1: await callGetJob('job_own_u1', adminCookie),
        adminOnEnv: await callGetJob('job_own_env', adminCookie),
        k1OwnStream: await callStreamBearer('job_own_k1', k1.token),
        k2OnK1Stream: await callStreamBearer('job_own_k1', k2.token),
        k1OnU1A2A: await callA2AGet('job_own_u1', { authorization: \`Bearer \${k1.token}\` }),
        k1OnK1A2A: await callA2AGet('job_own_k1', { authorization: \`Bearer \${k1.token}\` }),
      }));
    `;
    const res = await runInChild<{ u1Own: number; u2OnU1: number; u1OnK1: number; u1OnEnv: number; adminOnU1: number; adminOnEnv: number; k1OwnStream: number; k2OnK1Stream: number; k1OnU1A2A: boolean; k1OnK1A2A: boolean }>({
      ...db.env,
      AUTH_MODE: 'local',
      LOCAL_ADMIN_USERNAME: 'admin',
      LOCAL_ADMIN_PASSWORD: 'admin-password-123456',
    }, script);
    assert.equal(res.u1Own, 200);
    assert.equal(res.u2OnU1, 403);
    assert.equal(res.u1OnK1, 403);
    assert.equal(res.u1OnEnv, 403);
    assert.equal(res.adminOnU1, 200);
    assert.equal(res.adminOnEnv, 200);
    assert.equal(res.k1OwnStream, 200);
    assert.equal(res.k2OnK1Stream, 403);
    assert.equal(res.k1OnU1A2A, false);
    assert.equal(res.k1OnK1A2A, true);
  } finally {
    await db.close();
  }
});

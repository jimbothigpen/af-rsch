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

type JobRow = { id: string; userId: string | null; createdBy: string; configJson: unknown; planJson: unknown; sourceRegistryJson: unknown; agenticDigest: string | null; error: string | null; completedAt: string | null };
type SubagentRow = { id: string; jobId: string; summary: string | null; startedAt: string | null; finishedAt: string | null; error: string | null };
type ArtifactRow = { id: string; jobId: string; contentText: string | null; s3Key: string | null };
type ChildResult = { j1: JobRow | null; j2: JobRow | null; j3: JobRow | null;
  s1: SubagentRow[]; s2: SubagentRow[]; s3: SubagentRow[];
  a1: ArtifactRow[]; a2: ArtifactRow[]; a3: ArtifactRow[] };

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
  dbFile?: string;
  dbUrlFile?: string;
  exec: (sql: string) => Promise<unknown>;
  query: (sql: string) => Promise<Record<string, unknown>[]>;
  close: () => Promise<unknown>;
}

async function openSqlite(): Promise<TestDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-jobs-rules-sqlite-'));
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-jobs-rules-pg-'));
  const name = `jobs_r_${path.basename(dir).slice(-6).toLowerCase()}`;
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
const JOB_UUID = '55555555-5555-4555-8555-555555555555';
const SUB_UUID = '66666666-6666-4666-8666-666666666666';
const ART_UUID = '77777777-7777-4777-8777-777777777777';

const T1_PG = '2026-01-15T10:20:30.123456Z';
const T2_PG = '2026-02-20T12:00:00.654321Z';
const T3_PG = '2026-03-01T00:00:00.000000Z';

const PRESENT_SQLITE = `
  CREATE TABLE drizzle_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    run_on DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO drizzle_migrations (name) VALUES ('0000'), ('0001'), ('0002');

  CREATE TABLE research_jobs (
    id TEXT PRIMARY KEY,
    chatId TEXT NOT NULL,
    messageId TEXT NOT NULL,
    userId TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    effort TEXT NOT NULL DEFAULT 'deep',
    query TEXT NOT NULL,
    configJson TEXT NOT NULL DEFAULT '{}',
    planJson TEXT,
    sourceRegistryJson TEXT NOT NULL DEFAULT '[]',
    agenticDigest TEXT,
    error TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    completedAt TEXT,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE INDEX idx_research_jobs_chat ON research_jobs(chatId);
  CREATE INDEX idx_research_jobs_user ON research_jobs(userId);
  CREATE INDEX idx_research_jobs_status ON research_jobs(status);

  CREATE TABLE research_job_subagents (
    id TEXT PRIMARY KEY,
    jobId TEXT NOT NULL,
    specialist TEXT NOT NULL,
    goal TEXT NOT NULL,
    modelRole TEXT NOT NULL DEFAULT 'deepSubagent',
    status TEXT NOT NULL DEFAULT 'queued',
    stepsUsed INTEGER NOT NULL DEFAULT 0,
    maxSteps INTEGER NOT NULL DEFAULT 5,
    summary TEXT,
    scratchpadKey TEXT,
    startedAt TEXT,
    finishedAt TEXT,
    error TEXT
  );
  CREATE INDEX idx_research_job_subagents_job ON research_job_subagents(jobId);

  CREATE TABLE research_job_artifacts (
    id TEXT PRIMARY KEY,
    jobId TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    contentText TEXT,
    s3Key TEXT,
    createdBy TEXT NOT NULL DEFAULT 'orchestrator',
    createdAt TEXT NOT NULL
  );
  CREATE INDEX idx_research_job_artifacts_job ON research_job_artifacts(jobId);
  CREATE UNIQUE INDEX idx_research_job_artifacts_job_key ON research_job_artifacts(jobId, key);

  INSERT INTO research_jobs (id, chatId, messageId, userId, status, effort, query, configJson, planJson, sourceRegistryJson, agenticDigest, error, createdAt, updatedAt, completedAt) VALUES
    ('job_legacy_1', 'chat-a', 'msg-a', '${U1}', 'completed', 'deep', 'q1', '{"sources":["web"]}', '{"title":"P1"}', '[{"url":"https://a.example"}]', 'digest-1', NULL, '${T1_PG}', '${T2_PG}', '${T3_PG}'),
    ('${JOB_UUID}', 'chat-b', 'msg-b', NULL, 'running', 'fast', 'q2', '{}', NULL, '[]', NULL, NULL, '${T2_PG}', '${T2_PG}', NULL),
    ('job_legacy_3', 'chat-c', 'msg-c', 'key:k1', 'failed', 'deep', 'q3', '{"sources":["academic"]}', NULL, '[]', NULL, 'boom', '${T3_PG}', '${T3_PG}', '${T3_PG}');

  INSERT INTO research_job_subagents (id, jobId, specialist, goal, modelRole, status, stepsUsed, maxSteps, summary, scratchpadKey, startedAt, finishedAt, error) VALUES
    ('sub_1', 'job_legacy_1', 'web_researcher', 'goal 1', 'deepSubagent', 'completed', 3, 5, 'sum 1', 'sk_1', '${T1_PG}', '${T2_PG}', NULL),
    ('${SUB_UUID}', '${JOB_UUID}', 'academic_analyst', 'goal 2', 'deepSubagent', 'running', 1, 5, NULL, NULL, '${T2_PG}', NULL, NULL),
    ('sub_3', 'job_legacy_3', 'fact_verifier', 'goal 3', 'deepSubagent', 'failed', 2, 5, NULL, NULL, NULL, '${T3_PG}', 'sub err');

  INSERT INTO research_job_artifacts (id, jobId, key, kind, contentText, s3Key, createdBy, createdAt) VALUES
    ('art_1', 'job_legacy_1', 'final_report', 'draft', 'Report text', NULL, 'writer', '${T1_PG}'),
    ('${ART_UUID}', '${JOB_UUID}', 'notes', 'note', NULL, 's3://bucket/notes', 'orchestrator', '${T2_PG}'),
    ('art_3', 'job_legacy_3', 'ui_blocks', 'table', '[]', NULL, 'writer', '${T3_PG}');
`;

const PRESENT_PG = `
  CREATE TABLE research_jobs (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    user_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    effort TEXT NOT NULL DEFAULT 'deep',
    query TEXT NOT NULL,
    config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    plan_json JSONB,
    source_registry_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    agentic_digest TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE INDEX idx_research_jobs_chat ON research_jobs(chat_id);
  CREATE INDEX idx_research_jobs_user ON research_jobs(user_id);
  CREATE INDEX idx_research_jobs_status ON research_jobs(status);

  CREATE TABLE research_job_subagents (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
    specialist TEXT NOT NULL,
    goal TEXT NOT NULL,
    model_role TEXT NOT NULL DEFAULT 'deepSubagent',
    status TEXT NOT NULL DEFAULT 'queued',
    steps_used INTEGER NOT NULL DEFAULT 0,
    max_steps INTEGER NOT NULL DEFAULT 5,
    summary TEXT,
    scratchpad_key TEXT,
    started_at TEXT,
    finished_at TEXT,
    error TEXT
  );
  CREATE INDEX idx_research_job_subagents_job ON research_job_subagents(job_id);

  CREATE TABLE research_job_artifacts (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note',
    content_text TEXT,
    s3_key TEXT,
    created_by TEXT NOT NULL DEFAULT 'orchestrator',
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_research_job_artifacts_job ON research_job_artifacts(job_id);
  CREATE UNIQUE INDEX idx_research_job_artifacts_job_key ON research_job_artifacts(job_id, key);

  INSERT INTO research_jobs (id, chat_id, message_id, user_id, status, effort, query, config_json, plan_json, source_registry_json, agentic_digest, error, created_at, updated_at, completed_at) VALUES
    ('job_legacy_1', 'chat-a', 'msg-a', '${U1}', 'completed', 'deep', 'q1', '{"sources":["web"]}'::jsonb, '{"title":"P1"}'::jsonb, '[{"url":"https://a.example"}]'::jsonb, 'digest-1', NULL, '${T1_PG}', '${T2_PG}', '${T3_PG}'),
    ('${JOB_UUID}', 'chat-b', 'msg-b', NULL, 'running', 'fast', 'q2', '{}'::jsonb, NULL, '[]'::jsonb, NULL, NULL, '${T2_PG}', '${T2_PG}', NULL),
    ('job_legacy_3', 'chat-c', 'msg-c', 'key:k1', 'failed', 'deep', 'q3', '{"sources":["academic"]}'::jsonb, NULL, '[]'::jsonb, NULL, 'boom', '${T3_PG}', '${T3_PG}', '${T3_PG}');

  INSERT INTO research_job_subagents (id, job_id, specialist, goal, model_role, status, steps_used, max_steps, summary, scratchpad_key, started_at, finished_at, error) VALUES
    ('sub_1', 'job_legacy_1', 'web_researcher', 'goal 1', 'deepSubagent', 'completed', 3, 5, 'sum 1', 'sk_1', '${T1_PG}', '${T2_PG}', NULL),
    ('${SUB_UUID}', '${JOB_UUID}', 'academic_analyst', 'goal 2', 'deepSubagent', 'running', 1, 5, NULL, NULL, '${T2_PG}', NULL, NULL),
    ('sub_3', 'job_legacy_3', 'fact_verifier', 'goal 3', 'deepSubagent', 'failed', 2, 5, NULL, NULL, NULL, '${T3_PG}', 'sub err');

  INSERT INTO research_job_artifacts (id, job_id, key, kind, content_text, s3_key, created_by, created_at) VALUES
    ('art_1', 'job_legacy_1', 'final_report', 'draft', 'Report text', NULL, 'writer', '${T1_PG}'),
    ('${ART_UUID}', '${JOB_UUID}', 'notes', 'note', NULL, 's3://bucket/notes', 'orchestrator', '${T2_PG}'),
    ('art_3', 'job_legacy_3', 'ui_blocks', 'table', '[]', NULL, 'writer', '${T3_PG}');
`;

for (const [backend, open, skip] of [
  ['SQLite', openSqlite, false],
  ['PostgreSQL', openPostgres, !process.env.TEST_POSTGRES_URL],
] as const) {
  test(`${backend}: research_jobs, research_job_subagents, research_job_artifacts follow core database rules, keep all 3 rows + nulls, and pass af-verify --strict-db`, { skip }, async () => {
    const db = await open();
    try {
      await db.exec(backend === 'SQLite' ? PRESENT_SQLITE : PRESENT_PG);

      const inspectScript = `
        import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
        import { dbRepo } from ${repoImport('src/lib/db/repository.ts')};

        await runMigrations();

        const j1 = await dbRepo.getResearchJob('job_legacy_1');
        const j2 = await dbRepo.getResearchJob('${JOB_UUID}');
        const j3 = await dbRepo.getResearchJob('job_legacy_3');
        const s1 = await dbRepo.listResearchJobSubagents('job_legacy_1');
        const s2 = await dbRepo.listResearchJobSubagents('${JOB_UUID}');
        const s3 = await dbRepo.listResearchJobSubagents('job_legacy_3');
        const a1 = await dbRepo.listResearchJobArtifacts('job_legacy_1');
        const a2 = await dbRepo.listResearchJobArtifacts('${JOB_UUID}');
        const a3 = await dbRepo.listResearchJobArtifacts('job_legacy_3');

        console.log(JSON.stringify({ j1, j2, j3, s1, s2, s3, a1, a2, a3 }));
      `;

      const first = await runInChild(db.env, inspectScript);
      assert.equal(first.j1?.id, 'job_legacy_1');
      assert.equal(first.j1?.userId, null);
      assert.equal(first.j1?.createdBy, U1);
      assert.deepEqual(first.j1?.configJson, { sources: ['web'] });
      assert.deepEqual(first.j1?.planJson, { title: 'P1' });
      assert.deepEqual(first.j1?.sourceRegistryJson, [{ url: 'https://a.example' }]);
      assert.equal(first.j1?.agenticDigest, 'digest-1');
      assert.equal(first.j1?.error, null);
      assert.equal(first.j2?.id, JOB_UUID);
      assert.equal(first.j2?.userId, null);
      assert.equal(first.j2?.planJson, null);
      assert.equal(first.j2?.completedAt, null);
      assert.equal(first.j3?.id, 'job_legacy_3');
      assert.equal(first.j3?.userId, null);
      assert.equal(first.j3?.createdBy, 'key:k1');
      assert.equal(first.j3?.error, 'boom');

      assert.equal(first.s1.length, 1);
      assert.equal(first.s1[0]!.id, 'sub_1');
      assert.equal(first.s1[0]!.jobId, 'job_legacy_1');
      assert.equal(first.s1[0]!.summary, 'sum 1');
      assert.equal(first.s2.length, 1);
      assert.equal(first.s2[0]!.id, SUB_UUID);
      assert.equal(first.s2[0]!.finishedAt, null);
      assert.equal(first.s3.length, 1);
      assert.equal(first.s3[0]!.id, 'sub_3');
      assert.equal(first.s3[0]!.startedAt, null);
      assert.equal(first.s3[0]!.error, 'sub err');

      assert.equal(first.a1.length, 1);
      assert.equal(first.a1[0]!.id, 'art_1');
      assert.equal(first.a1[0]!.jobId, 'job_legacy_1');
      assert.equal(first.a1[0]!.contentText, 'Report text');
      assert.equal(first.a1[0]!.s3Key, null);
      assert.equal(first.a2.length, 1);
      assert.equal(first.a2[0]!.id, ART_UUID);
      assert.equal(first.a2[0]!.contentText, null);
      assert.equal(first.a2[0]!.s3Key, 's3://bucket/notes');
      assert.equal(first.a3.length, 1);
      assert.equal(first.a3[0]!.id, 'art_3');

      if (backend === 'PostgreSQL') {
        const rows = await db.query(`
          SELECT table_name, column_name, udt_name
          FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name IN ('research_jobs', 'research_job_subagents', 'research_job_artifacts')
        `);
        const typeOf = (t: string, c: string) =>
          rows.find((r) => r.table_name === t && r.column_name === c)?.udt_name;

        assert.equal(typeOf('research_jobs', 'id'), 'uuid');
        assert.equal(typeOf('research_jobs', 'config'), 'jsonb');
        assert.equal(typeOf('research_jobs', 'plan'), 'jsonb');
        assert.equal(typeOf('research_jobs', 'source_registry'), 'jsonb');
        assert.equal(typeOf('research_jobs', 'created_at'), 'timestamptz');
        assert.equal(typeOf('research_jobs', 'updated_at'), 'timestamptz');
        assert.equal(typeOf('research_jobs', 'completed_at'), 'timestamptz');

        assert.equal(typeOf('research_job_subagents', 'id'), 'uuid');
        assert.equal(typeOf('research_job_subagents', 'job_id'), 'uuid');
        assert.equal(typeOf('research_job_subagents', 'started_at'), 'timestamptz');
        assert.equal(typeOf('research_job_subagents', 'finished_at'), 'timestamptz');
        assert.equal(typeOf('research_job_subagents', 'created_at'), 'timestamptz');
        assert.equal(typeOf('research_job_subagents', 'tenant_id'), 'text');

        assert.equal(typeOf('research_job_artifacts', 'id'), 'uuid');
        assert.equal(typeOf('research_job_artifacts', 'job_id'), 'uuid');
        assert.equal(typeOf('research_job_artifacts', 'created_at'), 'timestamptz');
        assert.equal(typeOf('research_job_artifacts', 'tenant_id'), 'text');

        // Microseconds preserved on PostgreSQL
        const tsRows = await db.query(
          `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts FROM research_jobs WHERE external_id = 'job_legacy_1'`,
        );
        assert.equal(tsRows[0]?.ts, T1_PG);
      }

      // Run af-verify --only db --strict-db and assert 0 findings for subagents/artifacts
      // and only the intentional rule 3 FK findings for research_jobs (chat_id, message_id, user_id).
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

      // Second start changes nothing
      const second = await runInChild(db.env, inspectScript);
      assert.deepEqual(second, first);
    } finally {
      await db.close();
    }
  });
}

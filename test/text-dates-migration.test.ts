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

type ChildResult = { chatCount: number; chat1CreatedAt: string; msg1CreatedAt: string; file1CreatedAt: string;
  colCount: number; doc1Dates: unknown; doc2Dates: unknown; job1Dates: unknown; job2Dates: unknown;
  sub1Dates: unknown; sub2Dates: unknown; art1CreatedAt: string; mcpCount: number; mcp1CreatedAt: string };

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-text-dates-sqlite-'));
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-text-dates-pg-'));
  const name = `txt_dt_${path.basename(dir).slice(-6).toLowerCase()}`;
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
  CREATE TABLE drizzle_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    run_on DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO drizzle_migrations (name) VALUES ('0000'), ('0001'), ('0002');

  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    userId TEXT,
    title TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    sources TEXT DEFAULT '[]',
    files TEXT DEFAULT '[]',
    mcpServerIds TEXT DEFAULT '[]',
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE INDEX idx_chats_created_at ON chats(createdAt);

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    messageId TEXT NOT NULL,
    chatId TEXT NOT NULL,
    backendId TEXT NOT NULL,
    query TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    responseBlocks TEXT DEFAULT '[]',
    agenticDigest TEXT,
    status TEXT DEFAULT 'answering'
  );

  CREATE TABLE upload_files (
    id TEXT PRIMARY KEY,
    userId TEXT,
    name TEXT NOT NULL,
    mimeType TEXT NOT NULL DEFAULT 'application/octet-stream',
    sizeBytes INTEGER NOT NULL DEFAULT 0,
    s3Key TEXT,
    localPath TEXT,
    embeddingModel TEXT,
    createdAt TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  CREATE TABLE upload_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fileId TEXT NOT NULL,
    chunkIndex INTEGER NOT NULL,
    content TEXT NOT NULL,
    embedding TEXT NOT NULL,
    createdAt TEXT NOT NULL
  );

  CREATE TABLE research_collections (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    ownerUserId TEXT,
    visibility TEXT NOT NULL DEFAULT 'private',
    allowedGroups TEXT NOT NULL DEFAULT '[]',
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE UNIQUE INDEX idx_research_collections_tenant_slug ON research_collections(tenant_id, slug);

  CREATE TABLE research_documents (
    id TEXT PRIMARY KEY,
    collectionId TEXT NOT NULL,
    ownerUserId TEXT,
    kind TEXT NOT NULL DEFAULT 'note',
    title TEXT NOT NULL,
    sourceUrl TEXT,
    canonicalUrl TEXT,
    contentHash TEXT NOT NULL,
    markdown TEXT NOT NULL,
    summary TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    citations TEXT NOT NULL DEFAULT '[]',
    s3RawKey TEXT,
    s3MarkdownKey TEXT,
    mimeType TEXT,
    embeddingModel TEXT,
    chunkCount INTEGER NOT NULL DEFAULT 0,
    refreshIntervalHours INTEGER,
    lastCrawledAt TEXT,
    nextCrawlAt TEXT,
    crawlStatus TEXT NOT NULL DEFAULT 'idle',
    crawlError TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  CREATE TABLE research_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    documentId TEXT NOT NULL,
    collectionId TEXT NOT NULL,
    chunkIndex INTEGER NOT NULL,
    headingPath TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    embedding TEXT NOT NULL,
    createdAt TEXT NOT NULL
  );

  CREATE TABLE mcp_client_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    authHeaderName TEXT NOT NULL DEFAULT 'Authorization',
    authHeaderEnc TEXT,
    allowedTools TEXT NOT NULL DEFAULT '[]',
    allowedGroups TEXT NOT NULL DEFAULT '[]',
    timeoutMs INTEGER NOT NULL DEFAULT 10000,
    scope TEXT NOT NULL DEFAULT 'global_optional',
    ownerUserId TEXT,
    defaultEnabled INTEGER NOT NULL DEFAULT 0,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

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
`;

const PRESENT_SCHEMA_PG = `
  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    sources JSONB NOT NULL DEFAULT '[]'::jsonb,
    files JSONB NOT NULL DEFAULT '[]'::jsonb,
    mcp_server_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE INDEX idx_chats_created_at ON chats(created_at DESC);

  CREATE TABLE messages (
    id SERIAL PRIMARY KEY,
    message_id TEXT NOT NULL,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    backend_id TEXT NOT NULL,
    query TEXT NOT NULL,
    created_at TEXT NOT NULL,
    response_blocks JSONB NOT NULL DEFAULT '[]'::jsonb,
    agentic_digest TEXT,
    status TEXT NOT NULL DEFAULT 'answering'
  );

  CREATE TABLE upload_files (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    s3_key TEXT,
    local_path TEXT,
    embedding_model TEXT,
    created_at TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

  CREATE TABLE upload_chunks (
    id SERIAL PRIMARY KEY,
    file_id TEXT NOT NULL REFERENCES upload_files(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    content TEXT NOT NULL,
    embedding_json JSONB NOT NULL,
    tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
    created_at TEXT NOT NULL
  );

  CREATE TABLE research_collections (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    owner_user_id TEXT,
    visibility TEXT NOT NULL DEFAULT 'private',
    allowed_groups JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE UNIQUE INDEX idx_research_collections_tenant_slug ON research_collections(tenant_id, slug);

  CREATE TABLE research_documents (
    id TEXT PRIMARY KEY,
    collection_id TEXT NOT NULL REFERENCES research_collections(id) ON DELETE CASCADE,
    owner_user_id TEXT,
    kind TEXT NOT NULL DEFAULT 'note',
    title TEXT NOT NULL,
    source_url TEXT,
    canonical_url TEXT,
    content_hash TEXT NOT NULL,
    markdown TEXT NOT NULL,
    summary TEXT,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    citations JSONB NOT NULL DEFAULT '[]'::jsonb,
    s3_raw_key TEXT,
    s3_markdown_key TEXT,
    mime_type TEXT,
    embedding_model TEXT,
    chunk_count INTEGER NOT NULL DEFAULT 0,
    refresh_interval_hours INTEGER,
    last_crawled_at TEXT,
    next_crawl_at TEXT,
    crawl_status TEXT NOT NULL DEFAULT 'idle',
    crawl_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE INDEX idx_research_documents_next_crawl ON research_documents(next_crawl_at);

  CREATE TABLE research_chunks (
    id SERIAL PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES research_documents(id) ON DELETE CASCADE,
    collection_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    heading_path TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    embedding_json JSONB NOT NULL,
    tsv TSVECTOR GENERATED ALWAYS AS (
      to_tsvector('english', coalesce(heading_path, '') || ' ' || content)
    ) STORED,
    created_at TEXT NOT NULL
  );

  CREATE TABLE mcp_client_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    auth_header_name TEXT NOT NULL DEFAULT 'Authorization',
    auth_header_enc TEXT,
    allowed_tools JSONB NOT NULL DEFAULT '[]'::jsonb,
    allowed_groups JSONB NOT NULL DEFAULT '[]'::jsonb,
    timeout_ms INTEGER NOT NULL DEFAULT 10000,
    scope TEXT NOT NULL DEFAULT 'global_optional',
    owner_user_id TEXT,
    default_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );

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
`;

const T1 = '2026-12-27T10:20:30.123Z';
const T2 = '2026-12-26T01:02:03.000Z';
const T3 = '2026-12-25T15:30:45.500Z';
const T4 = '2026-12-28T00:00:00.000Z';

const SEED_SQL = `
  INSERT INTO chats (id, userId, title, createdAt) VALUES
    ('chat-1', 'u1', 'First chat', '${T1}'),
    ('chat-2', NULL, 'Second chat', '${T2}'),
    ('chat-3', 'u2', 'Third chat', '${T3}');

  INSERT INTO messages (messageId, chatId, backendId, query, createdAt) VALUES
    ('msg-1', 'chat-1', 'b1', 'q1', '${T1}'),
    ('msg-2', 'chat-2', 'b1', 'q2', '${T2}'),
    ('msg-3', 'chat-3', 'b2', 'q3', '${T3}');

  INSERT INTO upload_files (id, userId, name, createdAt) VALUES
    ('file-1', 'u1', 'a.txt', '${T1}'),
    ('file-2', NULL, 'b.txt', '${T2}'),
    ('file-3', 'u2', 'c.txt', '${T3}');

  INSERT INTO upload_chunks (fileId, chunkIndex, content, embedding, createdAt) VALUES
    ('file-1', 0, 'chunk 1', '[0.1]', '${T1}'),
    ('file-2', 0, 'chunk 2', '[0.2]', '${T2}'),
    ('file-3', 0, 'chunk 3', '[0.3]', '${T3}');

  INSERT INTO research_collections (id, slug, name, createdAt, updatedAt) VALUES
    ('col-1', 's1', 'Col 1', '${T1}', '${T4}'),
    ('col-2', 's2', 'Col 2', '${T2}', '${T2}'),
    ('col-3', 's3', 'Col 3', '${T3}', '${T3}');

  INSERT INTO research_documents (id, collectionId, title, contentHash, markdown, lastCrawledAt, nextCrawlAt, createdAt, updatedAt) VALUES
    ('doc-1', 'col-1', 'Doc 1', 'h1', 'm1', '${T1}', '${T4}', '${T1}', '${T4}'),
    ('doc-2', 'col-2', 'Doc 2', 'h2', 'm2', NULL, NULL, '${T2}', '${T2}'),
    ('doc-3', 'col-3', 'Doc 3', 'h3', 'm3', '${T3}', NULL, '${T3}', '${T4}');

  INSERT INTO research_chunks (documentId, collectionId, chunkIndex, content, embedding, createdAt) VALUES
    ('doc-1', 'col-1', 0, 'rc 1', '[0.1]', '${T1}'),
    ('doc-2', 'col-2', 0, 'rc 2', '[0.2]', '${T2}'),
    ('doc-3', 'col-3', 0, 'rc 3', '[0.3]', '${T3}');

  INSERT INTO mcp_client_servers (id, name, url, createdAt, updatedAt) VALUES
    ('mcp-1', 'M1', 'http://localhost:9001', '${T1}', '${T4}'),
    ('mcp-2', 'M2', 'http://localhost:9002', '${T2}', '${T2}'),
    ('mcp-3', 'M3', 'http://localhost:9003', '${T3}', '${T3}');

  INSERT INTO research_jobs (id, chatId, messageId, query, createdAt, updatedAt, completedAt) VALUES
    ('job-1', 'chat-1', 'msg-1', 'jq1', '${T1}', '${T4}', '${T4}'),
    ('job-2', 'chat-2', 'msg-2', 'jq2', '${T2}', '${T2}', NULL),
    ('job-3', 'chat-3', 'msg-3', 'jq3', '${T3}', '${T4}', '${T3}');

  INSERT INTO research_job_subagents (id, jobId, specialist, goal, startedAt, finishedAt) VALUES
    ('sub-1', 'job-1', 'web', 'g1', '${T1}', '${T4}'),
    ('sub-2', 'job-2', 'web', 'g2', NULL, NULL),
    ('sub-3', 'job-3', 'rag', 'g3', '${T3}', NULL);

  INSERT INTO research_job_artifacts (id, jobId, key, createdAt) VALUES
    ('art-1', 'job-1', 'k1', '${T1}'),
    ('art-2', 'job-2', 'k2', '${T2}'),
    ('art-3', 'job-3', 'k3', '${T3}');
`;

const SEED_SQL_PG = `
  INSERT INTO chats (id, user_id, title, created_at) VALUES
    ('chat-1', 'u1', 'First chat', '${T1}'),
    ('chat-2', NULL, 'Second chat', '${T2}'),
    ('chat-3', 'u2', 'Third chat', '${T3}');

  INSERT INTO messages (message_id, chat_id, backend_id, query, created_at) VALUES
    ('msg-1', 'chat-1', 'b1', 'q1', '${T1}'),
    ('msg-2', 'chat-2', 'b1', 'q2', '${T2}'),
    ('msg-3', 'chat-3', 'b2', 'q3', '${T3}');

  INSERT INTO upload_files (id, user_id, name, created_at) VALUES
    ('file-1', 'u1', 'a.txt', '${T1}'),
    ('file-2', NULL, 'b.txt', '${T2}'),
    ('file-3', 'u2', 'c.txt', '${T3}');

  INSERT INTO upload_chunks (file_id, chunk_index, content, embedding_json, created_at) VALUES
    ('file-1', 0, 'chunk 1', '[0.1]', '${T1}'),
    ('file-2', 0, 'chunk 2', '[0.2]', '${T2}'),
    ('file-3', 0, 'chunk 3', '[0.3]', '${T3}');

  INSERT INTO research_collections (id, slug, name, created_at, updated_at) VALUES
    ('col-1', 's1', 'Col 1', '${T1}', '${T4}'),
    ('col-2', 's2', 'Col 2', '${T2}', '${T2}'),
    ('col-3', 's3', 'Col 3', '${T3}', '${T3}');

  INSERT INTO research_documents (id, collection_id, title, content_hash, markdown, last_crawled_at, next_crawl_at, created_at, updated_at) VALUES
    ('doc-1', 'col-1', 'Doc 1', 'h1', 'm1', '${T1}', '${T4}', '${T1}', '${T4}'),
    ('doc-2', 'col-2', 'Doc 2', 'h2', 'm2', NULL, NULL, '${T2}', '${T2}'),
    ('doc-3', 'col-3', 'Doc 3', 'h3', 'm3', '${T3}', NULL, '${T3}', '${T4}');

  INSERT INTO research_chunks (document_id, collection_id, chunk_index, content, embedding_json, created_at) VALUES
    ('doc-1', 'col-1', 0, 'rc 1', '[0.1]', '${T1}'),
    ('doc-2', 'col-2', 0, 'rc 2', '[0.2]', '${T2}'),
    ('doc-3', 'col-3', 0, 'rc 3', '[0.3]', '${T3}');

  INSERT INTO mcp_client_servers (id, name, url, created_at, updated_at) VALUES
    ('mcp-1', 'M1', 'http://localhost:9001', '${T1}', '${T4}'),
    ('mcp-2', 'M2', 'http://localhost:9002', '${T2}', '${T2}'),
    ('mcp-3', 'M3', 'http://localhost:9003', '${T3}', '${T3}');

  INSERT INTO research_jobs (id, chat_id, message_id, query, created_at, updated_at, completed_at) VALUES
    ('job-1', 'chat-1', 'msg-1', 'jq1', '${T1}', '${T4}', '${T4}'),
    ('job-2', 'chat-2', 'msg-2', 'jq2', '${T2}', '${T2}', NULL),
    ('job-3', 'chat-3', 'msg-3', 'jq3', '${T3}', '${T4}', '${T3}');

  INSERT INTO research_job_subagents (id, job_id, specialist, goal, started_at, finished_at) VALUES
    ('sub-1', 'job-1', 'web', 'g1', '${T1}', '${T4}'),
    ('sub-2', 'job-2', 'web', 'g2', NULL, NULL),
    ('sub-3', 'job-3', 'rag', 'g3', '${T3}', NULL);

  INSERT INTO research_job_artifacts (id, job_id, key, created_at) VALUES
    ('art-1', 'job-1', 'k1', '${T1}'),
    ('art-2', 'job-2', 'k2', '${T2}'),
    ('art-3', 'job-3', 'k3', '${T3}');
`;

const TABLE_COLS_SQLITE: Record<string, string[]> = {
  chats: ['created_at'],
  messages: ['created_at'],
  upload_files: ['created_at'],
  upload_chunks: ['createdAt'],
  research_collections: ['created_at', 'updated_at'],
  research_documents: ['last_crawled_at', 'next_crawl_at', 'created_at', 'updated_at'],
  research_chunks: ['createdAt'],
  mcp_client_servers: ['created_at', 'updated_at'],
  research_jobs: ['created_at', 'updated_at', 'completed_at'],
  research_job_subagents: ['started_at', 'finished_at'],
  research_job_artifacts: ['created_at'],
};

const TABLE_COLS_PG: Record<string, string[]> = {
  chats: ['created_at'],
  messages: ['created_at'],
  upload_files: ['created_at'],
  upload_chunks: ['created_at'],
  research_collections: ['created_at', 'updated_at'],
  research_documents: ['last_crawled_at', 'next_crawl_at', 'created_at', 'updated_at'],
  research_chunks: ['created_at'],
  mcp_client_servers: ['created_at', 'updated_at'],
  research_jobs: ['created_at', 'updated_at', 'completed_at'],
  research_job_subagents: ['started_at', 'finished_at'],
  research_job_artifacts: ['created_at'],
};

for (const [backend, open, skip] of [
  ['SQLite', openSqlite, false],
  ['PostgreSQL', openPostgres, !process.env.TEST_POSTGRES_URL],
] as const) {
  test(`${backend}: converts all *_at text dates to real dates (3 rows + nulls), keeps ISO text in repository reads, and second start changes nothing`, { skip }, async () => {
    const db = await open();
    try {
      await db.exec(backend === 'SQLite' ? PRESENT_SCHEMA_SQLITE : PRESENT_SCHEMA_PG);
      await db.exec(backend === 'SQLite' ? SEED_SQL : SEED_SQL_PG);

      const inspectScript = `
        import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
        import { dbRepo, ALL_CHATS } from ${repoImport('src/lib/db/repository.ts')};
        import { ragRepo } from ${repoImport('src/lib/rag/repository.ts')};
        import { listMcpClientServers } from ${repoImport('src/lib/mcp/client.ts')};

        await runMigrations();

        const chats = await dbRepo.listChats(ALL_CHATS, 'default');
        const chat1 = await dbRepo.findChatById('chat-1', 'u1', 'default');
        const msg1 = await dbRepo.findMessageById('chat-1', 'msg-1');
        const file1 = await dbRepo.getUploadFile('file-1');
        const cols = await ragRepo.listCollections('default');
        const doc1 = await ragRepo.getDocumentById('doc-1');
        const doc2 = await ragRepo.getDocumentById('doc-2');
        const job1 = await dbRepo.getResearchJob('job-1');
        const job2 = await dbRepo.getResearchJob('job-2');
        const sub1 = await dbRepo.listResearchJobSubagents('job-1');
        const sub2 = await dbRepo.listResearchJobSubagents('job-2');
        const art1 = await dbRepo.listResearchJobArtifacts('job-1');
        const mcps = await listMcpClientServers('default');

        console.log(JSON.stringify({
          chatCount: chats.length,
          chat1CreatedAt: chat1?.createdAt,
          msg1CreatedAt: msg1?.createdAt,
          file1CreatedAt: file1?.createdAt,
          colCount: cols.length,
          doc1Dates: doc1 ? { lastCrawledAt: doc1.lastCrawledAt, nextCrawlAt: doc1.nextCrawlAt, createdAt: doc1.createdAt, updatedAt: doc1.updatedAt } : null,
          doc2Dates: doc2 ? { lastCrawledAt: doc2.lastCrawledAt, nextCrawlAt: doc2.nextCrawlAt, createdAt: doc2.createdAt, updatedAt: doc2.updatedAt } : null,
          job1Dates: job1 ? { createdAt: job1.createdAt, updatedAt: job1.updatedAt, completedAt: job1.completedAt } : null,
          job2Dates: job2 ? { createdAt: job2.createdAt, updatedAt: job2.updatedAt, completedAt: job2.completedAt } : null,
          sub1Dates: sub1[0] ? { startedAt: sub1[0].startedAt, finishedAt: sub1[0].finishedAt } : null,
          sub2Dates: sub2[0] ? { startedAt: sub2[0].startedAt, finishedAt: sub2[0].finishedAt } : null,
          art1CreatedAt: art1[0]?.createdAt,
          mcpCount: mcps.length,
          mcp1CreatedAt: mcps.find((m) => m.name === 'M1')?.createdAt,
        }));
      `;

      const first = await runInChild(db.env, inspectScript);
      assert.equal(first.chatCount, 3);
      assert.equal(first.chat1CreatedAt, T1);
      assert.equal(first.msg1CreatedAt, T1);
      assert.equal(first.file1CreatedAt, T1);
      assert.equal(first.colCount, 3);
      assert.deepEqual(first.doc1Dates, { lastCrawledAt: T1, nextCrawlAt: T4, createdAt: T1, updatedAt: T4 });
      assert.deepEqual(first.doc2Dates, { lastCrawledAt: null, nextCrawlAt: null, createdAt: T2, updatedAt: T2 });
      assert.deepEqual(first.job1Dates, { createdAt: T1, updatedAt: T4, completedAt: T4 });
      assert.deepEqual(first.job2Dates, { createdAt: T2, updatedAt: T2, completedAt: null });
      assert.deepEqual(first.sub1Dates, { startedAt: T1, finishedAt: T4 });
      assert.deepEqual(first.sub2Dates, { startedAt: null, finishedAt: null });
      assert.equal(first.art1CreatedAt, T1);
      assert.equal(first.mcpCount, 3);
      assert.equal(first.mcp1CreatedAt, T1);

      if (backend === 'PostgreSQL') {
        for (const [table, cols] of Object.entries(TABLE_COLS_PG)) {
          const rows = await db.query(
            `SELECT column_name, data_type FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = '${table}'`,
          );
          const byName = new Map(rows.map((r) => [r.column_name, r.data_type]));
          for (const col of cols) {
            assert.equal(byName.get(col), 'timestamp with time zone', `${table}.${col} should be timestamptz`);
          }
          const countRows = await db.query(`SELECT count(*)::int AS n FROM ${table}`);
          assert.ok(countRows[0]);
          assert.equal(countRows[0].n, 3, `${table} should have 3 rows`);
        }
      } else {
        for (const [table, cols] of Object.entries(TABLE_COLS_SQLITE)) {
          const pragma = await db.query(`PRAGMA table_info(${table})`);
          const byName = new Map(pragma.map((r) => [r.name, r.type]));
          for (const col of cols) {
            assert.equal(String(byName.get(col)).toUpperCase(), 'INTEGER', `${table}.${col} should be INTEGER`);
          }
          const rows = await db.query(`SELECT * FROM ${table}`);
          assert.equal(rows.length, 3, `${table} should have 3 rows`);
          for (const row of rows) {
            for (const col of cols) {
              if (row[col] !== null) {
                assert.equal(typeof row[col], 'number', `${table}.${col} non-null value should be number (ms)`);
              }
            }
          }
        }
      }

      // Second start changes nothing
      const second = await runInChild(db.env, inspectScript);
      assert.deepEqual(second, first);
    } finally {
      await db.close();
    }
  });
}

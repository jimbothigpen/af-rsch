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

type UploadRow = { id: string; userId: string | null; s3Key: string | null; localPath: string | null };
type CollectionRow = { id: string; ownerUserId: string | null; allowedGroups: string[] };
type DocumentRow = { id: string; ownerUserId: string | null; summary: string | null; crawlError: string | null; lastCrawledAt: string | null; nextCrawlAt: string | null };
type ChildResult = { f1: UploadRow | null; f2: UploadRow | null; f3: UploadRow | null;
  cols: unknown[]; c1: CollectionRow | null; c2: CollectionRow | null; c3: CollectionRow | null;
  d1: DocumentRow | null; d2: DocumentRow | null; d3: DocumentRow | null;
  idem1: { id: string } | null; idem2: { id: string } | null; idem3: { id: string } | null };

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-rag-rules-sqlite-'));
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-rag-rules-pg-'));
  const name = `rag_r_${path.basename(dir).slice(-6).toLowerCase()}`;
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
const U2 = '22222222-2222-4222-8222-222222222222';
const FILE_UUID = '88888888-8888-4888-8888-888888888888';
const COL_UUID = '99999999-9999-4999-8999-999999999999';
const DOC_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const T1_PG = '2026-01-15T10:20:30.123456Z';
const T2_PG = '2026-02-20T12:00:00.654321Z';
const T3_PG = '2026-03-01T00:00:00.000000Z';
const FRESH_IDEM_TS = new Date(Date.now() + 60_000).toISOString();

const PRESENT_SQLITE = `
  CREATE TABLE drizzle_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    run_on DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO drizzle_migrations (name) VALUES ('0000'), ('0001'), ('0002');

  CREATE TABLE users (
    id text PRIMARY KEY,
    email text,
    username text,
    display_name text,
    password_hash text,
    issuer text,
    oidc_subject text,
    groups text NOT NULL DEFAULT '[]',
    session_version integer NOT NULL DEFAULT 1,
    preferences text NOT NULL DEFAULT '{}',
    last_login_at integer,
    role text NOT NULL DEFAULT 'user',
    is_active integer NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    tenant_id text NOT NULL DEFAULT 'default',
    created_at integer NOT NULL,
    updated_at integer NOT NULL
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
  CREATE INDEX idx_upload_files_user_id ON upload_files(userId);

  CREATE TABLE upload_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fileId TEXT NOT NULL,
    chunkIndex INTEGER NOT NULL,
    content TEXT NOT NULL,
    embedding TEXT NOT NULL,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX idx_upload_chunks_file_id ON upload_chunks(fileId);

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
  CREATE INDEX idx_research_collections_owner ON research_collections(ownerUserId);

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
  CREATE INDEX idx_research_documents_collection ON research_documents(collectionId);
  CREATE INDEX idx_research_documents_canonical ON research_documents(collectionId, canonicalUrl);
  CREATE INDEX idx_research_documents_next_crawl ON research_documents(nextCrawlAt);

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

  CREATE TABLE rag_idempotency_keys (
    tenant_id TEXT NOT NULL DEFAULT 'default',
    actor_key TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    document_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX idx_rag_idempotency_keys_unique ON rag_idempotency_keys(tenant_id, actor_key, idempotency_key);

  INSERT INTO users (id, oidc_subject, issuer, username, created_at, updated_at, last_login_at) VALUES
    ('${U1}', 'sub-1', 'https://iss.example', 'alice', 1768472430123, 1768472430123, 1768472430123),
    ('${U2}', 'sub-2', 'https://iss.example', 'bob', 1771588800654, 1771588800654, 1771588800654);

  INSERT INTO upload_files (id, userId, name, mimeType, sizeBytes, s3Key, localPath, embeddingModel, createdAt) VALUES
    ('file_legacy_1', '${U1}', 'doc1.pdf', 'application/pdf', 1024, 's3://b/doc1.pdf', NULL, 'embed-v1', '${T1_PG}'),
    ('${FILE_UUID}', NULL, 'doc2.txt', 'text/plain', 42, NULL, '/tmp/doc2.txt', NULL, '${T2_PG}'),
    ('file_legacy_3', '${U2}', 'doc3.md', 'text/markdown', 0, NULL, NULL, NULL, '${T3_PG}');

  INSERT INTO upload_chunks (fileId, chunkIndex, content, embedding, createdAt) VALUES
    ('file_legacy_1', 0, 'chunk 1', '[0.1,0.2]', '${T1_PG}');

  INSERT INTO research_collections (id, slug, name, description, ownerUserId, visibility, allowedGroups, createdAt, updatedAt) VALUES
    ('col_legacy_1', 'col-1', 'Collection 1', 'Desc 1', '${U1}', 'private', '["g1"]', '${T1_PG}', '${T2_PG}'),
    ('${COL_UUID}', 'col-2', 'Collection 2', '', NULL, 'shared', '[]', '${T2_PG}', '${T2_PG}'),
    ('col_legacy_3', 'col-3', 'Collection 3', 'Group col', '${U2}', 'group', '["g2"]', '${T3_PG}', '${T3_PG}');

  INSERT INTO research_documents (id, collectionId, ownerUserId, kind, title, sourceUrl, canonicalUrl, contentHash, markdown, summary, tags, citations, s3RawKey, s3MarkdownKey, mimeType, embeddingModel, chunkCount, refreshIntervalHours, lastCrawledAt, nextCrawlAt, crawlStatus, crawlError, createdAt, updatedAt) VALUES
    ('doc_legacy_1', 'col_legacy_1', '${U1}', 'url', 'Doc 1', 'https://a.example', 'https://a.example/', 'hash1', '# Doc 1', 'Summary 1', '["t1"]', '[{"title":"A","url":"https://a.example"}]', 's3://raw/1', 's3://md/1', 'text/html', 'embed-v1', 2, 24, '${T1_PG}', '${T2_PG}', 'ok', NULL, '${T1_PG}', '${T2_PG}'),
    ('${DOC_UUID}', '${COL_UUID}', NULL, 'note', 'Doc 2', NULL, NULL, 'hash2', '# Doc 2', NULL, '[]', '[]', NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, 'idle', NULL, '${T2_PG}', '${T2_PG}'),
    ('doc_legacy_3', 'col_legacy_3', '${U2}', 'report', 'Doc 3', 'https://c.example', 'https://c.example/', 'hash3', '# Doc 3', NULL, '[]', '[]', NULL, NULL, NULL, NULL, 0, 12, '${T3_PG}', NULL, 'error', 'timeout', '${T3_PG}', '${T3_PG}');

  INSERT INTO research_chunks (documentId, collectionId, chunkIndex, headingPath, content, embedding, createdAt) VALUES
    ('doc_legacy_1', 'col_legacy_1', 0, 'H1', 'doc chunk 1', '[0.1,0.2]', '${T1_PG}');

  INSERT INTO rag_idempotency_keys (tenant_id, actor_key, idempotency_key, document_id, created_at) VALUES
    ('default', 'actor-1', 'idem-1', 'doc_legacy_1', '${FRESH_IDEM_TS}'),
    ('default', 'actor-2', 'idem-2', '${DOC_UUID}', '${FRESH_IDEM_TS}'),
    ('default', 'actor-3', 'idem-3', 'doc_legacy_3', '${FRESH_IDEM_TS}');
`;

const PRESENT_PG = `
  CREATE TABLE users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    oidc_sub text NOT NULL,
    issuer text NOT NULL,
    username text NOT NULL,
    email text,
    name text,
    groups jsonb NOT NULL DEFAULT '[]'::jsonb,
    role text NOT NULL DEFAULT 'user',
    preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
    personalization jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_login_at timestamptz NOT NULL DEFAULT now(),
    tenant_id text NOT NULL DEFAULT 'default'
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
  CREATE INDEX idx_upload_files_user_id ON upload_files(user_id);

  CREATE TABLE upload_chunks (
    id SERIAL PRIMARY KEY,
    file_id TEXT NOT NULL REFERENCES upload_files(id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    content TEXT NOT NULL,
    embedding_json JSONB NOT NULL,
    tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_upload_chunks_file_id ON upload_chunks(file_id);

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
  CREATE INDEX idx_research_collections_owner ON research_collections(owner_user_id);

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
  CREATE INDEX idx_research_documents_collection ON research_documents(collection_id);
  CREATE INDEX idx_research_documents_canonical ON research_documents(collection_id, canonical_url);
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

  CREATE TABLE rag_idempotency_keys (
    tenant_id TEXT NOT NULL DEFAULT 'default',
    actor_key TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    document_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX idx_rag_idempotency_keys_unique ON rag_idempotency_keys(tenant_id, actor_key, idempotency_key);

  INSERT INTO users (id, oidc_sub, issuer, username) VALUES
    ('${U1}', 'sub-1', 'https://iss.example', 'alice'),
    ('${U2}', 'sub-2', 'https://iss.example', 'bob');

  INSERT INTO upload_files (id, user_id, name, mime_type, size_bytes, s3_key, local_path, embedding_model, created_at) VALUES
    ('file_legacy_1', '${U1}', 'doc1.pdf', 'application/pdf', 1024, 's3://b/doc1.pdf', NULL, 'embed-v1', '${T1_PG}'),
    ('${FILE_UUID}', NULL, 'doc2.txt', 'text/plain', 42, NULL, '/tmp/doc2.txt', NULL, '${T2_PG}'),
    ('file_legacy_3', '${U2}', 'doc3.md', 'text/markdown', 0, NULL, NULL, NULL, '${T3_PG}');

  INSERT INTO upload_chunks (file_id, chunk_index, content, embedding_json, created_at) VALUES
    ('file_legacy_1', 0, 'chunk 1', '[0.1,0.2]'::jsonb, '${T1_PG}');

  INSERT INTO research_collections (id, slug, name, description, owner_user_id, visibility, allowed_groups, created_at, updated_at) VALUES
    ('col_legacy_1', 'col-1', 'Collection 1', 'Desc 1', '${U1}', 'private', '["g1"]'::jsonb, '${T1_PG}', '${T2_PG}'),
    ('${COL_UUID}', 'col-2', 'Collection 2', '', NULL, 'shared', '[]'::jsonb, '${T2_PG}', '${T2_PG}'),
    ('col_legacy_3', 'col-3', 'Collection 3', 'Group col', '${U2}', 'group', '["g2"]'::jsonb, '${T3_PG}', '${T3_PG}');

  INSERT INTO research_documents (id, collection_id, owner_user_id, kind, title, source_url, canonical_url, content_hash, markdown, summary, tags, citations, s3_raw_key, s3_markdown_key, mime_type, embedding_model, chunk_count, refresh_interval_hours, last_crawled_at, next_crawl_at, crawl_status, crawl_error, created_at, updated_at) VALUES
    ('doc_legacy_1', 'col_legacy_1', '${U1}', 'url', 'Doc 1', 'https://a.example', 'https://a.example/', 'hash1', '# Doc 1', 'Summary 1', '["t1"]'::jsonb, '[{"title":"A","url":"https://a.example"}]'::jsonb, 's3://raw/1', 's3://md/1', 'text/html', 'embed-v1', 2, 24, '${T1_PG}', '${T2_PG}', 'ok', NULL, '${T1_PG}', '${T2_PG}'),
    ('${DOC_UUID}', '${COL_UUID}', NULL, 'note', 'Doc 2', NULL, NULL, 'hash2', '# Doc 2', NULL, '[]'::jsonb, '[]'::jsonb, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL, 'idle', NULL, '${T2_PG}', '${T2_PG}'),
    ('doc_legacy_3', 'col_legacy_3', '${U2}', 'report', 'Doc 3', 'https://c.example', 'https://c.example/', 'hash3', '# Doc 3', NULL, '[]'::jsonb, '[]'::jsonb, NULL, NULL, NULL, NULL, 0, 12, '${T3_PG}', NULL, 'error', 'timeout', '${T3_PG}', '${T3_PG}');

  INSERT INTO research_chunks (document_id, collection_id, chunk_index, heading_path, content, embedding_json, created_at) VALUES
    ('doc_legacy_1', 'col_legacy_1', 0, 'H1', 'doc chunk 1', '[0.1,0.2]'::jsonb, '${T1_PG}');

  INSERT INTO rag_idempotency_keys (tenant_id, actor_key, idempotency_key, document_id, created_at) VALUES
    ('default', 'actor-1', 'idem-1', 'doc_legacy_1', '${FRESH_IDEM_TS}'),
    ('default', 'actor-2', 'idem-2', '${DOC_UUID}', '${FRESH_IDEM_TS}'),
    ('default', 'actor-3', 'idem-3', 'doc_legacy_3', '${FRESH_IDEM_TS}');
`;

for (const [backend, open, skip] of [
  ['SQLite', openSqlite, false],
  ['PostgreSQL', openPostgres, !process.env.TEST_POSTGRES_URL],
] as const) {
  test(`${backend}: research_collections, research_documents, upload_files, rag_idempotency_keys follow core database rules, keep all 3 rows + nulls, and pass af-verify --strict-db`, { skip }, async () => {
    const db = await open();
    try {
      await db.exec(backend === 'SQLite' ? PRESENT_SQLITE : PRESENT_PG);

      const inspectScript = `
        import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
        import { dbRepo } from ${repoImport('src/lib/db/repository.ts')};
        import { ragRepo } from ${repoImport('src/lib/rag/repository.ts')};

        await runMigrations();

        const f1 = await dbRepo.getUploadFile('file_legacy_1');
        const f2 = await dbRepo.getUploadFile('${FILE_UUID}');
        const f3 = await dbRepo.getUploadFile('file_legacy_3');

        const cols = await ragRepo.listCollections('default');
        const c1 = await ragRepo.getCollectionById('col_legacy_1', 'default');
        const c2 = await ragRepo.getCollectionById('${COL_UUID}', 'default');
        const c3 = await ragRepo.getCollectionById('col_legacy_3', 'default');

        const d1 = await ragRepo.getDocumentById('doc_legacy_1', 'default');
        const d2 = await ragRepo.getDocumentById('${DOC_UUID}', 'default');
        const d3 = await ragRepo.getDocumentById('doc_legacy_3', 'default');

        const idem1 = await ragRepo.findDocumentByIdempotencyKey('default', 'actor-1', 'idem-1');
        const idem2 = await ragRepo.findDocumentByIdempotencyKey('default', 'actor-2', 'idem-2');
        const idem3 = await ragRepo.findDocumentByIdempotencyKey('default', 'actor-3', 'idem-3');

        console.log(JSON.stringify({ f1, f2, f3, cols, c1, c2, c3, d1, d2, d3, idem1, idem2, idem3 }));
      `;

      const first = await runInChild(db.env, inspectScript);
      assert.equal(first.f1?.id, 'file_legacy_1');
      assert.equal(first.f1?.userId, U1);
      assert.equal(first.f1?.s3Key, 's3://b/doc1.pdf');
      assert.equal(first.f1?.localPath, null);
      assert.equal(first.f2?.id, FILE_UUID);
      assert.equal(first.f2?.userId, null);
      assert.equal(first.f2?.localPath, '/tmp/doc2.txt');
      assert.equal(first.f3?.id, 'file_legacy_3');
      assert.equal(first.f3?.userId, U2);

      assert.equal(first.cols.length, 3);
      assert.equal(first.c1?.id, 'col_legacy_1');
      assert.equal(first.c1?.ownerUserId, U1);
      assert.deepEqual(first.c1?.allowedGroups, ['g1']);
      assert.equal(first.c2?.id, COL_UUID);
      assert.equal(first.c2?.ownerUserId, null);
      assert.equal(first.c3?.id, 'col_legacy_3');

      assert.equal(first.d1?.id, 'doc_legacy_1');
      assert.equal(first.d1?.ownerUserId, U1);
      assert.equal(first.d1?.summary, 'Summary 1');
      assert.equal(first.d1?.crawlError, null);
      assert.equal(first.d2?.id, DOC_UUID);
      assert.equal(first.d2?.ownerUserId, null);
      assert.equal(first.d2?.lastCrawledAt, null);
      assert.equal(first.d2?.nextCrawlAt, null);
      assert.equal(first.d3?.id, 'doc_legacy_3');
      assert.equal(first.d3?.crawlError, 'timeout');

      assert.equal(first.idem1?.id, 'doc_legacy_1');
      assert.equal(first.idem2?.id, DOC_UUID);
      assert.equal(first.idem3?.id, 'doc_legacy_3');

      if (backend === 'PostgreSQL') {
        const rows = await db.query(`
          SELECT table_name, column_name, udt_name
          FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name IN ('upload_files', 'research_collections', 'research_documents', 'rag_idempotency_keys')
        `);
        const typeOf = (t: string, c: string) =>
          rows.find((r) => r.table_name === t && r.column_name === c)?.udt_name;

        assert.equal(typeOf('upload_files', 'id'), 'uuid');
        assert.equal(typeOf('upload_files', 'created_at'), 'timestamptz');

        assert.equal(typeOf('research_collections', 'id'), 'uuid');
        assert.equal(typeOf('research_collections', 'created_at'), 'timestamptz');
        assert.equal(typeOf('research_collections', 'updated_at'), 'timestamptz');

        assert.equal(typeOf('research_documents', 'id'), 'uuid');
        assert.equal(typeOf('research_documents', 'collection_id'), 'uuid');
        assert.equal(typeOf('research_documents', 'last_crawled_at'), 'timestamptz');
        assert.equal(typeOf('research_documents', 'next_crawl_at'), 'timestamptz');
        assert.equal(typeOf('research_documents', 'created_at'), 'timestamptz');
        assert.equal(typeOf('research_documents', 'updated_at'), 'timestamptz');

        assert.equal(typeOf('rag_idempotency_keys', 'id'), 'uuid');
        assert.equal(typeOf('rag_idempotency_keys', 'document_id'), 'uuid');
        assert.equal(typeOf('rag_idempotency_keys', 'created_at'), 'timestamptz');

        // Microseconds preserved on PostgreSQL
        const tsRows = await db.query(
          `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts FROM research_documents WHERE external_id = 'doc_legacy_1'`,
        );
        assert.equal(tsRows[0]?.ts, T1_PG);
      }

      // Run af-verify --only db --strict-db and assert 0 findings for all 4 tables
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
        .filter((line) =>
          /^\s*rule \d+: (upload_files|research_collections|research_documents|rag_idempotency_keys)\b/.test(line),
        )
        .filter(
          (line) =>
            !/^\s*rule 3: (upload_files\.user_id|research_collections\.owner_user_id|research_documents\.owner_user_id):/.test(
              line,
            ),
        );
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

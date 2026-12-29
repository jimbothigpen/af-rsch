import { afterAll, beforeAll, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-906d-tx-'));
const savedEnv = { ...process.env };

beforeAll(async () => {
  process.env.DATA_DIR = tempDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  const { closeDbConnections } = await import('../src/lib/db/client');
  const { resetMigrationsState, runMigrations } = await import('../src/lib/db/migrate');
  await closeDbConnections();
  resetMigrationsState();
  await runMigrations();
});

afterAll(async () => {
  const { closeDbConnections } = await import('../src/lib/db/client');
  await closeDbConnections();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('src/lib/db and src/lib/rag use core withTransaction instead of raw BEGIN/COMMIT/ROLLBACK or drizzle .transaction()', () => {
  const files = [
    path.join(process.cwd(), 'src/lib/db/repository.ts'),
    path.join(process.cwd(), 'src/lib/rag/repository.ts'),
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /\.query\(['"`](BEGIN|COMMIT|ROLLBACK)['"`]\)/, `${path.basename(file)} still has raw BEGIN/COMMIT/ROLLBACK`);
    assert.doesNotMatch(src, /\bdb\.transaction\(/, `${path.basename(file)} still uses raw drizzle db.transaction()`);
  }

  const migrateSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/db/migrate.ts'), 'utf8');
  const fnStart = migrateSrc.indexOf('export async function migrateLegacyLocalAdminOwnership');
  assert.ok(fnStart !== -1, 'migrateLegacyLocalAdminOwnership not found');
  const fnEnd = migrateSrc.indexOf('\nfunction convertOwnAppConfig', fnStart);
  const fnBody = migrateSrc.slice(fnStart, fnEnd === -1 ? undefined : fnEnd);
  assert.doesNotMatch(fnBody, /\.query\(['"`](BEGIN|COMMIT|ROLLBACK)['"`]\)/, 'migrateLegacyLocalAdminOwnership still has raw BEGIN/COMMIT/ROLLBACK');
  assert.doesNotMatch(fnBody, /\bdb\.transaction\(/, 'migrateLegacyLocalAdminOwnership still uses raw sqlite db.transaction()');
});

test('dbRepo.insertUploadChunks rolls back all chunks if a later chunk fails', async () => {
  const { dbRepo } = await import('../src/lib/db/repository');
  const { getSqliteInstance } = await import('../src/lib/db/client');
  const sqlite = getSqliteInstance();

  const fileId = '00000000-0000-4000-8000-000000000101';
  sqlite
    .prepare(
      `INSERT INTO upload_files (id, external_id, name, mime_type, size_bytes, created_at, tenant_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(fileId, fileId, 'test.txt', 'text/plain', 10, Date.now(), 'default');

  await assert.rejects(() =>
    dbRepo.insertUploadChunks([
      { fileId, chunkIndex: 0, content: 'chunk-0', embedding: [0.1, 0.2] },
      // Null content violates NOT NULL on upload_chunks.content.
      { fileId, chunkIndex: 1, content: null as unknown as string, embedding: [0.3, 0.4] },
    ]),
  );

  const count = (
    sqlite.prepare('SELECT count(*) AS n FROM upload_chunks WHERE fileId = ?').get(fileId) as { n: number }
  ).n;
  assert.equal(count, 0, 'first chunk must be rolled back when second chunk fails');
});

test('ragRepo.replaceDocumentChunks rolls back delete if chunk insert fails without caller tx', async () => {
  const { ragRepo } = await import('../src/lib/rag/repository');
  const { getSqliteInstance } = await import('../src/lib/db/client');
  const sqlite = getSqliteInstance();

  const colId = '00000000-0000-4000-8000-000000000201';
  const docId = '00000000-0000-4000-8000-000000000202';
  const now = Date.now();
  sqlite
    .prepare(
      `INSERT INTO research_collections (id, external_id, name, slug, created_at, updated_at, tenant_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(colId, colId, 'Col', 'col-tx-test', now, now, 'default');
  sqlite
    .prepare(
      `INSERT INTO research_documents (id, external_id, collection_id, kind, title, content_hash, markdown, created_at, updated_at, tenant_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(docId, docId, colId, 'note', 'Doc', 'hash1', 'body', now, now, 'default');

  await ragRepo.replaceDocumentChunks(docId, colId, [
    { documentId: docId, collectionId: colId, chunkIndex: 0, headingPath: 'h1', content: 'original chunk', embedding: [0.1] },
  ]);

  await assert.rejects(() =>
    ragRepo.replaceDocumentChunks(docId, colId, [
      { documentId: docId, collectionId: colId, chunkIndex: 0, headingPath: 'h1', content: null as unknown as string, embedding: [0.2] },
    ]),
  );

  const rows = sqlite
    .prepare('SELECT content FROM research_chunks WHERE documentId = ?')
    .all(docId) as Array<{ content: string }>;
  assert.deepEqual(rows, [{ content: 'original chunk' }], 'existing chunks must be preserved when replacement fails');
});

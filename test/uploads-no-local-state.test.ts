import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, test, vi } from 'vitest';
import type BaseEmbedding from '../src/lib/models/base/embedding';

// Stands in for S3; `s3: null` keeps the real provider (local disk, no S3).
const blob = vi.hoisted(() => ({
  s3: null as null | { fail: boolean },
}));

vi.mock('../src/lib/storage', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/storage')>();
  return {
    ...real,
    getBlobStorage: () =>
      blob.s3
        ? {
            backend: 's3',
            putObject: async (key: string) => {
              if (blob.s3?.fail) throw new Error('S3 put failed');
              return key;
            },
          }
        : real.getBlobStorage(),
  };
});

// SQLite by default; PostgreSQL in a throwaway database when TEST_POSTGRES_URL is set.
const pgAdminUrl = process.env.TEST_POSTGRES_URL;
const pgDatabase = `uploads_${crypto.randomBytes(6).toString('hex')}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-uploads-'));
const uploadsDir = path.join(dataDir, 'data', 'uploads');
const blobsDir = path.join(dataDir, 'data', 'blobs');

const embeddingModel = {
  embedText: async (texts: string[]) => texts.map(() => [0.1, 0.2]),
} as unknown as BaseEmbedding<Record<string, unknown>>;

let UploadManager: typeof import('../src/lib/uploads/manager').default;
let UploadStore: typeof import('../src/lib/uploads/store').default;
let db: typeof import('../src/lib/db/client');

async function pgAdmin(sql: string) {
  const { Client } = await import('pg');
  const admin = new Client({ connectionString: pgAdminUrl });
  await admin.connect();
  try {
    await admin.query(sql);
  } finally {
    await admin.end();
  }
}

beforeAll(async () => {
  vi.stubEnv('DATA_DIR', dataDir);
  vi.stubEnv('S3_ENABLED', 'false');
  vi.stubEnv('APP_ENCRYPTION_KEY', crypto.randomBytes(32).toString('hex'));
  if (pgAdminUrl) {
    await pgAdmin(`CREATE DATABASE ${pgDatabase}`);
    const url = new URL(pgAdminUrl);
    url.pathname = `/${pgDatabase}`;
    vi.stubEnv('DB_BACKEND', 'postgres');
    vi.stubEnv('DB_SSL', 'disable');
    vi.stubEnv('DATABASE_URL', url.href);
  } else {
    vi.stubEnv('DB_BACKEND', 'sqlite');
  }
  db = await import('../src/lib/db/client');
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  await db.connectDb();
  UploadManager = (await import('../src/lib/uploads/manager')).default;
  UploadStore = (await import('../src/lib/uploads/store')).default;
});

afterAll(async () => {
  await db?.getCoreDbClient().close();
  if (pgAdminUrl) await pgAdmin(`DROP DATABASE ${pgDatabase} WITH (FORCE)`);
  fs.rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const upload = (name: string, text: string) =>
  new UploadManager({ embeddingModel }).processFiles([
    new File([text], name, { type: 'text/plain' }),
  ]);

test('without S3 an upload writes no upload files to local disk and stays readable', async () => {
  blob.s3 = null;
  const [uploaded] = await upload('note.txt', 'kept in the database');

  assert.equal(fs.existsSync(uploadsDir), false, 'nothing under data/uploads');
  assert.equal(fs.existsSync(blobsDir), false, 'nothing under data/blobs');

  // The SQLite test database lives under data/; PostgreSQL does not.
  if (pgAdminUrl) fs.rmSync(dataDir, { recursive: true, force: true });

  const file = await UploadManager.getFileAsync(uploaded!.fileId);
  assert.equal(file?.name, 'note.txt');
  assert.deepEqual(await UploadStore.getFileDataAsync([uploaded!.fileId]), [
    { fileName: 'note.txt', initialContent: 'kept in the database' },
  ]);
});

test('with S3 the original is stored there and its key is recorded', async () => {
  blob.s3 = { fail: false };
  const [uploaded] = await upload('s3.txt', 'archived');
  const file = await UploadManager.getFileAsync(uploaded!.fileId);
  assert.equal(file?.s3Key, `uploads/default/${uploaded!.fileId}.txt`);
});

test('a failed S3 put fails the upload and records nothing', async () => {
  blob.s3 = { fail: true };
  const { dbRepo } = await import('../src/lib/db/repository');
  const create = vi.spyOn(dbRepo, 'createUploadFile');
  try {
    await assert.rejects(upload('lost.txt', 'not archived'), /S3 put failed/);
    assert.equal(create.mock.calls.length, 0);
  } finally {
    create.mockRestore();
  }
});

test('records left on local disk are not read', async () => {
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.writeFileSync(
    path.join(uploadsDir, 'uploaded_files.json'),
    JSON.stringify({ files: [{ id: 'disk-only', name: 'disk.txt' }] }),
  );
  assert.equal(await UploadManager.getFileAsync('disk-only'), null);
});

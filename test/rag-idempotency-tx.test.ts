import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

afterEach(() => {
  vi.restoreAllMocks();
});

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-rag-tx-'));
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

const actor = {
  userId: 'test-admin',
  groups: ['admins'],
  role: 'admin' as const,
  oidcEnabled: false,
  tenantId: 'default',
};

test('a keyed note write commits document, chunks and repeat record together', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { ensureDefaultCollection, upsertNote } = await import('../src/lib/rag/service');
  const { ragRepo } = await import('../src/lib/rag/repository');
  const { getSqliteInstance } = await import('../src/lib/db/client');
  const col = await ensureDefaultCollection(actor);
  const count = (table: string) =>
    (getSqliteInstance().prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

  const input = { title: 'Atomic', markdown: '# Atomic\n\nAll or nothing.', idempotencyKey: 'tx-1' };
  const broken = vi.spyOn(ragRepo, 'replaceDocumentChunks').mockImplementation(async () => {
    throw new Error('chunk write failed');
  });

  await assert.rejects(() => upsertNote(input, actor), /chunk write failed/);
  assert.deepEqual(await ragRepo.listDocumentsByCollectionIds([col.id]), []);
  assert.equal(count('af_idempotency'), 0);

  broken.mockRestore();
  const first = await upsertNote(input, actor);
  assert.equal(first.deduplicated, false);
  assert.equal(count('af_idempotency'), 1);
  assert.ok(count('research_chunks') > 0);

  const writes = vi.spyOn(ragRepo, 'upsertDocument');
  const again = await upsertNote(input, actor);
  assert.equal(again.document.id, first.document.id);
  assert.equal(again.deduplicated, true);
  assert.equal(writes.mock.calls.length, 0);
});

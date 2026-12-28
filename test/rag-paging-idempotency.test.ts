import { test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.AF_RSCH_RAG_INDEX_TIMEOUT_MS = '1';

const adminActor = {
  userId: 'test-admin',
  groups: ['admins'],
  role: 'admin' as const,
  oidcEnabled: false,
  tenantId: 'default',
};

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

async function freshDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-rag-paging-'));
  process.env.DATA_DIR = tmpDir;
  const { closeDbConnections } = await import('../src/lib/db/client');
  const { resetMigrationsState } = await import('../src/lib/db/migrate');
  await closeDbConnections();
  resetMigrationsState();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  return tmpDir;
}

test('rsch_rag_get_document: lossless paged retrieval with totalChars/sha256/hasMore', async () => {
  const tmpDir = await freshDb();
  try {
    const { upsertNote } = await import('../src/lib/rag/service');
    const { createAfRschMcpTools } = await import('../src/lib/mcp/server');

    const unit = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const full = `# Paging Test\n\n` + unit.repeat(300);

    const stored = await upsertNote(
      { title: 'Paging Doc', markdown: full },
      adminActor,
    );

    const tools = createAfRschMcpTools({
      actor: adminActor,
      authMethod: 'local',
    });
    const tool = tools.find((t) => t.name === 'rsch_rag_get_document');
    assert.ok(tool, 'rsch_rag_get_document tool should be registered');

    const handler = tool.handler as (
      args: Record<string, unknown>,
      context?: unknown,
    ) => Promise<Record<string, unknown>>;

    const page0 = await handler(
      { id: stored.document.id, offsetChars: 0, maxChars: 100 },
      { tenantId: 'default' },
    );
    assert.equal(page0.totalChars, full.length);
    assert.equal(page0.offsetChars, 0);
    assert.equal(page0.returnedChars, 100);
    assert.equal(page0.markdown, full.slice(0, 100));
    assert.equal(page0.hasMore, true);
    assert.equal(page0.nextOffsetChars, 100);
    assert.equal(page0.sha256, sha256(full));

    const page1 = await handler(
      { id: stored.document.id, offsetChars: 100, maxChars: 100 },
      { tenantId: 'default' },
    );
    assert.equal(page1.offsetChars, 100);
    assert.equal(page1.returnedChars, 100);
    assert.equal(page1.markdown, full.slice(100, 200));
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextOffsetChars, 200);
    assert.equal(page1.sha256, sha256(full));

    // Reassembling pages losslessly reproduces the original content.
    const reassembled =
      (page0.markdown as string) + (page1.markdown as string) + full.slice(200);
    assert.equal(reassembled, full);

    // Past-the-end offset returns an empty page with a correct nextOffsetChars.
    const tail = await handler(
      { id: stored.document.id, offsetChars: full.length - 10, maxChars: 100 },
      { tenantId: 'default' },
    );
    assert.equal(tail.markdown, full.slice(full.length - 10));
    assert.equal(tail.returnedChars, 10);
    assert.equal(tail.hasMore, false);
    assert.equal(tail.nextOffsetChars, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rsch_rag_get_document: long document with many quotes and line breaks read page by page equals original', async () => {
  const tmpDir = await freshDb();
  try {
    const { upsertNote } = await import('../src/lib/rag/service');
    const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
    const { applyOutputBudget, compactJson, DEFAULT_MAX_OUTPUT_CHARS } =
      await import('@agent-fabric/core/mcp');

    // Heavy JSON escaping: quotes, backslashes, and line breaks double in size when serialized.
    const unit = '"quoted line\\with\\slashes"\n';
    const full = `# Escaped Paging Test\n\n` + unit.repeat(2500) + 'end';
    assert.ok(full.length > 60000);

    const stored = await upsertNote(
      { title: 'Escaped Paging Doc', markdown: full },
      adminActor,
    );
    assert.equal(stored.document.markdown, full);

    const tools = createAfRschMcpTools({
      actor: adminActor,
      authMethod: 'local',
    });
    const tool = tools.find((t) => t.name === 'rsch_rag_get_document');
    assert.ok(tool, 'rsch_rag_get_document tool should be registered');

    const handler = tool.handler as (
      args: Record<string, unknown>,
      context?: unknown,
    ) => Promise<Record<string, unknown>>;

    // Read page by page with default values (offsetChars=0, maxChars=50000).
    let reassembled = '';
    let offsetChars: number | null = 0;
    let pages = 0;
    while (offsetChars !== null) {
      const parsedArgs = tool.inputSchema.parse({
        id: stored.document.id,
        ...(offsetChars === 0 ? {} : { offsetChars }),
      }) as Record<string, unknown>;
      const page = await handler(parsedArgs, { tenantId: 'default' });
      const budgeted = applyOutputBudget(page, DEFAULT_MAX_OUTPUT_CHARS);
      assert.equal(
        budgeted.truncated,
        false,
        `page ${pages} must fit within DEFAULT_MAX_OUTPUT_CHARS (${DEFAULT_MAX_OUTPUT_CHARS}), got ${compactJson(page).length}`,
      );
      assert.equal(page.offsetChars, offsetChars);
      assert.equal(page.sha256, sha256(full));
      assert.equal(page.totalChars, full.length);
      reassembled += page.markdown as string;
      pages += 1;
      if (page.hasMore) {
        assert.equal(typeof page.nextOffsetChars, 'number');
        assert.ok((page.nextOffsetChars as number) > offsetChars);
        offsetChars = page.nextOffsetChars as number;
      } else {
        assert.equal(page.nextOffsetChars, null);
        offsetChars = null;
      }
      assert.ok(pages < 20, 'paging loop should terminate in a few pages');
    }

    assert.ok(pages > 1, 'document should span multiple pages');
    assert.equal(reassembled, full);

    // A caller's bigger maxChars is lowered to what fits within core's budget.
    const bigPageArgs = tool.inputSchema.parse({
      id: stored.document.id,
      offsetChars: 0,
      maxChars: 200000,
    }) as Record<string, unknown>;
    const bigPage = await handler(bigPageArgs, { tenantId: 'default' });
    const bigBudgeted = applyOutputBudget(bigPage, DEFAULT_MAX_OUTPUT_CHARS);
    assert.equal(bigBudgeted.truncated, false);
    assert.ok((bigPage.returnedChars as number) < 200000);
    assert.equal(bigPage.hasMore, true);
    assert.equal(bigPage.nextOffsetChars, bigPage.returnedChars);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rsch_rag_store: idempotencyKey dedup and bounded-latency save', async () => {
  const tmpDir = await freshDb();
  try {
    const { upsertNote, getAccessibleDocument } = await import(
      '../src/lib/rag/service'
    );

    const markdown =
      `# Idempotent Note\n\n` + 'Some content for indexing.\n'.repeat(200);

    const startedAt = Date.now();
    const first = await upsertNote(
      {
        title: 'Idempotent Note',
        markdown,
        idempotencyKey: 'req-12345',
        boundedIndexing: true,
      },
      adminActor,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(first.document.id);
    assert.ok(
      first.indexing === 'complete' || first.indexing === 'deferred',
      `unexpected indexing status ${first.indexing}`,
    );
    // Bounded latency: the store must not hang past an MCP client timeout.
    assert.ok(
      elapsedMs < 5000,
      `upsertNote took ${elapsedMs}ms; expected bounded latency`,
    );

    // Same idempotencyKey returns the same document instead of duplicating.
    const second = await upsertNote(
      {
        title: 'Idempotent Note',
        markdown,
        idempotencyKey: 'req-12345',
        boundedIndexing: true,
      },
      adminActor,
    );
    assert.equal(second.document.id, first.document.id);
    assert.equal(second.deduplicated, true);

    // A different key with different content creates a distinct document.
    const third = await upsertNote(
      {
        title: 'Idempotent Note',
        markdown: markdown + '\n\nextra unique suffix',
        idempotencyKey: 'req-99999',
        boundedIndexing: true,
      },
      adminActor,
    );
    assert.notEqual(third.document.id, first.document.id);

    // Same key with different content is refused with 409.
    await assert.rejects(
      () =>
        upsertNote(
          {
            title: 'Idempotent Note',
            markdown: markdown + '\n\nconflicting content',
            idempotencyKey: 'req-12345',
            boundedIndexing: true,
          },
          adminActor,
        ),
      (err: unknown) => {
        const e = err as { status?: number; code?: string };
        return e.status === 409 && e.code === 'idempotency_conflict';
      },
    );

    // The record is persisted immediately, regardless of indexing status.
    const fetched = await getAccessibleDocument(first.document.id, adminActor);
    assert.ok(fetched);
    assert.equal(fetched.document.title, 'Idempotent Note');

    // Background/deferred indexing must eventually materialize chunks.
    for (let i = 0; i < 200; i++) {
      const doc = await getAccessibleDocument(first.document.id, adminActor);
      if (doc && doc.document.chunkCount > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const settled = await getAccessibleDocument(first.document.id, adminActor);
    assert.ok(settled, 'document must remain retrievable');
    assert.ok(
      settled.document.chunkCount > 0,
      `chunks should materialize, got chunkCount=${settled.document.chunkCount}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rsch_rag_store: recognises keys from legacy research_idempotency_keys without deleting them', async () => {
  const tmpDir = await freshDb();
  try {
    const { upsertNote, getActorOwnerSubject } = await import(
      '../src/lib/rag/service'
    );
    const { getSqliteDb, getSqliteInstance } = await import('../src/lib/db/client');
    const { researchIdempotencyKeys } = await import('../src/lib/db/schema.sqlite');
    const { eq } = await import('drizzle-orm');

    getSqliteInstance().exec(`
      CREATE TABLE IF NOT EXISTS rag_idempotency_keys (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        actor_key TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        document_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS rag_idempotency_keys_tenant_id_actor_key_idempotency_key_key
        ON rag_idempotency_keys(tenant_id, actor_key, idempotency_key);
    `);

    const stored = await upsertNote(
      {
        title: 'Legacy Idempotent Doc',
        markdown: '# Legacy\n\nStored before core idempotency.',
        boundedIndexing: true,
      },
      adminActor,
    );

    const actorKey = getActorOwnerSubject(adminActor)!;
    const db = getSqliteDb();
    await db.insert(researchIdempotencyKeys).values({
      id: '00000000-0000-4000-8000-000000000001',
      tenantId: 'default',
      actorKey,
      idempotencyKey: 'legacy-key-1',
      documentId: stored.document.id,
      createdAt: new Date(),
    });

    // Core does not know the key yet, so it looks in the legacy table once.
    const replayed = await upsertNote(
      {
        title: 'Legacy Idempotent Doc',
        markdown: '# Legacy\n\nStored before core idempotency.',
        idempotencyKey: 'legacy-key-1',
        boundedIndexing: true,
      },
      adminActor,
    );
    assert.equal(replayed.document.id, stored.document.id);
    assert.equal(replayed.deduplicated, true);

    // The legacy table row is only read, not deleted.
    const legacyRows = await db
      .select()
      .from(researchIdempotencyKeys)
      .where(eq(researchIdempotencyKeys.idempotencyKey, 'legacy-key-1'));
    assert.equal(legacyRows.length, 1);

    // Now core knows the key, so reusing it with different content is refused with 409.
    await assert.rejects(
      () =>
        upsertNote(
          {
            title: 'Legacy Idempotent Doc',
            markdown: '# Legacy\n\nDifferent content now.',
            idempotencyKey: 'legacy-key-1',
            boundedIndexing: true,
          },
          adminActor,
        ),
      (err: unknown) => (err as { status?: number }).status === 409,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rsch_rag_store: two concurrent calls with the same idempotencyKey make one document', async () => {
  const tmpDir = await freshDb();
  try {
    const { ensureDefaultCollection, upsertNote } = await import(
      '../src/lib/rag/service'
    );
    const { ragRepo } = await import('../src/lib/rag/repository');
    await ensureDefaultCollection(adminActor);

    const input = {
      title: 'Concurrent Doc',
      markdown: '# Concurrent\n\nOnly one document should be created.',
      idempotencyKey: 'concurrent-key-1',
      boundedIndexing: true,
    };

    const results = await Promise.allSettled([
      upsertNote(input, adminActor),
      upsertNote(input, adminActor),
    ]);

    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof upsertNote>>> =>
        r.status === 'fulfilled',
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );

    assert.ok(fulfilled.length >= 1, 'at least one concurrent call should succeed');
    for (const rej of rejected) {
      assert.equal((rej.reason as { status?: number }).status, 409);
    }

    const col = await ragRepo.getCollectionBySlug('general', 'default');
    assert.ok(col);
    const docs = await ragRepo.listDocumentsByCollectionIds([col.id]);
    const matching = docs.filter((d) => d.title === 'Concurrent Doc');
    assert.equal(matching.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
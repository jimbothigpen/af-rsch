import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';

const pgUrl = process.env.TEST_POSTGRES_URL;

let dbSeq = 0;

async function withTempPgDb<T>(
  baseUrl: string,
  fn: (dbUrl: string, adminClient: Client) => Promise<T>,
): Promise<T> {
  const parsed = new URL(baseUrl);
  const dbName = `af_rsch_lex_${process.pid}_${Date.now()}_${dbSeq++}`;
  const adminClient = new Client({ connectionString: baseUrl });
  await adminClient.connect();
  await adminClient.query(`CREATE DATABASE "${dbName}"`);

  const dbUrl = new URL(parsed.href);
  dbUrl.pathname = `/${dbName}`;

  try {
    return await fn(dbUrl.href, adminClient);
  } finally {
    await adminClient
      .query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      )
      .catch(() => undefined);
    await adminClient.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await adminClient.end();
  }
}

async function setupEnv(dbUrl: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-lex-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'postgres';
  process.env.DATABASE_URL = dbUrl;
  process.env.DB_SSL = 'disable';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';

  const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
  const { closeDbConnections } = await import('../src/lib/db/client');
  const { resetMigrationsState, runMigrations } =
    await import('../src/lib/db/migrate');
  const { ragRepo } = await import('../src/lib/rag/repository');

  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();

  return {
    tmpDir,
    closeDbConnections,
    resetMigrationsState,
    runMigrations,
    ragRepo,
  };
}

test(
  'PostgreSQL 18: fullTextMigrations on filled research_chunks removes tsv, runs twice without losing rows',
  { skip: pgUrl ? false : 'set TEST_POSTGRES_URL to run' },
  async () => {
    await withTempPgDb(pgUrl!, async (dbUrl) => {
      const ctx = await setupEnv(dbUrl);
      const client = new Client({ connectionString: dbUrl });
      await client.connect();
      try {
        await ctx.runMigrations();

        const now = new Date().toISOString();
        const colId = crypto.randomUUID();
        const docId = crypto.randomUUID();
        await client.query(
          `INSERT INTO research_collections (id, slug, name, created_at, updated_at) VALUES ($1, $2, $3, $4, $5)`,
          [colId, `mig-${colId.slice(0, 8)}`, 'Migration Collection', now, now],
        );
        await client.query(
          `INSERT INTO research_documents (id, collection_id, kind, title, content_hash, markdown, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [docId, colId, 'note', 'Doc 1', 'hash-1', 'Sample markdown', now, now],
        );
        for (let i = 0; i < 3; i++) {
          await client.query(
            `INSERT INTO research_chunks (document_id, collection_id, chunk_index, heading_path, content, embedding_json, created_at)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
            [
              docId,
              colId,
              i,
              `Section ${i}`,
              `Sample chunk content ${i}`,
              '[0.1, 0.2]',
              now,
            ],
          );
        }

        // Simulate a legacy database that still has the old tsv column and index
        await client.query(
          `ALTER TABLE research_chunks ADD COLUMN IF NOT EXISTS tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', coalesce(heading_path, '') || ' ' || content)) STORED`,
        );
        await client.query(
          `CREATE INDEX IF NOT EXISTS idx_research_chunks_tsv ON research_chunks USING GIN (tsv)`,
        );
        await client.query(
          `DELETE FROM ran_migrations WHERE id LIKE 'fulltext_%' OR id LIKE '%tsv%' OR id LIKE '%fulltext%'`,
        );

        ctx.resetMigrationsState();
        await ctx.runMigrations();

        const cols = await client.query(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'research_chunks'`,
        );
        const colNames = cols.rows.map((r) => r.column_name as string);
        assert.ok(colNames.includes('search_tsv'), 'search_tsv column must exist');
        assert.ok(!colNames.includes('tsv'), 'legacy tsv column must be removed');

        const idxRes = await client.query(
          `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'research_chunks'`,
        );
        const idxNames = idxRes.rows.map((r) => r.indexname as string);
        assert.ok(
          idxNames.includes('research_chunks_search_tsv_idx'),
          'research_chunks_search_tsv_idx must exist',
        );
        assert.ok(
          !idxNames.includes('idx_research_chunks_tsv'),
          'legacy idx_research_chunks_tsv must be removed',
        );

        const metaRes = await client.query(
          `SELECT table_name, id_column FROM _af_fulltext_meta WHERE table_name = 'research_chunks'`,
        );
        assert.equal(metaRes.rows.length, 1);
        assert.equal(metaRes.rows[0].id_column, 'id');

        const count1 = await client.query(`SELECT COUNT(*)::int AS cnt FROM research_chunks`);
        assert.equal(count1.rows[0].cnt, 3);

        // Run migrations a second time
        ctx.resetMigrationsState();
        await ctx.runMigrations();

        const count2 = await client.query(`SELECT COUNT(*)::int AS cnt FROM research_chunks`);
        assert.equal(count2.rows[0].cnt, 3);
      } finally {
        await client.end();
        await ctx.closeDbConnections();
        delete process.env.DATABASE_URL;
        fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
      }
    });
  },
);

test(
  'PostgreSQL 18: searchChunksPgLexical handles word hit, similar spelling, both, collection isolation, and pg_trgm absent',
  { skip: pgUrl ? false : 'set TEST_POSTGRES_URL to run' },
  async () => {
    await withTempPgDb(pgUrl!, async (dbUrl) => {
      const ctx = await setupEnv(dbUrl);
      const client = new Client({ connectionString: dbUrl });
      await client.connect();
      try {
        await ctx.runMigrations();

        const now = new Date().toISOString();
        const colA = crypto.randomUUID();
        const colB = crypto.randomUUID();
        const docA = crypto.randomUUID();
        const docB = crypto.randomUUID();
        await client.query(
          `INSERT INTO research_collections (id, slug, name, created_at, updated_at) VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $4, $5)`,
          [colA, `col-a-${colA.slice(0, 8)}`, 'Collection A', now, now, colB, `col-b-${colB.slice(0, 8)}`, 'Collection B'],
        );
        await client.query(
          `INSERT INTO research_documents (id, collection_id, kind, title, content_hash, markdown, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8), ($9, $10, $3, $11, $12, $6, $7, $8)`,
          [docA, colA, 'note', 'Doc A', 'hash-a', 'Doc A body', now, now, docB, colB, 'Doc B', 'hash-b'],
        );

        const filler = Array.from({ length: 80 }, (_, idx) => `fillerword${idx}`).join(' ');
        const inserted = await client.query(
          `INSERT INTO research_chunks (document_id, collection_id, chunk_index, heading_path, content, embedding_json, created_at)
           VALUES
             ($1, $2, 0, 'Physics', 'Quantum entanglement in optical cavities', '[0.1]'::jsonb, $3),
             ($1, $2, 1, 'Infra', 'Kubernetes scheduling', '[0.1]'::jsonb, $3),
             ($1, $2, 2, 'LongInfra', $4, '[0.1]'::jsonb, $3),
             ($5, $6, 0, 'Other', 'Quantum entanglement in another collection', '[0.1]'::jsonb, $3)
           RETURNING id, chunk_index, collection_id`,
          [docA, colA, now, `Kubernetes ${filler}`, docB, colB],
        );

        const chunkByKey = new Map<string, number>();
        for (const r of inserted.rows) {
          chunkByKey.set(`${r.collection_id}:${r.chunk_index}`, Number(r.id));
        }

        // 1. Word hit + collection isolation (col-b must not be returned)
        const wordHits = await ctx.ragRepo.searchChunksPgLexical([colA], 'quantum', 10);
        assert.ok(wordHits !== null);
        assert.equal(wordHits.length, 1);
        assert.ok(wordHits[0]);
        assert.equal(wordHits[0].chunkId, chunkByKey.get(`${colA}:0`));
        assert.equal(wordHits[0].collectionId, colA);
        assert.ok(wordHits[0].score > 0);

        // 2. Hit only by similar spelling (misspelled query that does not match FTS)
        const trgmOnlyHits = await ctx.ragRepo.searchChunksPgLexical([colA], 'Kubernetes schedulng', 10);
        assert.ok(trgmOnlyHits !== null);
        assert.ok(
          trgmOnlyHits.some((h) => h.chunkId === chunkByKey.get(`${colA}:1`)),
          'expected misspelled query to match via pg_trgm similarity',
        );
        for (const h of trgmOnlyHits) {
          assert.equal(h.collectionId, colA);
          assert.ok(h.score > 0);
        }

        // 3. Both word hit and similar spelling: short chunk has both (rank + similarity), long chunk has rank only
        const bothHits = await ctx.ragRepo.searchChunksPgLexical([colA], 'kubernetes', 10);
        assert.ok(bothHits !== null);
        assert.equal(bothHits.length, 2);
        assert.ok(bothHits[0]);
        assert.equal(
          bothHits[0].chunkId,
          chunkByKey.get(`${colA}:1`),
          'chunk matching both FTS and trigram similarity should outrank FTS-only chunk',
        );
        assert.ok(bothHits[1]);
        assert.ok(bothHits[0].score > bothHits[1].score);

        // 4. Other collection not found when querying non-existent collection
        const emptyColHits = await ctx.ragRepo.searchChunksPgLexical([crypto.randomUUID()], 'quantum', 10);
        assert.deepEqual(emptyColHits, []);

        // 5. pg_trgm absent: word hit still works, similar-spelling-only returns empty without error
        await client.query(`DROP EXTENSION IF EXISTS pg_trgm CASCADE`);
        const wordHitsNoTrgm = await ctx.ragRepo.searchChunksPgLexical([colA], 'quantum', 10);
        assert.ok(wordHitsNoTrgm !== null);
        assert.equal(wordHitsNoTrgm.length, 1);
        assert.ok(wordHitsNoTrgm[0]);
        assert.equal(wordHitsNoTrgm[0].chunkId, chunkByKey.get(`${colA}:0`));

        const trgmAbsentHits = await ctx.ragRepo.searchChunksPgLexical([colA], 'Kubernetes schedulng', 10);
        assert.deepEqual(trgmAbsentHits, []);
      } finally {
        await client.end();
        await ctx.closeDbConnections();
        delete process.env.DATABASE_URL;
        fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
      }
    });
  },
);

test(
  'PostgreSQL 18: searchChunksPgLexical logs error kind and code without driver message text',
  { skip: pgUrl ? false : 'set TEST_POSTGRES_URL to run' },
  async () => {
    await withTempPgDb(pgUrl!, async (dbUrl) => {
      const ctx = await setupEnv(dbUrl);
      const client = new Client({ connectionString: dbUrl });
      await client.connect();
      const { logger } = await import('../src/lib/logger');
      const origWarn = logger.warn;
      const warnings: string[] = [];
      logger.warn = (...args: unknown[]) => {
        warnings.push(JSON.stringify(args));
      };
      try {
        await ctx.runMigrations();
        // Drop table to force a PostgreSQL driver error (42P01 undefined_table)
        await client.query(`DROP TABLE research_chunks CASCADE`);

        const result = await ctx.ragRepo.searchChunksPgLexical(['col-a'], 'quantum', 10);
        assert.equal(result, null);
        assert.ok(warnings.length > 0, 'expected a warning on DB error');
        const msg = warnings.join('\n');
        assert.match(msg, /42P01/, 'warning should include error code');
        assert.doesNotMatch(
          msg,
          /relation "research_chunks" does not exist/i,
          'warning must not leak driver error message text',
        );
      } finally {
        logger.warn = origWarn;
        await client.end();
        await ctx.closeDbConnections();
        delete process.env.DATABASE_URL;
        fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
      }
    });
  },
);

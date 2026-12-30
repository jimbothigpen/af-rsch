import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';

const baseUrl = process.env.TEST_DATABASE_URL || process.env.TEST_POSTGRES_URL;

const actor = {
  userId: 'test-admin',
  groups: ['admins'],
  role: 'admin' as const,
  oidcEnabled: false,
  tenantId: 'default',
};

test(
  'postgres: a keyed RAG store works when rag_idempotency_keys is absent',
  { skip: !baseUrl },
  async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-rag-nokeys-'));
    const name = `rag_nokeys_${path.basename(dataDir).slice(-6).toLowerCase()}`;
    const admin = new Client({ connectionString: baseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(baseUrl!);
    url.pathname = `/${name}`;
    Object.assign(process.env, {
      DATA_DIR: dataDir,
      DB_BACKEND: 'postgres',
      DATABASE_URL: url.href,
      DB_SSL: 'disable',
      REDIS_ENABLED: 'false',
      S3_ENABLED: 'false',
      AF_RSCH_RAG_INDEX_TIMEOUT_MS: '1',
    });
    const { closeDbConnections } = await import('../src/lib/db/client');
    try {
      const { runMigrations } = await import('../src/lib/db/migrate');
      await runMigrations();
      const client = new Client({ connectionString: url.href });
      await client.connect();
      await client.query('DROP TABLE IF EXISTS rag_idempotency_keys');
      const { rows } = await client.query(
        "SELECT to_regclass('rag_idempotency_keys') AS name",
      );
      await client.end();
      assert.equal(rows[0].name, null);

      const { ragRepo } = await import('../src/lib/rag/repository');
      assert.equal(
        await ragRepo.findDocumentByIdempotencyKey('default', 'test-admin', 'none'),
        null,
      );

      const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
      const tool = createAfRschMcpTools({ actor, authMethod: 'local' }).find(
        (t) => t.name === 'rsch_rag_store',
      );
      assert.ok(tool);
      const handler = tool.handler as (
        args: Record<string, unknown>,
        context?: unknown,
      ) => Promise<unknown>;
      const args = { title: 'Keyed', markdown: '# Keyed\n\nBody.', idempotencyKey: 'k-1' };
      const first = JSON.stringify(await handler(args, {}));
      const again = JSON.stringify(await handler(args, {}));
      assert.doesNotMatch(first, /internal_error/);
      assert.match(again, /deduplicated\\?":\s*true/);
      const { listDocumentsByCollectionIds } = ragRepo;
      const { ensureDefaultCollection } = await import('../src/lib/rag/service');
      const col = await ensureDefaultCollection(actor);
      assert.equal((await listDocumentsByCollectionIds.call(ragRepo, [col.id])).length, 1);
    } finally {
      await closeDbConnections();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  },
);

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pgUrl = process.env.TEST_POSTGRES_URL;

test(
  'PostgreSQL guarded digest setters persist, block stale writes, and advance job timestamps',
  { skip: pgUrl ? false : 'set TEST_POSTGRES_URL to run' },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-pg-digest-'));
    process.env.DATA_DIR = tmpDir;
    process.env.DB_BACKEND = 'postgres';
    process.env.DATABASE_URL = pgUrl;
    process.env.DATABASE_SSL_MODE = 'disable';
    process.env.REDIS_ENABLED = 'false';
    process.env.S3_ENABLED = 'false';

    const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
    const { closeDbConnections } = await import('../src/lib/db/client');
    const { resetMigrationsState, runMigrations } =
      await import('../src/lib/db/migrate');
    const { dbRepo } = await import('../src/lib/db/repository');

    getBootstrapConfig(true);
    resetMigrationsState();
    await closeDbConnections();

    try {
      await runMigrations();

      await dbRepo.ensureChatExists({
        id: 'pg-chat',
        title: 'pg',
        createdAt: new Date().toISOString(),
        sources: ['web'],
        files: [],
      });
      await dbRepo.upsertMessageAnswering({
        chatId: 'pg-chat',
        messageId: 'pg-msg',
        backendId: 'pg-backend',
        query: 'q',
      });
      await dbRepo.updateMessageResult({
        chatId: 'pg-chat',
        messageId: 'pg-msg',
        status: 'completed',
        responseBlocks: [{ id: 't1', type: 'text', data: 'final text' }],
      });

      await dbRepo.updateMessageAgenticDigest('pg-chat', 'pg-msg', 'STALE', {
        humanAnswer: 'wrong text',
      });
      assert.equal(
        (await dbRepo.findMessageById('pg-chat', 'pg-msg'))?.agenticDigest,
        null,
      );

      await dbRepo.updateMessageAgenticDigest(
        'pg-chat',
        'pg-msg',
        'WRONG-BACKEND',
        { humanAnswer: 'final text', backendId: 'obsolete' },
      );
      assert.equal(
        (await dbRepo.findMessageById('pg-chat', 'pg-msg'))?.agenticDigest,
        null,
      );

      await dbRepo.updateMessageAgenticDigest(
        'pg-chat',
        'pg-msg',
        'PG-DIGEST',
        {
          humanAnswer: 'final text',
          backendId: 'pg-backend',
        },
      );
      assert.equal(
        (await dbRepo.findMessageById('pg-chat', 'pg-msg'))?.agenticDigest,
        'PG-DIGEST',
      );

      await dbRepo.upsertMessageAnswering({
        chatId: 'pg-chat',
        messageId: 'pg-msg',
        backendId: 'pg-backend',
        query: 'q',
      });
      await dbRepo.updateMessageAgenticDigest(
        'pg-chat',
        'pg-msg',
        'ANSWERING',
        {
          humanAnswer: 'final text',
          backendId: 'pg-backend',
        },
      );
      assert.equal(
        (await dbRepo.findMessageById('pg-chat', 'pg-msg'))?.agenticDigest,
        null,
      );

      await dbRepo.createResearchJob({
        id: 'pg-job',
        chatId: 'pg-chat',
        messageId: 'pg-msg-2',
        status: 'completed',
        effort: 'deep',
        query: 'q',
        configJson: {},
        sourceRegistryJson: [],
        createdAt: new Date().toISOString(),
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      await dbRepo.updateResearchJobAgenticDigest('pg-job', 'PG-JOB-DIGEST');
      const job = await dbRepo.getResearchJob('pg-job');
      assert.equal(job?.agenticDigest, 'PG-JOB-DIGEST');
      assert.ok(
        Date.parse(job!.updatedAt) > Date.parse('2026-01-01T00:00:00.000Z'),
      );
    } finally {
      await closeDbConnections();
      delete process.env.DATABASE_URL;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);

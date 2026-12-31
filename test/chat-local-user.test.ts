import { afterAll, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '@agent-fabric/core/auth';

// Task 4c02340e: a local sign-in subject has no `users` row, and its chats must
// still be saved with that subject as the owner.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-chat-local-'));
const pgUrl = process.env.TEST_DATABASE_URL;
process.env.DATA_DIR = tmpDir;
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.LOCAL_ADMIN_USERNAME = 'admin';
delete process.env.OIDC_ENABLED;

afterAll(async () => {
  const { closeDbConnections } = await import('../src/lib/db/client');
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function openBackend(backend: 'sqlite' | 'postgres') {
  process.env.DB_BACKEND = backend;
  if (backend === 'postgres') {
    process.env.DATABASE_URL = pgUrl;
    process.env.DB_SSL = 'disable';
  }
  process.env.LOCAL_ADMIN_PASSWORD_HASH = await hashPassword('s3cret-pass');
  const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
  const { closeDbConnections } = await import('../src/lib/db/client');
  const { resetMigrationsState, runMigrations } = await import('../src/lib/db/migrate');
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await runMigrations();
}

async function localSubject(kind: 'env' | 'db'): Promise<string> {
  const { getLocalUserStore } = await import('../src/lib/auth/local');
  const store = await getLocalUserStore();
  assert.ok(store);
  if (kind === 'env') {
    const admin = await store.findByUsername('admin');
    assert.ok(admin);
    return admin.id;
  }
  const created = await store.createUser({
    username: `local-${crypto.randomUUID()}`,
    passwordHash: await hashPassword('another-pass'),
    role: 'user',
  });
  return created.id;
}

async function assertChatSaved(kind: 'env' | 'db') {
  const { dbRepo } = await import('../src/lib/db/repository');
  const subject = await localSubject(kind);
  assert.equal(await dbRepo.findUserById(subject).catch(() => null), null);
  const id = crypto.randomUUID();
  await dbRepo.ensureChatExists({
    id,
    userId: subject,
    tenantId: 'default',
    title: 'local chat',
    createdAt: new Date().toISOString(),
    sources: [],
    files: [],
  });
  assert.equal((await dbRepo.findChatById(id))?.userId, subject);
}

test('SQLite: the environment administrator can save a chat', async () => {
  await openBackend('sqlite');
  await assertChatSaved('env');
});

test('SQLite: a database local user can save a chat', async () => {
  await openBackend('sqlite');
  await assertChatSaved('db');
});

test('PostgreSQL: the environment administrator can save a chat', { skip: !pgUrl }, async () => {
  await openBackend('postgres');
  await assertChatSaved('env');
});

test('PostgreSQL: a database local user can save a chat', { skip: !pgUrl }, async () => {
  await openBackend('postgres');
  await assertChatSaved('db');
});

async function assertResearchJobSaved() {
  const { dbRepo } = await import('../src/lib/db/repository');
  const subject = await localSubject('env');
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await dbRepo.createResearchJob({
    id,
    userId: subject,
    createdBy: subject,
    tenantId: 'default',
    query: 'local job',
    effort: 'fast',
    status: 'queued',
    createdAt: now,
    updatedAt: now,
  } as Parameters<typeof dbRepo.createResearchJob>[0]);
  assert.equal((await dbRepo.getResearchJob(id))?.createdBy, subject);
}

/**
 * Puts `chats.user_id` back into its earlier shape (users foreign key), stores a
 * chat and a message, then runs the migrations twice.
 */
async function assertUpgradeKeepsChats(backend: 'sqlite' | 'postgres') {
  await openBackend(backend);
  const { getCoreDbClient, getPgPool } = await import('../src/lib/db/client');
  const { resetMigrationsState, runMigrations } = await import('../src/lib/db/migrate');
  const client = getCoreDbClient();
  const run = async (statement: string) => {
    if (client.backend === 'postgres') await getPgPool().query(statement);
    else client.sqlite.exec(statement);
  };
  const all = async (statement: string) =>
    client.backend === 'postgres'
      ? (await getPgPool().query(statement)).rows
      : client.sqlite.prepare(statement).all();

  const owner = crypto.randomUUID();
  const chat = crypto.randomUUID();
  await run('DELETE FROM chats');
  if (backend === 'postgres') {
    await run('ALTER TABLE chats ALTER COLUMN user_id TYPE uuid USING user_id::uuid');
    await run(
      'ALTER TABLE chats ADD CONSTRAINT chats_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL',
    );
  } else {
    await run('PRAGMA foreign_keys = OFF');
    await run(`DROP TABLE chats;
      CREATE TABLE chats (id TEXT PRIMARY KEY, external_id TEXT,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL, title TEXT NOT NULL,
        created_at INTEGER NOT NULL, sources TEXT DEFAULT '[]', files TEXT DEFAULT '[]',
        mcp_server_ids TEXT DEFAULT '[]', tenant_id TEXT NOT NULL DEFAULT 'default')`);
    await run('PRAGMA foreign_keys = ON');
  }
  const now = backend === 'postgres' ? 'now()' : '0';
  await run(
    `INSERT INTO users (id, created_at, updated_at) VALUES ('${owner}', ${now}, ${now})`,
  );
  await run(
    `INSERT INTO chats (id, user_id, title, created_at) VALUES ('${chat}', '${owner}', 'old', ${now})`,
  );
  await run(
    `INSERT INTO messages (id, external_id, chat_id, backend_id, query, created_at)
     VALUES ('${crypto.randomUUID()}', 'm', '${chat}', 'b', 'q', ${now})`,
  );
  await run("DELETE FROM ran_migrations WHERE id = 'af_rsch_0021_chats_owner_text'");

  for (let pass = 0; pass < 2; pass += 1) {
    resetMigrationsState();
    await runMigrations();
    assert.deepEqual(await all('SELECT id, user_id FROM chats'), [{ id: chat, user_id: owner }]);
    assert.equal((await all('SELECT chat_id FROM messages')).length, 1);
  }
  const { dbRepo } = await import('../src/lib/db/repository');
  const next = crypto.randomUUID();
  await dbRepo.ensureChatExists({
    id: next,
    userId: 'env:admin',
    tenantId: 'default',
    title: 'after upgrade',
    createdAt: new Date().toISOString(),
    sources: [],
    files: [],
  });
  assert.equal((await dbRepo.findChatById(next))?.userId, 'env:admin');
}

test('SQLite: a local user can save a research job', async () => {
  await openBackend('sqlite');
  await assertResearchJobSaved();
});

test('PostgreSQL: a local user can save a research job', { skip: !pgUrl }, async () => {
  await openBackend('postgres');
  await assertResearchJobSaved();
});

test('SQLite: the migration keeps chats and owners, and can run twice', async () => {
  await assertUpgradeKeepsChats('sqlite');
});

test('PostgreSQL: the migration keeps chats and owners, and can run twice', { skip: !pgUrl }, async () => {
  await assertUpgradeKeepsChats('postgres');
});

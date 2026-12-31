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
  assert.equal((await dbRepo.findChatById(id, subject, 'default'))?.userId, subject);
  assert.deepEqual(await owners(id), [{ user_id: null, owner_subject: subject }]);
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

async function rawDb() {
  const { getCoreDbClient, getPgPool } = await import('../src/lib/db/client');
  const client = getCoreDbClient();
  const pg = client.backend === 'postgres';
  return {
    pg,
    run: async (statement: string) => {
      if (client.backend === 'postgres') await getPgPool().query(statement);
      else client.sqlite.exec(statement);
    },
    all: async (statement: string): Promise<unknown[]> =>
      client.backend === 'postgres'
        ? (await getPgPool().query(statement)).rows
        : client.sqlite.prepare(statement).all(),
  };
}

const owners = async (id: string) =>
  (await rawDb()).all(`SELECT user_id, owner_subject FROM chats WHERE id = '${id}'`);

async function saveChat(userId: string): Promise<string> {
  const { dbRepo } = await import('../src/lib/db/repository');
  const id = crypto.randomUUID();
  await dbRepo.ensureChatExists({
    id,
    userId,
    tenantId: 'default',
    title: 'chat',
    createdAt: new Date().toISOString(),
    sources: [],
    files: [],
  });
  return id;
}

/** Upgrade from the schema without `owner_subject`, run twice and after a lost ledger. */
async function assertOwnerColumns(backend: 'sqlite' | 'postgres') {
  await openBackend(backend);
  const { resetMigrationsState, runMigrations } = await import('../src/lib/db/migrate');
  const { dbRepo } = await import('../src/lib/db/repository');
  const db = await rawDb();
  const { id: oidc } = await dbRepo.upsertOidcUser({
    oidcSub: crypto.randomUUID(),
    issuer: 'https://issuer.example',
    username: 'oidc',
    groups: [],
    role: 'user',
  });
  const migrate = async () => {
    resetMigrationsState();
    await runMigrations();
  };
  const listed = async (subject: string) =>
    (await dbRepo.listChats(subject, 'default')).map((c) => [c.id, c.userId]);

  await db.run('DELETE FROM chats');
  await db.run(
    db.pg ? 'DROP TRIGGER users_clear_chat_owner ON users' : 'DROP TRIGGER users_clear_chat_owner',
  );
  await db.run('ALTER TABLE chats DROP COLUMN owner_subject');
  const old = crypto.randomUUID();
  const now = db.pg ? 'now()' : '0';
  await db.run(
    `INSERT INTO chats (id, user_id, title, created_at) VALUES ('${old}', '${oidc}', 'old', ${now})`,
  );
  await db.run("DELETE FROM ran_migrations WHERE id = 'af_rsch_0021_chats_owner_subject'");
  await migrate();
  await migrate();
  assert.deepEqual(await owners(old), [{ user_id: oidc, owner_subject: oidc }]);

  const local = await saveChat('env:admin');
  assert.deepEqual(await owners(local), [{ user_id: null, owner_subject: 'env:admin' }]);
  const signedIn = await saveChat(oidc);
  assert.deepEqual(await owners(signedIn), [{ user_id: oidc, owner_subject: oidc }]);

  // A rolled-back release writes `user_id` only.
  await db.run(`UPDATE chats SET owner_subject = NULL WHERE id = '${signedIn}'`);
  assert.equal((await dbRepo.findChatById(signedIn, oidc, 'default'))?.userId, oidc);
  assert.equal((await listed(oidc)).length, 2);
  assert.equal(await dbRepo.findChatById(signedIn, 'env:admin', 'default'), null);
  assert.deepEqual(await listed('env:admin'), [[local, 'env:admin']]);

  // Both chats steps can run again over the upgraded table.
  await db.run(
    "DELETE FROM ran_migrations WHERE id IN ('af_rsch_0007_chats_rules', 'af_rsch_0021_chats_owner_subject')",
  );
  await migrate();
  assert.deepEqual(await owners(local), [{ user_id: null, owner_subject: 'env:admin' }]);

  await db.run(`DELETE FROM users WHERE id = '${oidc}'`);
  for (const id of [old, signedIn]) {
    assert.deepEqual(await owners(id), [{ user_id: null, owner_subject: null }]);
  }
  assert.deepEqual(await listed(oidc), []);
  assert.deepEqual(await owners(local), [{ user_id: null, owner_subject: 'env:admin' }]);
}

test('SQLite: a local user can save a research job', async () => {
  await openBackend('sqlite');
  await assertResearchJobSaved();
});

test('PostgreSQL: a local user can save a research job', { skip: !pgUrl }, async () => {
  await openBackend('postgres');
  await assertResearchJobSaved();
});

test('SQLite: chat owner columns through upgrade, rollback rows and user deletion', async () => {
  await assertOwnerColumns('sqlite');
});

test('PostgreSQL: chat owner columns through upgrade, rollback rows and user deletion', { skip: !pgUrl }, async () => {
  await assertOwnerColumns('postgres');
});

import { afterAll, test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { hashPassword } from '@agent-fabric/core/auth';
import { and, desc } from 'drizzle-orm';

// Task 4c02340e: a local sign-in subject has no `users` row, and its chats must
// still be saved with that subject as the owner.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-chat-local-'));
const adminUrl = process.env.TEST_POSTGRES_URL;
const pgName = `chat_local_${path.basename(tmpDir).slice(-6).toLowerCase()}`;
let admin: Client | undefined;
let pgUrl: string | undefined;
process.env.DATA_DIR = tmpDir;
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.LOCAL_ADMIN_USERNAME = 'admin';
delete process.env.OIDC_ENABLED;

afterAll(async () => {
  const { closeDbConnections } = await import('../src/lib/db/client');
  await closeDbConnections();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS ${pgName} WITH (FORCE)`);
    await admin.end();
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** A database of its own on the server of TEST_POSTGRES_URL. */
async function ownDatabase(): Promise<string> {
  if (!pgUrl) {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${pgName}`);
    const url = new URL(adminUrl!);
    url.pathname = `/${pgName}`;
    pgUrl = url.href;
  }
  return pgUrl;
}

async function openBackend(backend: 'sqlite' | 'postgres') {
  process.env.DB_BACKEND = backend;
  if (backend === 'postgres') {
    process.env.DATABASE_URL = await ownDatabase();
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

test('PostgreSQL: the environment administrator can save a chat', { skip: !adminUrl }, async () => {
  await openBackend('postgres');
  await assertChatSaved('env');
});

test('PostgreSQL: a database local user can save a chat', { skip: !adminUrl }, async () => {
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
  // SQLite does not drop a column that an index names.
  await db.run('DROP INDEX IF EXISTS chats_owner_idx');
  await db.run('ALTER TABLE chats DROP COLUMN owner_subject');
  const old = crypto.randomUUID();
  const now = db.pg ? 'now()' : '0';
  await db.run(
    `INSERT INTO chats (id, user_id, title, created_at) VALUES ('${old}', '${oidc}', 'old', ${now})`,
  );
  await db.run(
    "DELETE FROM ran_migrations WHERE id IN ('af_rsch_0021_chats_owner_subject', 'af_rsch_0022_chats_owner_idx')",
  );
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

test('PostgreSQL: a local user can save a research job', { skip: !adminUrl }, async () => {
  await openBackend('postgres');
  await assertResearchJobSaved();
});

test('SQLite: chat owner columns through upgrade, rollback rows and user deletion', async () => {
  await assertOwnerColumns('sqlite');
});

test('PostgreSQL: chat owner columns through upgrade, rollback rows and user deletion', { skip: !adminUrl }, async () => {
  await assertOwnerColumns('postgres');
});

/** The plan of the owner filter as `listChats` builds it, over many owners. */
async function ownerFilterPlan(backend: 'sqlite' | 'postgres'): Promise<string> {
  await openBackend(backend);
  const { dbRepo } = await import('../src/lib/db/repository');
  const { getPgDb, getPgPool, getSqliteDb, getCoreDbClient } = await import('../src/lib/db/client');
  const { chats } = await import('../src/lib/db/schema.sqlite');
  const { chatsPg } = await import('../src/lib/db/schema.pg');
  const conditions = dbRepo.chatScope('env:admin', 'default');
  assert.ok(conditions !== 'none');
  const db = await rawDb();
  const numbers = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)';
  const id = db.pg ? 'gen_random_uuid()' : "'plan-' || i";
  const now = db.pg ? 'now()' : '0';
  await db.run(
    `INSERT INTO chats (id, owner_subject, title, created_at) ${numbers} SELECT ${id}, 'plan-' || i, 'plan', ${now} FROM n`,
  );
  await db.run('ANALYZE');
  try {
    if (backend === 'postgres') {
      const query = getPgDb()
        .select()
        .from(chatsPg)
        .where(and(...conditions))
        .orderBy(desc(chatsPg.createdAt))
        .toSQL();
      const { rows } = await getPgPool().query(`EXPLAIN ${query.sql}`, query.params);
      return rows.map((r) => r['QUERY PLAN']).join('\n');
    }
    const query = getSqliteDb()
      .select()
      .from(chats)
      .where(and(...conditions))
      .orderBy(desc(chats.createdAt))
      .toSQL();
    const client = getCoreDbClient();
    assert.ok(client.backend === 'sqlite');
    const rows = client.sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params);
    return (rows as Array<{ detail: string }>).map((r) => r.detail).join('\n');
  } finally {
    await db.run("DELETE FROM chats WHERE title = 'plan'");
  }
}

test('SQLite: the chat owner filter uses an index', async () => {
  assert.match(await ownerFilterPlan('sqlite'), /chats_owner_idx/);
});

test('PostgreSQL: the chat owner filter uses an index', { skip: !adminUrl }, async () => {
  assert.match(await ownerFilterPlan('postgres'), /chats_owner_idx/);
});

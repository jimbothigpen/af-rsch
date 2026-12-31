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

async function useBackend(backend: 'sqlite' | 'postgres') {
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
  await useBackend('sqlite');
  await assertChatSaved('env');
});

test('SQLite: a database local user can save a chat', async () => {
  await useBackend('sqlite');
  await assertChatSaved('db');
});

test('PostgreSQL: the environment administrator can save a chat', { skip: !pgUrl }, async () => {
  await useBackend('postgres');
  await assertChatSaved('env');
});

test('PostgreSQL: a database local user can save a chat', { skip: !pgUrl }, async () => {
  await useBackend('postgres');
  await assertChatSaved('db');
});

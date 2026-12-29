import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections, getSqliteDb } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { dbRepo, ALL_CHATS } from '../src/lib/db/repository';
import { users } from '../src/lib/db/schema.sqlite';

async function seedUser(id: string) {
  await getSqliteDb()
    .insert(users)
    .values({
      id,
      username: id,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
}

test('H4: listChats with null userId returns empty array', async () => {
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'af-rsch-h4-test-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();

  try {
    await runMigrations();
    await seedUser('user-a');
    await seedUser('user-b');

    // Seed chats owned by a real user
    await dbRepo.ensureChatExists({
      id: 'h4-chat-a',
      userId: 'user-a',
      title: 'Chat A',
      createdAt: '2026-12-01T00:00:00.000Z',
      sources: ['web'],
      files: [],
    });
    await dbRepo.ensureChatExists({
      id: 'h4-chat-b',
      userId: 'user-b',
      title: 'Chat B',
      createdAt: '2026-12-02T00:00:00.000Z',
      sources: ['web'],
      files: [],
    });

    // null/undefined userId → no rows (H4 fix: userId-less actor)
    assert.deepEqual(await dbRepo.listChats(null), []);
    assert.deepEqual(await dbRepo.listChats(undefined), []);
    // tenantId without a userId still yields no rows
    assert.deepEqual(await dbRepo.listChats(null, 'default'), []);
    // valid userId returns only that user's chats
    const aChats = await dbRepo.listChats('user-a');
    assert.equal(aChats.length, 1);
    assert.ok(aChats[0]);
    assert.equal(aChats[0].id, 'h4-chat-a');
    // explicit ALL_CHATS keeps the tenant-wide view for auth-disabled mode
    assert.equal((await dbRepo.listChats(ALL_CHATS, 'default')).length, 2);
    assert.deepEqual(await dbRepo.listChats(ALL_CHATS, 'other'), []);
  } finally {
    await closeDbConnections();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    delete process.env.DB_BACKEND;
    getBootstrapConfig(true);
    resetMigrationsState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('H4: findChatById with null/undefined userId returns null', async () => {
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'af-rsch-h4-test-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();

  try {
    await runMigrations();
    await seedUser('user-a');

    await dbRepo.ensureChatExists({
      id: 'h4-find-a',
      userId: 'user-a',
      title: 'Find A',
      createdAt: '2026-12-01T00:00:00.000Z',
      sources: ['web'],
      files: [],
    });

    // null userId → null
    assert.equal(await dbRepo.findChatById('h4-find-a', null), null);
    // undefined userId → null
    assert.equal(await dbRepo.findChatById('h4-find-a', undefined), null);
    // with tenantId, still null
    assert.equal(await dbRepo.findChatById('h4-find-a', null, 'tenant-a'), null);
    // valid userId + matching tenant returns the chat
    const found = await dbRepo.findChatById('h4-find-a', 'user-a', 'default');
    assert.equal(found?.id, 'h4-find-a');
    // valid userId but wrong tenant → null
    assert.equal(await dbRepo.findChatById('h4-find-a', 'user-a', 'tenant-x'), null);
    // explicit ALL_CHATS: tenant-scoped view without a userId
    assert.equal((await dbRepo.findChatById('h4-find-a', ALL_CHATS, 'default'))?.id, 'h4-find-a');
    assert.equal(await dbRepo.findChatById('h4-find-a', ALL_CHATS, 'tenant-x'), null);
    assert.equal(await dbRepo.findChatById('h4-find-a', ALL_CHATS), null);
  } finally {
    await closeDbConnections();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    delete process.env.DB_BACKEND;
    getBootstrapConfig(true);
    resetMigrationsState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('H4: deleteChatWithMessages with null userId returns false', async () => {
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'af-rsch-h4-test-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();

  try {
    await runMigrations();
    await seedUser('user-a');

    await dbRepo.ensureChatExists({
      id: 'h4-del-a',
      userId: 'user-a',
      title: 'Delete A',
      createdAt: '2026-12-01T00:00:00.000Z',
      sources: ['web'],
      files: [],
    });

    // null userId → false (deny)
    assert.equal(await dbRepo.deleteChatWithMessages('h4-del-a', null), false);
    // undefined userId → false (deny)
    assert.equal(await dbRepo.deleteChatWithMessages('h4-del-a', undefined), false);
    // wrong user → false (deny)
    assert.equal(await dbRepo.deleteChatWithMessages('h4-del-a', 'user-b'), false);
    // valid userId → true
    assert.equal(await dbRepo.deleteChatWithMessages('h4-del-a', 'user-a'), true);
    assert.equal(await dbRepo.findChatById('h4-del-a', 'user-a'), null);
  } finally {
    await closeDbConnections();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    delete process.env.DB_BACKEND;
    getBootstrapConfig(true);
    resetMigrationsState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('H4: listChats filters by tenantId when provided', async () => {
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'af-rsch-h4-test-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();

  try {
    await runMigrations();
    await seedUser('user-x');

    // All chats created without a tenant retain the normalized default tenant.
    await dbRepo.ensureChatExists({
      id: 'h4-ten-a',
      userId: 'user-x',
      title: 'Tenant Chat',
      createdAt: '2026-12-01T00:00:00.000Z',
      sources: ['web'],
      files: [],
    });

    // tenantId='default' (matches the DB default) returns the chat
    const defaultChats = await dbRepo.listChats('user-x', 'default');
    assert.equal(defaultChats.length, 1);
    assert.ok(defaultChats[0]);
    assert.equal(defaultChats[0].id, 'h4-ten-a');

    // tenantId='other' does not match → []
    const otherChats = await dbRepo.listChats('user-x', 'other');
    assert.deepEqual(otherChats, []);
  } finally {
    await closeDbConnections();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    delete process.env.DB_BACKEND;
    getBootstrapConfig(true);
    resetMigrationsState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

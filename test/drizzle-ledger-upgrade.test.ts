import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';

/** A SQLite database made by main (ea6b0a6f), with `drizzle_migrations` filled. */
const MAIN_DUMP = path.join(process.cwd(), 'test/fixtures/main-ea6b0a6f.sql');
const DRIZZLE_IDS = ['0000', '0001', '0002'].map((n) => `af_rsch_schema_drizzle_${n}`);

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-ledger-'));
  fs.mkdirSync(path.join(dir, 'data'));
  return dir;
}

function withDb<T>(dir: string, fn: (db: InstanceType<typeof Database>) => T): T {
  const db = new Database(path.join(dir, 'data', 'db.sqlite'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** One server start in its own process; returns what it logged. */
async function start(dir: string, env: Record<string, string> = { DATA_DIR: dir }) {
  const script = path.join(dir, 'migrate.cts');
  fs.writeFileSync(
    script,
    `(async () => {
      const { runMigrations } = require(${JSON.stringify(path.join(process.cwd(), 'src/lib/db/migrate'))});
      await runMigrations();
      process.exit(0);
    })().catch((err) => { console.error(err); process.exit(1); });`,
  );
  const out = await promisify(execFile)(process.execPath, ['--import', 'tsx', script], {
    env: {
      PATH: process.env.PATH!,
      HOME: process.env.HOME!,
      NODE_ENV: 'test',
      AUTH_MODE: 'open-dev',
      DB_BACKEND: 'sqlite',
      APP_ENCRYPTION_KEY: 'drizzle-ledger-test-key-0123456789abcdef',
      ...env,
    },
  });
  return out.stdout + out.stderr;
}

const snapshot = (dir: string) =>
  withDb(dir, (db) => {
    const all = (sql: string) => db.prepare(sql).all();
    return {
      chats: all('SELECT * FROM chats'),
      messages: all('SELECT * FROM messages'),
      collections: all('SELECT * FROM research_collections'),
      ledger: all('SELECT * FROM drizzle_migrations ORDER BY id'),
    };
  });

const ran = (dir: string) =>
  withDb(dir, (db) =>
    (db.prepare('SELECT id FROM ran_migrations ORDER BY id').all() as { id: string }[]).map((r) => r.id),
  );

for (const [title, onlyOldLedger] of [
  ['a database of main', false],
  // Only `drizzle_migrations` says that the files ran.
  ['a database whose files only drizzle_migrations records', true],
] as const) {
  test(`SQLite: ${title} upgrades without running a file again or losing data`, async () => {
    const dir = tempDir();
    try {
      withDb(dir, (db) => {
        // The dump creates tables before the ones they reference.
        db.pragma('foreign_keys = OFF');
        db.exec(fs.readFileSync(MAIN_DUMP, 'utf8'));
        if (onlyOldLedger) db.exec(`DELETE FROM ran_migrations WHERE id LIKE 'af_rsch_schema_drizzle_%'`);
      });
      const before = snapshot(dir);
      assert.equal(before.ledger.length, 3);
      assert.equal(before.messages.length, 1);

      for (let i = 0; i < 2; i++) {
        assert.doesNotMatch(await start(dir), /Applied migration/);
        // The upgrade adds `chats.owner_subject`; this chat has no owner.
        assert.deepEqual(snapshot(dir), {
          ...before,
          chats: before.chats.map((chat) => ({ ...(chat as object), owner_subject: null })),
        });
        const ids = ran(dir);
        for (const id of DRIZZLE_IDS) assert.ok(ids.includes(id), `${id} is not recorded`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('SQLite: a new database records the files in ran_migrations only', async () => {
  const dir = tempDir();
  try {
    await start(dir);
    const ids = ran(dir);
    for (const id of DRIZZLE_IDS) assert.ok(ids.includes(id), `${id} is not recorded`);
    assert.deepEqual(
      withDb(dir, (db) => db.prepare("SELECT name FROM sqlite_master WHERE name = 'drizzle_migrations'").all()),
      [],
    );
    assert.doesNotMatch(await start(dir), /Applied migration/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite: DATA_DIR_FILE names the directory whose drizzle files run', async () => {
  const dir = tempDir();
  try {
    fs.cpSync(path.join(process.cwd(), 'drizzle'), path.join(dir, 'drizzle'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'drizzle', '0003_marker.sql'), 'CREATE TABLE data_dir_marker (id integer);');
    const dirFile = path.join(dir, 'data-dir');
    fs.writeFileSync(dirFile, `${dir}\n`);
    await start(dir, { DATA_DIR_FILE: dirFile });
    assert.ok(ran(dir).includes('af_rsch_schema_drizzle_0003'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

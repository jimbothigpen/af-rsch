import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { Client } from 'pg';

import {
  buildPostgresConnectionString,
  getBootstrapConfig,
  getRedactedBootstrapConfig,
  saveBootstrapConfig,
} from '../src/lib/config/bootstrap';
import {
  decryptString,
  encryptString,
  isEncryptedValue,
  REDACTED_SECRET,
} from '../src/lib/config/secrets';
import { parseSentinelHosts } from '../src/lib/cache/redis';
import {
  acquireDistributedLock,
  cacheGetOrSet,
  checkRateLimit,
} from '../src/lib/cache';
import { LocalStorageProvider } from '../src/lib/storage';
import net from 'node:net';
import { createDbClient } from '@agent-fabric/core/db';
import * as dbClient from '../src/lib/db/client';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations, runSteps, StepUnavailable } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';

const BOOTSTRAP_TEST_KEY = 'phase1-bootstrap-test-key-0123456789abcdef';

/** Every password a bootstrap.json can carry, alone or inside a URL. */
const CLEAR = {
  pg: 'clear-pg-password',
  pgUrl: 'clear-pg-url-password',
  pgRead: 'clear-pg-read-password',
  redis: 'clear-redis-password',
  redisUrl: 'clear-redis-url-password',
  sentinel: 'clear-sentinel-password',
  s3: 'clear-s3-secret-key',
};

const SECRET_SETTINGS = {
  postgres: {
    password: CLEAR.pg,
    url: `postgresql://af:${CLEAR.pgUrl}@db.example:5432/af`,
    readUrl: `postgresql://db-ro.example:5432/af?password=${CLEAR.pgRead}`,
  },
  redis: {
    password: CLEAR.redis,
    url: `redis://:${CLEAR.redisUrl}@redis.example:6379/0`,
    sentinelPassword: CLEAR.sentinel,
  },
  s3: { secretKey: CLEAR.s3 },
};

/** Fresh DATA_DIR with no infrastructure env but the given one. */
function withBootstrapDir(
  vars: Record<string, string>,
  fn: (file: string) => void,
): void {
  const saved = { ...process.env };
  const clear = () => {
    for (const key of Object.keys(process.env)) {
      if (/^(DATA_DIR|APP_ENCRYPTION_KEY|INFRA_CONFIG_LOCKED|DB_BACKEND|DATABASE_|REDIS_|S3_)/.test(key)) {
        delete process.env[key];
      }
    }
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-bootstrap-crypt-'));
  clear();
  Object.assign(process.env, { DATA_DIR: dir }, vars);
  try {
    fn(path.join(dir, 'data', 'bootstrap.json'));
  } finally {
    clear();
    Object.assign(process.env, saved);
    getBootstrapConfig(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeClearFile(file: string, saved: object = SECRET_SETTINGS): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(saved));
}

function assertNoClearSecret(file: string): void {
  const text = fs.readFileSync(file, 'utf8');
  for (const secret of Object.values(CLEAR)) {
    assert.ok(!text.includes(secret), `bootstrap.json holds ${secret} in clear text`);
  }
}

function assertSecretsReadBack(): void {
  const cfg = getBootstrapConfig(true);
  assert.equal(cfg.postgres.password, CLEAR.pg);
  assert.equal(cfg.postgres.url, SECRET_SETTINGS.postgres.url);
  assert.equal(cfg.postgres.readUrl, SECRET_SETTINGS.postgres.readUrl);
  assert.equal(cfg.redis.password, CLEAR.redis);
  assert.equal(cfg.redis.url, SECRET_SETTINGS.redis.url);
  assert.equal(cfg.redis.sentinelPassword, CLEAR.sentinel);
  assert.equal(cfg.s3.secretKey, CLEAR.s3);
}

test('a saved bootstrap.json holds no clear secret and reads back decrypted', () => {
  withBootstrapDir({ APP_ENCRYPTION_KEY: BOOTSTRAP_TEST_KEY }, (file) => {
    saveBootstrapConfig(SECRET_SETTINGS as Parameters<typeof saveBootstrapConfig>[0]);
    assertNoClearSecret(file);
    assert.match(JSON.parse(fs.readFileSync(file, 'utf8')).postgres.password, /^enc:v1:/);
    assertSecretsReadBack();
  });
});

test('an old clear-text bootstrap.json is read and written back encrypted', () => {
  withBootstrapDir({ APP_ENCRYPTION_KEY: BOOTSTRAP_TEST_KEY }, (file) => {
    writeClearFile(file, { ...SECRET_SETTINGS, version: 1, extra: 'kept' });
    assertSecretsReadBack();
    assertNoClearSecret(file);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(written.extra, 'kept', 'only the secret fields are rewritten');
    assert.equal(written.postgres.host, undefined, 'env seeds are not added');
    const once = fs.readFileSync(file, 'utf8');
    assertSecretsReadBack();
    assert.equal(fs.readFileSync(file, 'utf8'), once, 'converted only once');
  });
});

test('INFRA_CONFIG_LOCKED ignores an old file but still converts it', () => {
  withBootstrapDir(
    { APP_ENCRYPTION_KEY: BOOTSTRAP_TEST_KEY, INFRA_CONFIG_LOCKED: 'true' },
    (file) => {
      writeClearFile(file);
      assert.equal(getBootstrapConfig(true).postgres.password, '');
      assertNoClearSecret(file);
    },
  );
});

test('without an encryption key saving a secret is refused and nothing is written', () => {
  withBootstrapDir({}, (file) => {
    assert.throws(
      () => saveBootstrapConfig({ postgres: { password: CLEAR.pg } } as Parameters<typeof saveBootstrapConfig>[0]),
      /APP_ENCRYPTION_KEY \(or APP_ENCRYPTION_KEY_FILE\) is required/,
    );
    assert.equal(fs.existsSync(file), false);
    assert.equal(getBootstrapConfig().postgres.password, '');
    saveBootstrapConfig({ postgres: { host: 'db.example' } } as Parameters<typeof saveBootstrapConfig>[0]);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).postgres.host, 'db.example');
  });
});

test('without an encryption key an old clear-text file still loads and is left alone', () => {
  withBootstrapDir({}, (file) => {
    writeClearFile(file);
    assertSecretsReadBack();
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(SECRET_SETTINGS));
  });
});

test('an encrypted file without the right key fails instead of dropping secrets', () => {
  withBootstrapDir({ APP_ENCRYPTION_KEY: BOOTSTRAP_TEST_KEY }, (file) => {
    saveBootstrapConfig(SECRET_SETTINGS as Parameters<typeof saveBootstrapConfig>[0]);
    const written = fs.readFileSync(file, 'utf8');
    process.env.APP_ENCRYPTION_KEY = 'another-key-0123456789abcdef0123456789';
    assert.throws(() => getBootstrapConfig(true), /cannot decrypt.*APP_ENCRYPTION_KEY/i);
    delete process.env.APP_ENCRYPTION_KEY;
    assert.throws(() => getBootstrapConfig(true), /cannot decrypt.*APP_ENCRYPTION_KEY/i);
    assert.equal(fs.readFileSync(file, 'utf8'), written);
  });
});

test('AES-256-GCM crypto encrypts and decrypts strings', () => {
  const key = 'test-encryption-key-32-chars-long!!';
  const enc = encryptString('my-super-secret', key);
  assert.ok(isEncryptedValue(enc));
  assert.notEqual(enc, 'my-super-secret');
  assert.equal(decryptString(enc, key), 'my-super-secret');
});

test('bootstrap config seeds from env, redacts secrets, and preserves secrets on save', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-bootstrap-test-'));
  const prevDataDir = process.env.DATA_DIR;
  const prevKey = process.env.APP_ENCRYPTION_KEY;
  process.env.APP_ENCRYPTION_KEY = BOOTSTRAP_TEST_KEY;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.DB_PASSWORD = 'pg-secret-password';

  try {
    const cfg = getBootstrapConfig(true);
    assert.equal(cfg.dbBackend, 'sqlite');
    assert.equal(cfg.postgres.password, 'pg-secret-password');

    const redacted = getRedactedBootstrapConfig();
    assert.equal(redacted.postgres.password, REDACTED_SECRET);

    // Save with untouched redacted password — original password must remain intact
    const saved = saveBootstrapConfig({
      postgres: {
        ...redacted.postgres,
        host: 'postgres.example.com',
        port: 5000,
      },
    });
    assert.equal(saved.postgres.host, 'postgres.example.com');
    assert.equal(saved.postgres.port, 5000);
    assert.equal(saved.postgres.password, 'pg-secret-password');

    const connStr = buildPostgresConnectionString(saved.postgres);
    assert.ok(
      connStr.includes('postgres.example.com:5000/af_rsch'),
      `Unexpected conn string: ${connStr}`,
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    delete process.env.DB_BACKEND;
    delete process.env.DB_PASSWORD;
    if (prevKey === undefined) delete process.env.APP_ENCRYPTION_KEY;
    else process.env.APP_ENCRYPTION_KEY = prevKey;
    getBootstrapConfig(true);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('bootstrap config reads core DB_* names (DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, DB_SSL, DB_POOL_MAX)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-db-env-test-'));
  const keys = [
    'DATA_DIR',
    'DB_BACKEND',
    'DATABASE_URL',
    'DB_HOST',
    'DB_PORT',
    'DB_NAME',
    'DB_USER',
    'DB_PASSWORD',
    'DB_SSL',
    'DB_POOL_MAX',
  ];
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) saved[k] = process.env[k];

  process.env.DATA_DIR = tmpDir;
  delete process.env.DB_BACKEND;
  delete process.env.DATABASE_URL;
  process.env.DB_HOST = 'db.example.test';
  process.env.DB_PORT = '5433';
  process.env.DB_NAME = 'core_db';
  process.env.DB_USER = 'core_user';
  process.env.DB_PASSWORD = 'core_password';
  process.env.DB_SSL = 'verify-full';
  process.env.DB_POOL_MAX = '25';

  try {
    const cfg = getBootstrapConfig(true);
    assert.equal(cfg.dbBackend, 'postgres');
    assert.equal(cfg.postgres.host, 'db.example.test');
    assert.equal(cfg.postgres.port, 5433);
    assert.equal(cfg.postgres.database, 'core_db');
    assert.equal(cfg.postgres.user, 'core_user');
    assert.equal(cfg.postgres.password, 'core_password');
    assert.equal(cfg.postgres.sslMode, 'verify-full');
    assert.equal(cfg.postgres.poolMax, 25);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    getBootstrapConfig(true);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseSentinelHosts parses host:port pairs cleanly', () => {
  const parsed = parseSentinelHosts(
    'redis0.example.com:26379, redis1.example.com:26380, redis2.example.com',
  );
  assert.deepEqual(parsed, [
    { host: 'redis0.example.com', port: 26379 },
    { host: 'redis1.example.com', port: 26380 },
    { host: 'redis2.example.com', port: 26379 },
  ]);
});

test('fail-open cache, rate limit, and distributed lock work when Redis is disabled (memory mode)', async () => {
  process.env.REDIS_BACKEND = 'memory';
  getBootstrapConfig(true);
  try {
    let calls = 0;
    const val = await cacheGetOrSet('test-key', 60, async () => {
      calls++;
      return { ok: true };
    });
    assert.deepEqual(val, { ok: true });
    assert.equal(calls, 1);

    const rl = await checkRateLimit('user-1', 10, 60);
    assert.equal(rl.allowed, true);

    const unlock = await acquireDistributedLock('test-lock', 5000);
    assert.ok(unlock !== null);
    await unlock!();
  } finally {
    delete process.env.REDIS_BACKEND;
    getBootstrapConfig(true);
  }
});

test('LocalStorageProvider stores, reads, deletes, and passes health check', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-blob-test-'));
  try {
    const store = new LocalStorageProvider(tmpDir);
    await store.putObject('uploads/u1/doc.txt', Buffer.from('hello af-rsch'));
    const read = await store.getObject('uploads/u1/doc.txt');
    assert.equal(read?.toString('utf8'), 'hello af-rsch');

    const health = await store.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.backend, 'local');

    await store.deleteObject('uploads/u1/doc.txt');
    assert.equal(await store.getObject('uploads/u1/doc.txt'), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dbRepo SQLite migrations, chats/messages ordering, and uploads work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-db-test-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();

  try {
    await runMigrations();

    await dbRepo.ensureChatExists({
      id: 'chat-1',
      title: 'First chat',
      createdAt: '2026-12-01T10:00:00.000Z',
      sources: ['web'],
      files: [],
    });
    await dbRepo.ensureChatExists({
      id: 'chat-2',
      title: 'Second chat',
      createdAt: '2026-12-02T10:00:00.000Z',
      sources: ['web'],
      files: [],
    });

    const chatList = await dbRepo.listChats();
    assert.equal(chatList.length, 2);
    assert.ok(chatList[0]);
    assert.equal(chatList[0].id, 'chat-2');
    assert.ok(chatList[1]);
    assert.equal(chatList[1].id, 'chat-1');

    await dbRepo.upsertMessageAnswering({
      chatId: 'chat-1',
      messageId: 'm1',
      backendId: 'b1',
      query: 'first question',
    });
    await dbRepo.upsertMessageAnswering({
      chatId: 'chat-1',
      messageId: 'm2',
      backendId: 'b2',
      query: 'second question',
    });
    await dbRepo.updateMessageResult({
      chatId: 'chat-1',
      messageId: 'm1',
      status: 'completed',
      responseBlocks: [{ id: 'blk-1', type: 'text', data: 'answer 1' }],
    });

    const msgs = await dbRepo.listMessagesByChatId('chat-1');
    assert.equal(msgs.length, 2);
    assert.ok(msgs[0]);
    assert.equal(msgs[0].messageId, 'm1');
    assert.equal(msgs[0].status, 'completed');
    assert.ok(msgs[1]);
    assert.equal(msgs[1].messageId, 'm2');
    assert.equal(msgs[0].agenticDigest, null);
    assert.equal(await dbRepo.findMessageById('chat-2', 'm1'), null);
    await dbRepo.updateMessageAgenticDigest('chat-1', 'm1', 'Digest [1]');
    assert.equal(
      (await dbRepo.findMessageById('chat-1', 'm1'))?.agenticDigest,
      'Digest [1]',
    );
    assert.equal(
      (await dbRepo.listMessagesByChatId('chat-1'))[0]?.agenticDigest,
      'Digest [1]',
    );
    await dbRepo.createResearchJob({
      id: 'job-1',
      chatId: 'chat-1',
      messageId: 'm1',
      status: 'completed',
      effort: 'deep',
      query: 'first question',
      configJson: {},
      sourceRegistryJson: [],
      createdAt: new Date().toISOString(),
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const digestUpdateStartedAt = Date.now();
    await dbRepo.updateResearchJobAgenticDigest('job-1', 'Deep digest');
    const updatedJob = await dbRepo.getResearchJob('job-1');
    assert.equal(updatedJob?.agenticDigest, 'Deep digest');
    assert.ok(updatedJob);
    assert.ok(Date.parse(updatedJob.updatedAt) >= digestUpdateStartedAt);
    assert.ok(Date.parse(updatedJob.updatedAt) <= Date.now());
    assert.equal(
      (await dbRepo.listResearchJobsByChat('chat-1'))[0]?.updatedAt,
      updatedJob.updatedAt,
    );
    assert.equal(
      (await dbRepo.listResearchJobsByChat('chat-1'))[0]?.agenticDigest,
      'Deep digest',
    );
    resetMigrationsState();
    await runMigrations();
    assert.equal(
      (await dbRepo.findMessageById('chat-1', 'm1'))?.agenticDigest,
      'Digest [1]',
    );
    await dbRepo.upsertMessageAnswering({
      chatId: 'chat-1',
      messageId: 'm1',
      backendId: 'b1-rewrite',
      query: 'first question',
    });
    const rewrittenMessage = await dbRepo.findMessageById('chat-1', 'm1');
    assert.ok(rewrittenMessage);
    assert.equal(rewrittenMessage.agenticDigest, null);
    assert.equal(rewrittenMessage.status, 'answering');
    assert.equal(rewrittenMessage.backendId, 'b1-rewrite');
    assert.deepEqual(rewrittenMessage.responseBlocks, []);
    const rewrittenMessages = await dbRepo.listMessagesByChatId('chat-1');
    assert.equal(rewrittenMessages.length, 1);
    assert.ok(rewrittenMessages[0]);
    assert.equal(rewrittenMessages[0].agenticDigest, null);
    assert.equal(await dbRepo.findMessageById('chat-1', 'm2'), null);


    // uploads persistence
    await dbRepo.createUploadFile({
      id: 'file-1',
      name: 'spec.txt',
      mimeType: 'text/plain',
      sizeBytes: 100,
      s3Key: 'uploads/default/file-1.txt',
      createdAt: new Date().toISOString(),
    });
    await dbRepo.insertUploadChunks([
      { fileId: 'file-1', chunkIndex: 0, content: 'chunk zero', embedding: [0.1, 0.2, 0.3] },
    ]);
    const chunks = await dbRepo.getUploadChunksByFileIds(['file-1']);
    assert.equal(chunks.length, 1);
    assert.ok(chunks[0]);
    assert.equal(chunks[0].content, 'chunk zero');

    const health = await dbRepo.healthCheck();
    assert.equal(health.ok, true);
    assert.equal(health.backend, 'sqlite');

    const deleted = await dbRepo.deleteChatWithMessages('chat-1');
    assert.equal(deleted, true);
    assert.equal((await dbRepo.listMessagesByChatId('chat-1')).length, 0);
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

// --- runtime settings in app_config (core's documents, encrypted) -----------

const SETTINGS_KEY = 'phase1-settings-test-key-0123456789abcdef';
const OLD = { apiKey: 'old-clear-provider-value', oidc: 'old-clear-oidc-secret' };
const OLD_SETTINGS = {
  version: 1,
  setupComplete: true,
  preferences: { theme: 'light' },
  personalization: {},
  modelProviders: [
    { id: 'p1', name: 'Old', type: 'openai', config: { apiKey: OLD.apiKey }, chatModels: [], embeddingModels: [], hash: 'h1' },
  ],
  search: { searxngURL: '' },
  auth: { oidc: { enabled: false, clientSecret: OLD.oidc } },
};

/** Runs `body` in its own process, as one start of the service. */
function start(env: Record<string, string> & { DATA_DIR: string }, body: string): { oidc?: string; apiKey?: string; status?: number; theme?: string } {
  const script = path.join(env.DATA_DIR, 'start.cts');
  const src = (p: string) => JSON.stringify(path.join(process.cwd(), 'src', p));
  fs.writeFileSync(
    script,
    `(async () => {
      const settings = require(${src('lib/config/index')}).default;
      const route = () => require(${src('app/api/settings/route')});
      const { NextRequest } = require(${JSON.stringify(require.resolve('next/server'))});
      const providerRoutes = () => require(${src('app/api/providers/route')});
const createProvider = async (name, apiKey) => {
const response = await providerRoutes().POST(new NextRequest('http://localhost/api/providers', {
method: 'POST', headers: { 'content-type': 'application/json' },
body: JSON.stringify({ type: 'openai', name, config: { apiKey, baseURL: 'http://127.0.0.1:1/v1' } }),
}));
if (response.status !== 201) throw new Error(await response.text());
return response.json();
};
const post = async (key, value) => {
  const [topKey, ...rest] = key.split('.');
  let doc = value;
  for (let i = rest.length - 1; i >= 0; i--) {
    doc = { [rest[i]]: doc };
  }
  if (rest.length === 0 && (typeof doc !== 'object' || doc === null || Array.isArray(doc))) {
    doc = { value: doc };
  }
  return (await route().PATCH(new NextRequest('http://localhost/api/settings', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', host: 'localhost', origin: 'http://localhost' },
    body: JSON.stringify({ [topKey]: doc }),
  }))).status;
};
      await require(${src('lib/db/migrate')}).runMigrations();
      await settings.hydrateFromDatabase();
      const out = await (async () => { ${body} })();
      process.stdout.write('\\nRESULT ' + JSON.stringify(out ?? null));
      process.exit(0);
    })().catch((err) => { console.error(err); process.exit(1); });`,
  );
  const out = execFileSync(process.execPath, ['--import', 'tsx', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, NODE_ENV: 'test', AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1', APP_ENCRYPTION_KEY: SETTINGS_KEY, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out.slice(out.lastIndexOf('\nRESULT ') + 8));
}

const READ = `return {
  apiKey: settings.providerSettings ? settings.getProviderStore().loadProviders()[0]?.config.apiKey : undefined,
  oidc: settings.getConfig('auth.oidc.clientSecret'),
  theme: settings.getConfig('preferences.theme'),
};`;
const SAVE_MASKED = `const status = await post('auth', { oidc: { enabled: false, clientSecret: '********' } });
  return { status, oidc: settings.getConfig('auth.oidc.clientSecret') };`;
const SAVE_THEME = `const status = await post('preferences.theme', 'dark');
  return { status, theme: settings.getConfig('preferences.theme') };`;

interface SettingsDb {
  env: Record<string, string> & { DATA_DIR: string };
  rows: () => Promise<{ key: string; value: string }[]>;
  exec: (sql: string) => Promise<unknown>;
  query: (sql: string) => Promise<unknown[]>;
  /** The settings table as the release before created it. */
  oldTable: string;
  failWrites: () => Promise<unknown>;
  close: () => Promise<unknown>;
}

async function sqliteSettings(): Promise<SettingsDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-settings-'));
  const file = () => new Database(path.join(dir, 'data', 'db.sqlite'));
  const withDb = <T>(fn: (db: InstanceType<typeof Database>) => T) => {
    const db = file();
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  return {
    env: { DATA_DIR: dir, DB_BACKEND: 'sqlite' },
    rows: async () => withDb((db) => db.prepare<[], { key: string; value: string }>('SELECT key, value FROM app_config').all()),
    exec: async (sql) => withDb((db) => db.exec(sql)),
    query: async (sql) => withDb((db) => db.prepare(sql).all()),
    oldTable: `CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updatedAt TEXT NOT NULL, tenant_id TEXT NOT NULL DEFAULT 'default')`,
    failWrites: async () =>
      withDb((db) =>
        db.exec(`
          CREATE TRIGGER refuse_insert BEFORE INSERT ON app_config BEGIN SELECT RAISE(ABORT, 'refused'); END;
          CREATE TRIGGER refuse_update BEFORE UPDATE ON app_config BEGIN SELECT RAISE(ABORT, 'refused'); END;`),
      ),
    close: async () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** A database of its own on the server of TEST_POSTGRES_URL. */
async function postgresSettings(): Promise<SettingsDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-settings-pg-'));
  const name = `settings_${path.basename(dir).slice(-6).toLowerCase()}`;
  const admin = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(process.env.TEST_POSTGRES_URL!);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.href });
  await client.connect();
  return {
    env: { DATA_DIR: dir, DB_BACKEND: 'postgres', DATABASE_URL: url.href, DB_SSL: 'disable' },
    rows: async () => (await client.query('SELECT key, value::text AS value FROM app_config')).rows,
    exec: (sql) => client.query(sql),
    query: async (sql) => (await client.query(sql)).rows,
    oldTable: `CREATE TABLE app_config (key TEXT PRIMARY KEY, value JSONB NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, tenant_id TEXT NOT NULL DEFAULT 'default')`,
    failWrites: () =>
      client.query(`
        CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
        CREATE TRIGGER refuse_write BEFORE INSERT OR UPDATE ON app_config FOR EACH ROW EXECUTE FUNCTION refuse();`),
    close: async () => {
      await client.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function assertNoClearKey(db: SettingsDb, ...secrets: string[]): Promise<void> {
  const rows = await db.rows();
  assert.ok(rows.some((r) => r.key === 'models.providers'), 'no core provider document');
  assert.ok(!rows.some((r) => r.key === 'modelProviders'), 'legacy provider document remains');
  for (const secret of secrets) {
    assert.ok(!JSON.stringify(rows).includes(secret), `app_config holds ${secret} in clear text`);
  }
}

for (const [backend, open, skip] of [
  ['SQLite', sqliteSettings, false],
  ['PostgreSQL', postgresSettings, !process.env.TEST_POSTGRES_URL],
] as const) {
  test(`${backend}: a saved provider key is stored encrypted and a masked value keeps it`, { skip }, async () => {
    const db = await open();
    try {
      start(db.env, `await createProvider('New', 'new-clear-provider-value');
        await post('auth', { oidc: { clientSecret: '${OLD.oidc}' } });`);
      await assertNoClearKey(db, 'new-clear-provider-value', OLD.oidc);
      assert.deepEqual(start(db.env, SAVE_MASKED), { status: 200, oidc: OLD.oidc });
      assert.equal(start(db.env, READ).oidc, OLD.oidc);
    } finally {
      await db.close();
    }
  });

  test(
    `${backend}: old modelProviders document moves once to core provider store`,
    { skip },
    async () => {
      const db = await open();
      try {
        start(db.env, '');
        await db.exec(`DELETE FROM app_config WHERE key = 'models.providers'`);
        const old = {
          value: OLD_SETTINGS.modelProviders.map((p) => ({
            ...p,
            config: { apiKey: encryptString(OLD.apiKey, SETTINGS_KEY) },
          })),
        };
        await db.exec(
          `INSERT INTO app_config (tenant_id, key, value, is_secret, updated_at) VALUES ('default', 'modelProviders', '${JSON.stringify(old)}', ${backend === 'SQLite' ? 0 : false}, '2026-12-01T00:00:00.000Z')`,
        );
        assert.equal(start(db.env, READ).apiKey, OLD.apiKey);
        await assertNoClearKey(db, OLD.apiKey);
        const rows = await db.rows();
        assert.equal(start(db.env, READ).apiKey, OLD.apiKey);
        assert.deepEqual(await db.rows(), rows);
      } finally {
        await db.close();
      }
    },
  );

  test(`${backend}: a failing write answers with an error and changes nothing`, { skip }, async () => {
    const db = await open();
    try {
      start(db.env, `await post('preferences.theme', 'light');`);
      await db.failWrites();
      assert.deepEqual(start(db.env, SAVE_THEME), { status: 503, theme: 'light' });
    } finally {
      await db.close();
    }
  });

  test(`${backend}: a stored bao: reference is refused, not used as a secret`, { skip }, async () => {
    const db = await open();
    try {
      start(db.env, `await post('auth', { oidc: { clientSecret: 'x-secret' } });`);
      await db.exec(`UPDATE app_config SET value = '{"oidc":{"clientSecret":"bao:secret/app"}}' WHERE key = 'auth'`);
      assert.notEqual(start(db.env, READ).oidc, 'bao:secret/app');
      assert.equal(start(db.env, SAVE_THEME).status, 503);
    } finally {
      await db.close();
    }
  });

  test(`${backend}: an old runtime_config row becomes encrypted documents, the old table is kept`, { skip }, async () => {
    const db = await open();
    try {
      // The table and row as the release before wrote them (secrets encrypted).
      const old = {
        ...OLD_SETTINGS,
        modelProviders: [{ ...OLD_SETTINGS.modelProviders[0], config: { apiKey: encryptString(OLD.apiKey, SETTINGS_KEY) } }],
        auth: { oidc: { enabled: false, clientSecret: encryptString(OLD.oidc, SETTINGS_KEY) } },
      };
      const updated = backend === 'SQLite' ? 'updatedAt' : 'updated_at';
      await db.exec(db.oldTable);
      await db.exec(`INSERT INTO app_config (key, value, ${updated}) VALUES ('runtime_config', '${JSON.stringify(old)}', '2026-12-01T00:00:00.000Z')`);

      const expected = { apiKey: OLD.apiKey, oidc: OLD.oidc, theme: 'light' };
      assert.deepEqual(start(db.env, READ), expected);
      await assertNoClearKey(db, OLD.apiKey, OLD.oidc);
      const rows = await db.rows();
      assert.ok(!rows.some((r) => r.key === 'runtime_config'));
      assert.deepEqual(start(db.env, READ), expected);
      assert.deepEqual(await db.rows(), rows);
      assert.deepEqual(await db.query('SELECT key FROM app_config_before_core'), [{ key: 'runtime_config' }]);
    } finally {
      await db.close();
    }
  });
}

/** One start that only migrates; `at` lets two processes begin together. */
function migrateStart(env: Record<string, string> & { DATA_DIR: string }, at = 0): Promise<unknown> {
  const script = path.join(env.DATA_DIR, 'migrate.cts');
  const src = (p: string) => JSON.stringify(path.join(process.cwd(), 'src', p));
  fs.writeFileSync(
    script,
    `(async () => {
      const { runMigrations } = require(${src('lib/db/migrate')});
      await new Promise((r) => setTimeout(r, Math.max(0, Number(process.env.START_AT) - Date.now())));
      await runMigrations();
      process.exit(0);
    })().catch((err) => { console.error(err); process.exit(1); });`,
  );
  return promisify(execFile)(process.execPath, ['--import', 'tsx', script], {
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, NODE_ENV: 'test', AUTH_MODE: 'open-dev', APP_ENCRYPTION_KEY: SETTINGS_KEY, START_AT: String(at), ...env },
  });
}

const PG_SCHEMA = [
  `SELECT table_name, column_name, udt_name, is_nullable, column_default FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name <> 'ddl_log' ORDER BY 1, 2`,
  `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`,
  `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
];

async function schemaOf(backend: string, db: SettingsDb): Promise<unknown[]> {
  if (backend === 'SQLite') return db.query('SELECT type, name, sql FROM sqlite_master ORDER BY type, name');
  const out: unknown[] = [];
  for (const sql of PG_SCHEMA) out.push(await db.query(sql));
  return out;
}

async function ledger(db: SettingsDb): Promise<string[]> {
  const rows = (await db.query('SELECT id FROM ran_migrations ORDER BY id')) as { id: string }[];
  return rows.map((r) => r.id);
}

for (const [backend, open, skip] of [
  ['SQLite', sqliteSettings, false],
  ['PostgreSQL', postgresSettings, !process.env.TEST_POSTGRES_URL],
] as const) {
  // The SQL files sit in DATA_DIR/drizzle, as in the container image.
  const openWithFiles = async () => {
    const db = await open();
    fs.cpSync(path.join(process.cwd(), 'drizzle'), path.join(db.env.DATA_DIR, 'drizzle'), { recursive: true });
    return db;
  };
  const sqlite = backend === 'SQLite';
  const names = sqlite
    ? { digest: 'agentic_digest', chat: `INSERT INTO chats (id, user_id, title, created_at) VALUES ('00000000-0000-4000-8000-0000000000c1', NULL, 'kept', 1733011200000)` }
    : { digest: 'agentic_digest', chat: `INSERT INTO chats (id, user_id, title, created_at) VALUES ('00000000-0000-4000-8000-0000000000c1', NULL, 'kept', '2026-12-01T00:00:00Z')` };

  test(`${backend}: an empty database gets the schema and every step is recorded once`, { skip }, async () => {
    const db = await openWithFiles();
    try {
      await migrateStart(db.env);
      await db.exec(names.chat);
      const ids = await ledger(db);
      for (const id of ['af_rsch_schema_tables', 'af_rsch_schema_audit_logs', 'af_rsch_schema_chats_tenant_id', 'af_rsch_0001_app_config_to_core']) {
        assert.ok(ids.includes(id), `${id} is not recorded`);
      }
      if (sqlite) {
        assert.ok(ids.includes('af_rsch_schema_drizzle_0002'));
        assert.deepEqual(await db.query("SELECT name FROM sqlite_master WHERE name = 'drizzle_migrations'"), []);
      } else {
        // An optional step is recorded only when its extension is there.
        const vector = (await db.query(`SELECT 1 FROM pg_extension WHERE extname = 'vector'`)).length > 0;
        assert.equal(ids.includes('af_rsch_schema_upload_chunks_embedding'), vector);
        assert.equal(ids.includes('af_rsch_schema_extension_vector'), vector);
      }
      const schema = await schemaOf(backend, db);
      await migrateStart(db.env);
      assert.deepEqual(await ledger(db), ids);
      assert.deepEqual(await schemaOf(backend, db), schema);
    } finally {
      await db.close();
    }
  });

  test(`${backend}: a database of the version before is recorded, not changed`, { skip }, async () => {
    const db = await openWithFiles();
    try {
      await migrateStart(db.env);
      const ids = await ledger(db);
      assert.ok(ids.includes('af_rsch_schema_tables'));
      // That version had the same schema and recorded only core's steps; on SQLite
      // it kept the files that ran in `drizzle_migrations`.
      if (sqlite) {
        await db.exec(`CREATE TABLE drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, run_on DATETIME DEFAULT CURRENT_TIMESTAMP);
          INSERT INTO drizzle_migrations (name) VALUES ('0000'), ('0001'), ('0002')`);
      }
      await db.exec(`DELETE FROM ran_migrations WHERE id LIKE 'af_rsch_schema_%'`);
      await db.exec(names.chat);
      const chats = await db.query('SELECT * FROM chats');
      const schema = await schemaOf(backend, db);
      const version = sqlite ? await db.query('PRAGMA schema_version') : [];
      if (!sqlite) {
        await db.exec(`
          CREATE TABLE ddl_log (query text);
          CREATE FUNCTION log_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ddl_log VALUES (current_query()); END $$;
          CREATE EVENT TRIGGER log_ddl ON ddl_command_start EXECUTE FUNCTION log_ddl();`);
      }
      await migrateStart(db.env);
      assert.deepEqual(await ledger(db), ids);
      assert.deepEqual(await db.query('SELECT * FROM chats'), chats);
      if (sqlite) {
        assert.deepEqual(await db.query('PRAGMA schema_version'), version);
      } else {
        // Only core's own ledger may run DDL; an extension that is absent is tried again.
        // The removal of the old `tsv` column runs again too and finds nothing.
        const ran = ((await db.query('SELECT query FROM ddl_log')) as { query: string }[])
          .map((r) => r.query)
          .filter((q) => !/ran_migrations|CREATE EXTENSION IF NOT EXISTS vector|DROP INDEX IF EXISTS idx_research_chunks_tsv|DROP COLUMN IF EXISTS tsv/.test(q));
        assert.deepEqual(ran, []);
        await db.exec('DROP EVENT TRIGGER log_ddl');
      }
      assert.deepEqual(await schemaOf(backend, db), schema);

      // A step that such a database lacks still runs.
      await db.exec(`ALTER TABLE messages DROP COLUMN ${names.digest}`);
      await db.exec(`DELETE FROM ran_migrations WHERE id LIKE 'af_rsch_schema_%'`);
      await migrateStart(db.env);
      await db.query(`SELECT ${names.digest} FROM messages`);
      assert.deepEqual(await ledger(db), ids);
    } finally {
      await db.close();
    }
  });

  test(`${backend}: two parallel starts both succeed and record each step once`, { skip }, async () => {
    const db = await openWithFiles();
    const single = await openWithFiles();
    try {
      const at = Date.now() + 4000;
      await Promise.all([migrateStart(db.env, at), migrateStart(db.env, at)]);
      await migrateStart(single.env);
      assert.deepEqual(await ledger(db), await ledger(single));
      assert.ok((await ledger(db)).includes('af_rsch_schema_tables'));
      assert.deepEqual(await schemaOf(backend, db), await schemaOf(backend, single));
    } finally {
      await db.close();
      await single.close();
    }
  });
}

test('PostgreSQL: a step whose extension cannot be created stays open and runs later', { skip: !process.env.TEST_POSTGRES_URL }, async () => {
  const db = await postgresSettings();
  const owner = `plain_${process.pid}_${Date.now()}`;
  try {
    // `vector` needs a superuser; this role only owns the database's schema.
    assert.ok(db.env.DATABASE_URL);
    const url = new URL(db.env.DATABASE_URL);
    await db.exec(`CREATE ROLE ${owner} LOGIN;
      GRANT CREATE ON DATABASE ${url.pathname.slice(1)} TO ${owner};
      GRANT ALL ON SCHEMA public TO ${owner}`);
    url.username = owner;
    url.password = '';
    const env = { ...db.env, DATABASE_URL: url.href };
    const column = `SELECT 1 FROM information_schema.columns WHERE table_name = 'research_chunks' AND column_name = 'embedding'`;

    await migrateStart(env);
    let ids = await ledger(db);
    assert.ok(ids.includes('af_rsch_schema_tables'));
    assert.ok(ids.includes('af_rsch_schema_extension_pg_trgm'));
    assert.ok(!ids.includes('af_rsch_schema_extension_vector'));
    assert.ok(!ids.includes('af_rsch_schema_research_chunks_embedding'));
    assert.deepEqual(await db.query(column), []);

    await db.exec('CREATE EXTENSION vector');
    await migrateStart(env);
    ids = await ledger(db);
    assert.ok(ids.includes('af_rsch_schema_research_chunks_embedding'));
    assert.equal((await db.query(column)).length, 1);
  } finally {
    await db.exec(`DROP OWNED BY ${owner} CASCADE`).catch(() => undefined);
    await db.close();
    const admin = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
    await admin.connect();
    await admin.query(`DROP ROLE IF EXISTS ${owner}`);
    await admin.end();
  }
});

test('SQLite: the old ledger named ran_migrations is moved aside and its files are not run again', async () => {
  const db = await sqliteSettings();
  try {
    fs.cpSync(path.join(process.cwd(), 'drizzle'), path.join(db.env.DATA_DIR, 'drizzle'), { recursive: true });
    await migrateStart(db.env);
    await db.exec(`DROP TABLE ran_migrations; DROP TABLE local_users;
      CREATE TABLE ran_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, run_on DATETIME DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO ran_migrations (name) VALUES ('0000'), ('0001'), ('0002')`);
    const at = Date.now() + 4000;
    await Promise.all([migrateStart(db.env, at), migrateStart(db.env, at)]);
    assert.ok((await ledger(db)).includes('af_rsch_schema_drizzle_0002'));
    assert.equal((await db.query('SELECT name FROM drizzle_migrations')).length, 3);
  } finally {
    await db.close();
  }
});

test('SQLite: an old clear config.json moves into the database once', async () => {
  const db = await sqliteSettings();
  const file = path.join(db.env.DATA_DIR, 'data', 'config.json');
  try {
    fs.writeFileSync(file, JSON.stringify(OLD_SETTINGS));
    const expected = { apiKey: OLD.apiKey, oidc: OLD.oidc, theme: 'light' };
    assert.deepEqual(start(db.env, READ), expected);
    await assertNoClearKey(db, OLD.apiKey, OLD.oidc);
    assert.ok(!fs.existsSync(file));
    assert.deepEqual(JSON.parse(fs.readFileSync(`${file}.before-core`, 'utf8')), OLD_SETTINGS);
    const rows = await db.rows();
    assert.deepEqual(start(db.env, READ), expected);
    assert.deepEqual(await db.rows(), rows);
  } finally {
    await db.close();
  }
});

test('SQLite: without an encryption key the old clear file loads and is left alone', async () => {
  const db = await sqliteSettings();
  const file = path.join(db.env.DATA_DIR, 'data', 'config.json');
  try {
    fs.writeFileSync(file, JSON.stringify(OLD_SETTINGS));
    const env = { ...db.env, APP_ENCRYPTION_KEY: '', NODE_ENV: 'production' };
    const out = start(env, `const before = settings.getConfig('modelProviders')[0].config.apiKey;
      let refused = false;
      await settings.updateConfig('preferences.theme', 'dark').catch(() => { refused = true; });
      return { before, refused };`);
    assert.deepEqual(out, { before: OLD.apiKey, refused: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), OLD_SETTINGS);
  } finally {
    await db.close();
  }
});

/** Runs `body` with `vars` as the database settings, on fresh connections. */
async function withDbEnv(vars: Record<string, string>, body: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-client-'));
  const saved = { ...process.env };
  const reset = async () => {
    await closeDbConnections();
    resetMigrationsState();
  };
  await reset();
  for (const key of Object.keys(process.env)) {
    if (/^(DB_|DATABASE_)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, { DATA_DIR: dir }, vars);
  getBootstrapConfig(true);
  try {
    await body(dir);
  } finally {
    await reset();
    process.env = saved;
    getBootstrapConfig(true);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('SQLite: a failed connect is not cached, the next call works', async () => {
  await withDbEnv({ DB_BACKEND: 'sqlite' }, async (dir) => {
    const inTheWay = path.join(dir, 'data');
    fs.writeFileSync(inTheWay, 'not a directory');
    await assert.rejects(dbClient.connectDb());
    await assert.rejects(runMigrations());
    assert.throws(() => dbClient.getSqliteInstance(), /not connected/);
    fs.rmSync(inTheWay);
    await runMigrations();
    assert.equal(await dbRepo.findChatById('none'), null);
  });
});

test('one client serves the service tables and core stores', async () => {
  await withDbEnv({ DB_BACKEND: 'sqlite' }, async () => {
    const [a, b] = await Promise.all([dbClient.connectDb(), dbClient.connectDb()]);
    assert.equal(a, b);
    assert.equal(a.backend, 'sqlite');
    const sqlite = dbClient.getSqliteInstance();
    assert.equal(a.backend === 'sqlite' && a.sqlite, sqlite);
    const core = dbClient.getCoreDbClient();
    assert.equal(core.backend === 'sqlite' && core.sqlite, sqlite);
    await core.close();
    assert.equal(sqlite.open, true, 'a core store must not close the shared connection');
    assert.equal(sqlite.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(sqlite.pragma('busy_timeout', { simple: true }), 5000);
    await closeDbConnections();
    assert.equal(sqlite.open, false);
  });
});

test('DB_SSL and DB_SSL_CA_FILE set the TLS options, a stored verify-ca still verifies', async () => {
  const url = 'postgresql://u:p@db.invalid:5432/x';
  const pool = async () => {
    const client = await dbClient.connectDb();
    assert.equal(client.backend, 'postgres');
    const options = (dbClient.getPgPool() as unknown as { options: import('pg').PoolConfig }).options;
    const forTest = dbClient.createPgPoolConfig(getBootstrapConfig().postgres).ssl;
    await closeDbConnections();
    return { options, forTest };
  };
  await withDbEnv({ DATABASE_URL: url }, async (dir) => {
    const ca = path.join(dir, 'ca.pem');
    fs.writeFileSync(ca, 'test-ca');
    const check = async (vars: Record<string, string>, expected: unknown) => {
      delete process.env.DB_SSL;
      delete process.env.DB_SSL_CA_FILE;
      Object.assign(process.env, vars);
      getBootstrapConfig(true);
      const { options, forTest } = await pool();
      for (const ssl of [options.ssl, forTest]) {
        const { checkServerIdentity, ...rest } = typeof ssl === 'object' ? ssl! : {};
        void checkServerIdentity;
        assert.deepEqual(typeof ssl === 'object' ? rest : ssl, expected, JSON.stringify(vars));
      }
      // Core's own reading of the same settings gives the same options.
      if (vars.DB_SSL) {
        const core = await createDbClient({ databaseUrl: url, env: { DB_SSL: vars.DB_SSL, DB_SSL_CA_FILE: vars.DB_SSL_CA_FILE } as unknown as NodeJS.ProcessEnv });
        assert.equal(core.backend, 'postgres');
        if (core.backend === 'postgres') {
          assert.equal(JSON.stringify((core.pool as unknown as { options: import('pg').PoolConfig }).options.ssl), JSON.stringify(options.ssl));
        }
        await core.close();
      }
    };
    await check({}, { rejectUnauthorized: false });
    await check({ DB_SSL: 'disable' }, false);
    await check({ DB_SSL: 'require' }, { rejectUnauthorized: false });
    await check({ DB_SSL: 'require', DB_SSL_CA_FILE: ca }, { rejectUnauthorized: true, ca: 'test-ca' });
    await check({ DB_SSL: 'verify-full', DB_SSL_CA_FILE: ca }, { rejectUnauthorized: true, ca: 'test-ca' });

    process.env.DB_SSL = 'sometimes';
    await assert.rejects(dbClient.connectDb(), /DB_SSL/);
    process.env.DB_SSL = 'disable';
    await dbClient.connectDb();
  });
});

test('an address with its own SSL parameters still decides, and clashes with DB_SSL', async () => {
  const url = 'postgresql://u:p@db.invalid:5432/x?sslmode=disable';
  await withDbEnv({ DATABASE_URL: url }, async () => {
    await dbClient.connectDb();
    assert.equal((dbClient.getPgPool() as unknown as { options: import('pg').PoolConfig }).options.ssl, undefined);
    await closeDbConnections();
    process.env.DB_SSL = 'verify-full';
    await assert.rejects(dbClient.connectDb(), /sslmode/);
  });
});

test('the database client takes its Drizzle instances from core', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/lib/db/client.ts'), 'utf8');
  assert.doesNotMatch(source, /drizzle-orm\/(better-sqlite3|node-postgres)/);
});

test('SQLite: getSqliteDb is the core client db, bound to the service schema', async () => {
  await withDbEnv({ DB_BACKEND: 'sqlite' }, async () => {
    const client = await dbClient.connectDb();
    // Not assert.equal: diffing two Drizzle instances on failure exhausts memory.
    assert.ok(dbClient.getSqliteDb() === client.db);
    assert.ok(dbClient.getSqliteDb().query.researchJobs);
  });
});

test('PostgreSQL: getPgDb and getPgReadDb are the core client handles, bound to the service schema', async () => {
  // Pools open on the first query, so no server is needed.
  const url = 'postgresql://u:p@db.invalid:5432/x';
  await withDbEnv({ DATABASE_URL: url, DB_SSL: 'disable' }, async () => {
    const client = await dbClient.connectDb();
    assert.ok(dbClient.getPgDb() === client.db);
    assert.ok(dbClient.getPgReadDb() === client.db);
    assert.ok(dbClient.getPgDb().query.researchJobsPg);
  });
  await withDbEnv({ DATABASE_URL: url, DATABASE_READ_URL: 'postgresql://u:p@ro.invalid:5432/x', DB_SSL: 'disable' }, async () => {
    const client = await dbClient.connectDb();
    assert.ok(client.backend === 'postgres' && client.readDb);
    assert.ok(dbClient.getPgReadDb() === client.readDb);
    assert.ok(dbClient.getPgReadDb().query.researchJobsPg);
  });
});

const PG_SKIP = !process.env.TEST_POSTGRES_URL;

test('PostgreSQL: server away at the first call, then back: the second call works', { skip: PG_SKIP }, async () => {
  const target = new URL(process.env.TEST_POSTGRES_URL!);
  const probe = net.createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise((done) => probe.close(done));

  const url = new URL(target.href);
  url.hostname = '127.0.0.1';
  url.port = String(port);
  const sockets: net.Socket[] = [];
  const proxy = net.createServer((socket) => {
    const up = net.connect(Number(target.port || 5432), target.hostname);
    sockets.push(socket, up);
    socket.pipe(up).pipe(socket);
  });
  try {
    await withDbEnv({ DATABASE_URL: url.href, DB_SSL: 'disable' }, async () => {
      await assert.rejects(runMigrations(), /ECONNREFUSED/);
      await new Promise<void>((done) => proxy.listen(port, '127.0.0.1', done));
      await dbClient.connectDb();
      assert.equal((await dbClient.getPgPool().query('SELECT 1 AS one')).rows[0].one, 1);
    });
  } finally {
    sockets.forEach((s) => s.destroy());
    proxy.close();
  }
});

test('PostgreSQL: the read replica serves reads only', { skip: PG_SKIP }, async () => {
  const admin = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
  await admin.connect();
  const suffix = `${process.pid}_${Date.now()}`;
  const [primary, replica] = [`primary_${suffix}`, `replica_${suffix}`];
  const urlOf = (name: string) => {
    const url = new URL(process.env.TEST_POSTGRES_URL!);
    url.pathname = `/${name}`;
    return url.href;
  };
  const chat = (id: string) => ({ id, userId: null, title: id, createdAt: new Date().toISOString(), sources: [], files: [] });
  const ids = async (name: string) => {
    const client = new Client({ connectionString: urlOf(name) });
    await client.connect();
    const res = await client.query('SELECT COALESCE(external_id, id::text) AS id FROM chats ORDER BY id');
    await client.end();
    return res.rows.map((r) => r.id);
  };
  try {
    await admin.query(`CREATE DATABASE ${primary}`);
    await withDbEnv({ DATABASE_URL: urlOf(primary), DB_SSL: 'disable' }, async () => {
      await runMigrations();
    });
    await admin.query(`CREATE DATABASE ${replica} TEMPLATE ${primary}`);
    await withDbEnv({ DATABASE_URL: urlOf(primary), DATABASE_READ_URL: urlOf(replica), DB_SSL: 'disable' }, async () => {
      // No migrations here: the repository connects by itself.
      await dbRepo.ensureChatExists(chat('written'));
      assert.equal(await dbRepo.findChatById('written'), null, 'the read must go to the replica');
      assert.deepEqual(await ids(primary), ['written']);
      assert.deepEqual(await ids(replica), []);
      const client = await dbClient.connectDb();
      assert.equal(client.backend === 'postgres' && client.pool, dbClient.getPgPool());
      assert.equal(client.backend === 'postgres' && client.readPool, dbClient.getPgReadPool());
      assert.notEqual(dbClient.getPgReadPool(), dbClient.getPgPool());
    });
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${replica} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${primary} WITH (FORCE)`);
    await admin.end();
  }
});

test('SQLite: an old MCP server table without an auth header column still migrates', async () => {
  const db = await sqliteSettings();
  try {
    await db.exec(`CREATE TABLE mcp_client_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, authHeaderName TEXT NOT NULL DEFAULT 'Authorization',
      allowedTools TEXT NOT NULL DEFAULT '[]', allowedGroups TEXT NOT NULL DEFAULT '[]',
      timeoutMs INTEGER NOT NULL DEFAULT 10000, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL)`);
    await db.exec(`INSERT INTO mcp_client_servers (id, name, url, createdAt, updatedAt)
      VALUES ('00000000-0000-4000-8000-0000000000a1', 'kept', 'http://mcp.test', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`);
    await migrateStart(db.env);
    assert.deepEqual(await db.query('SELECT name, encrypted_auth_header_value AS auth FROM mcp_client_servers'), [{ name: 'kept', auth: null }]);
  } finally {
    await db.close();
  }
});

test('SQLite: runSteps unwraps StepUnavailable from MigrationError.cause and leaves the step open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-runsteps-'));
  const client = await createDbClient({
    backend: 'sqlite',
    sqlitePath: path.join(dir, 'test.db'),
  });
  let available = false;
  let ranOptional = false;
  let ranFollowUp = false;
  const steps = [
    {
      id: 'test_optional_step',
      pg: [],
      sqlite: [],
      run: () => {
        if (!available) {
          throw new StepUnavailable('test_optional_step', 'optional step unavailable', new Error('missing capability'));
        }
        ranOptional = true;
      },
    },
    {
      id: 'test_follow_up_step',
      pg: [],
      sqlite: [],
      run: () => {
        ranFollowUp = true;
      },
    },
  ];
  try {
    if (client.backend !== 'sqlite') throw new Error('expected sqlite client');
    await runSteps(client, steps);
    assert.equal(ranOptional, false);
    assert.equal(ranFollowUp, true);
    let applied = client.sqlite.prepare('SELECT id FROM ran_migrations').all() as Array<{ id: string }>;
    assert.deepEqual(applied.map((r) => r.id), ['test_follow_up_step']);

    available = true;
    await runSteps(client, steps);
    assert.equal(ranOptional, true);
    applied = client.sqlite.prepare('SELECT id FROM ran_migrations ORDER BY id').all() as Array<{ id: string }>;
    assert.deepEqual(applied.map((r) => r.id), ['test_follow_up_step', 'test_optional_step']);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

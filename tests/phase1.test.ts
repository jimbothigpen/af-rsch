import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  decryptSecretsInObject,
  decryptString,
  encryptSecretsInObject,
  encryptString,
  isEncryptedValue,
} from '../src/lib/config/crypto';
import {
  buildPostgresConnectionString,
  getBootstrapConfig,
  getRedactedBootstrapConfig,
  saveBootstrapConfig,
} from '../src/lib/config/bootstrap';
import { REDACTED_SECRET } from '../src/lib/config/secrets';
import { parseSentinelHosts } from '../src/lib/cache/redis';
import {
  acquireDistributedLock,
  cacheGetOrSet,
  checkRateLimit,
} from '../src/lib/cache';
import { LocalStorageProvider } from '../src/lib/storage';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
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
    saveBootstrapConfig(SECRET_SETTINGS as any);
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
      () => saveBootstrapConfig({ postgres: { password: CLEAR.pg } } as any),
      /APP_ENCRYPTION_KEY \(or APP_ENCRYPTION_KEY_FILE\) is required/,
    );
    assert.equal(fs.existsSync(file), false);
    assert.equal(getBootstrapConfig().postgres.password, '');
    saveBootstrapConfig({ postgres: { host: 'db.example' } } as any);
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
    saveBootstrapConfig(SECRET_SETTINGS as any);
    const written = fs.readFileSync(file, 'utf8');
    process.env.APP_ENCRYPTION_KEY = 'another-key-0123456789abcdef0123456789';
    assert.throws(() => getBootstrapConfig(true), /cannot decrypt.*APP_ENCRYPTION_KEY/i);
    delete process.env.APP_ENCRYPTION_KEY;
    assert.throws(() => getBootstrapConfig(true), /cannot decrypt.*APP_ENCRYPTION_KEY/i);
    assert.equal(fs.readFileSync(file, 'utf8'), written);
  });
});

test('AES-256-GCM crypto encrypts/decrypts strings and nested secret objects', () => {
  const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const enc = encryptString('my-super-secret', key);
  assert.ok(isEncryptedValue(enc));
  assert.notEqual(enc, 'my-super-secret');
  assert.equal(decryptString(enc, key), 'my-super-secret');

  const cfg = {
    search: { searxngURL: 'https://searx.example.com' },
    modelProviders: [
      { id: '1', config: { apiKey: 'sk-test-123', baseURL: 'https://api.example.com/v1' } },
    ],
  };
  const encryptedObj = encryptSecretsInObject(cfg, key);
  assert.ok(isEncryptedValue(encryptedObj.modelProviders[0].config.apiKey));
  assert.equal(encryptedObj.search.searxngURL, 'https://searx.example.com');

  const decryptedObj = decryptSecretsInObject(encryptedObj, key);
  assert.equal(decryptedObj.modelProviders[0].config.apiKey, 'sk-test-123');
});

test('bootstrap config seeds from env, redacts secrets, and preserves secrets on save', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-bootstrap-test-'));
  const prevDataDir = process.env.DATA_DIR;
  const prevKey = process.env.APP_ENCRYPTION_KEY;
  process.env.APP_ENCRYPTION_KEY = BOOTSTRAP_TEST_KEY;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.DATABASE_PASSWORD = 'pg-secret-password';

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
    delete process.env.DATABASE_PASSWORD;
    if (prevKey === undefined) delete process.env.APP_ENCRYPTION_KEY;
    else process.env.APP_ENCRYPTION_KEY = prevKey;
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

test('dbRepo SQLite migrations, chats/messages ordering, appConfig, and uploads work end-to-end', async () => {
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
    assert.equal(chatList[0].id, 'chat-2');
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
    assert.equal(msgs[0].messageId, 'm1');
    assert.equal(msgs[0].status, 'completed');
    assert.equal(msgs[1].messageId, 'm2');
    assert.equal(msgs[0].agenticDigest, null);
    assert.equal(await dbRepo.findMessageById('chat-2', 'm1'), null);
    await dbRepo.updateMessageAgenticDigest('chat-1', 'm1', 'Digest [1]');
    assert.equal(
      (await dbRepo.findMessageById('chat-1', 'm1'))?.agenticDigest,
      'Digest [1]',
    );
    assert.equal(
      (await dbRepo.listMessagesByChatId('chat-1'))[0].agenticDigest,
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
      (await dbRepo.listResearchJobsByChat('chat-1'))[0].updatedAt,
      updatedJob.updatedAt,
    );
    assert.equal(
      (await dbRepo.listResearchJobsByChat('chat-1'))[0].agenticDigest,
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
    assert.equal(rewrittenMessages[0].agenticDigest, null);
    assert.equal(await dbRepo.findMessageById('chat-1', 'm2'), null);

    // appConfig persistence
    await dbRepo.setAppConfig('runtime_config', { version: 1, setupComplete: true });
    const storedCfg = await dbRepo.getAppConfig('runtime_config');
    assert.equal(storedCfg?.value.setupComplete, true);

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

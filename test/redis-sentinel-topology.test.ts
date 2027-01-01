import type { NextRequest } from 'next/server';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getBootstrapConfig,
  getDbInfraStore,
  hydrateInfraConfig,
  resetRedisEnvWarningsForTests,
} from '../src/lib/config/bootstrap';
import { assertRschHaTopology, closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState } from '../src/lib/db/migrate';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-sentinel-topo-'));
const RESET_KEYS = ['DATA_DIR', 'INFRA_CONFIG_LOCKED', 'DB_BACKEND', 'APP_ENCRYPTION_KEY', 'AUTH_MODE', 'HOSTNAME', 'SEARXNG_URL', 'NEXT_RUNTIME'];
const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

/** Runs fn with a fresh DATA_DIR and only the given env (Redis names cleared). */
function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('REDIS_') || RESET_KEYS.includes(key)) delete process.env[key];
  }
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'data-'));
  Object.assign(process.env, { DATA_DIR: dataDir, DB_BACKEND: 'sqlite' }, vars);
  try {
    return fn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('REDIS_') || RESET_KEYS.includes(key)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    getBootstrapConfig(true);
  }
}

/** Async variant: the env stays set until the awaited body settles. */
async function withEnvAsync<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('REDIS_') || RESET_KEYS.includes(key)) delete process.env[key];
  }
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'data-'));
  Object.assign(process.env, { DATA_DIR: dataDir, DB_BACKEND: 'sqlite', APP_ENCRYPTION_KEY: TEST_ENC_KEY }, vars);
  try {
    return await fn();
  } finally {
    await closeDbConnections();
    resetMigrationsState();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('REDIS_') || RESET_KEYS.includes(key)) delete process.env[key];
    }
    Object.assign(process.env, saved);
    getBootstrapConfig(true);
  }
}

function writeSaved(dataDir: string, saved: Record<string, unknown>): void {
  fs.mkdirSync(path.join(dataDir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'data', 'bootstrap.json'), JSON.stringify(saved));
}

function expectTopologyRefusal(fn: () => unknown): void {
  assert.throws(
    fn,
    (err: Error) =>
      err.name === 'HaTopologyError' &&
      err.message ===
        'REDIS_BACKEND=sentinel requires REDIS_SENTINELS; refusing to start without sentinel hosts.',
  );
}

// ---- 1. Config loading, reload, save and redaction never throw ---------

test('loading, reloading, saving and hydrating a sentinel config without hosts do not throw', () =>
  withEnvAsync({ REDIS_BACKEND: 'sentinel' }, async () => {
    assert.equal(getBootstrapConfig().redis.backend, 'memory');
    assert.equal(getBootstrapConfig(true).redis.backend, 'memory');
    await getDbInfraStore().save({ redis: { backend: 'sentinel', sentinelHosts: '' } });
    const saved = await getDbInfraStore().saved();
    assert.equal(saved.redis?.backend, 'sentinel');
  }));

test('PATCH /api/infra-settings validates sentinelHosts and answers 200 when hosts are provided', () =>
  withEnvAsync({ AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1' }, async () => {
    const { PATCH } = await import('../src/app/api/infra-settings/route');
    const badReq = new Request('http://localhost/api/infra-settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redis: { backend: 'sentinel', sentinelHosts: '' } }),
    });
    const badRes = await PATCH(badReq as unknown as NextRequest);
    assert.equal(badRes.status, 400);

    const req = new Request('http://localhost/api/infra-settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redis: { backend: 'sentinel', sentinelHosts: 's1:26379' } }),
    });
    const res = await PATCH(req as unknown as NextRequest);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.config.redis.backend, 'sentinel');
  }));

// ---- 2. The topology gate refuses, env and saved file are both honored --

test('explicit env: sentinel without hosts is refused by the topology gate with the exact text', () =>
  withEnv({}, () => {
    expectTopologyRefusal(() =>
      assertRschHaTopology({ REDIS_BACKEND: 'sentinel', DB_BACKEND: 'sqlite' }),
    );
  }));

test('explicit env: whitespace-only REDIS_SENTINELS counts as empty (keeps the trim)', () =>
  withEnv({}, () => {
    expectTopologyRefusal(() =>
      assertRschHaTopology({ REDIS_BACKEND: 'sentinel', REDIS_SENTINELS: '   ', DB_BACKEND: 'sqlite' }),
    );
  }));

test('explicit env: sentinel hosts present pass the gate', () => {
  withEnv({}, () => {
    assert.doesNotThrow(() =>
      assertRschHaTopology({ REDIS_BACKEND: 'sentinel', REDIS_SENTINELS: 's1:26379', DB_BACKEND: 'sqlite' }),
    );
  });
});

/** Runs the boot gate and asserts Redis counts as not configured. */
function assertStartsWithoutRedis(): void {
  resetRedisEnvWarningsForTests();
  const lines: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    for (const part of text.split('\n')) {
      if (part.trim().length > 0) lines.push(part);
    }
    return true;
  }) as typeof process.stdout.write;
  try {
    assert.doesNotThrow(() => assertRschHaTopology());
    assert.equal(getBootstrapConfig().redis.backend, 'memory');
    assert.equal(getBootstrapConfig(true).redis.backend, 'memory');
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(lines.length, 1, `expected one log line, got ${JSON.stringify(lines)}`);
  assert.ok(lines[0]);
  assert.match(lines[0], /REDIS_SENTINELS is empty.*not configured/);
}

test('default path: env sentinel with empty hosts starts, Redis not configured, one log line', () =>
  withEnv({ REDIS_BACKEND: 'sentinel' }, assertStartsWithoutRedis));

test('default path: a host list of only commas counts as empty', () =>
  withEnv({ REDIS_SENTINELS: ' , ', REDIS_BACKEND: 'sentinel' }, assertStartsWithoutRedis));

test('default path: hosts only in the saved file pass the gate', () => {
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'saved-hosts-'));
  writeSaved(dataDir, { redis: { sentinelHosts: 's1:26379' } });
  return withEnvAsync({ REDIS_BACKEND: 'sentinel', DATA_DIR: dataDir }, async () => {
    await hydrateInfraConfig();
    assert.doesNotThrow(() => assertRschHaTopology());
  });
});

test('default path: whitespace-only saved sentinelHosts counts as empty', () => {
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'saved-ws-'));
  writeSaved(dataDir, { redis: { backend: 'sentinel', sentinelHosts: '   ' } });
  return withEnvAsync({ DATA_DIR: dataDir }, async () => {
    resetRedisEnvWarningsForTests();
    const lines: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      const text = typeof chunk === 'string' ? chunk : String(chunk);
      for (const part of text.split('\n')) {
        if (part.trim().length > 0) lines.push(part);
      }
      return true;
    }) as typeof process.stdout.write;
    try {
      const { runMigrations } = await import('../src/lib/db/migrate');
      await runMigrations();
      await hydrateInfraConfig();
      assert.doesNotThrow(() => assertRschHaTopology());
      assert.equal(getBootstrapConfig().redis.backend, 'memory');
    } finally {
      process.stdout.write = originalWrite;
    }
    const warnLines = lines.filter((line) => line.includes('"level":"warn"'));
    assert.equal(warnLines.length, 1, `expected one warn log line, got ${JSON.stringify(lines)}`);
    assert.match(warnLines[0]!, /REDIS_SENTINELS is empty.*not configured/);
  });
});

// ---- 3. Two-save repair: after repair the gate passes ------------------

test('two-save repair: after a second save with hosts the topology gate passes', () =>
  withEnvAsync({}, async () => {
    await getDbInfraStore().save({ redis: { backend: 'sentinel', sentinelHosts: '' } });
    await hydrateInfraConfig();
    assert.equal(getBootstrapConfig().redis.backend, 'memory');
    await getDbInfraStore().save({ redis: { sentinelHosts: 's1.example:26379' } });
    await hydrateInfraConfig();
    assert.doesNotThrow(() => assertRschHaTopology());
    assert.equal(getBootstrapConfig().redis.backend, 'sentinel');
  }));


// ---- Explicit env: padded REDIS_BACKEND is trimmed and lowercased --------

test('explicit env: padded REDIS_BACKEND " sentinel " without hosts throws HaTopologyError', () => {
  expectTopologyRefusal(() =>
    assertRschHaTopology({ REDIS_BACKEND: ' sentinel ', DB_BACKEND: 'sqlite' }),
  );
});

test('explicit env: uppercase REDIS_BACKEND "SENTINEL " without hosts throws HaTopologyError', () => {
  expectTopologyRefusal(() =>
    assertRschHaTopology({ REDIS_BACKEND: 'SENTINEL ', DB_BACKEND: 'sqlite' }),
  );
});

test('explicit env: padded REDIS_BACKEND " memory " with hosts does not throw', () => {
  assert.doesNotThrow(() =>
    assertRschHaTopology({
      REDIS_BACKEND: ' memory ',
      REDIS_SENTINELS: 's1:26379',
      DB_BACKEND: 'sqlite',
    }),
  );
});

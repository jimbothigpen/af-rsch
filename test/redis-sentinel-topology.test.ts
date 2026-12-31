import type { NextRequest } from 'next/server';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getBootstrapConfig,
  getRedactedBootstrapConfig,
  resetRedisEnvWarningsForTests,
  saveBootstrapConfig,
  type BootstrapConfig,
} from '../src/lib/config/bootstrap';
import { assertRschHaTopology } from '../src/lib/db/client';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-sentinel-topo-'));
const RESET_KEYS = ['DATA_DIR', 'INFRA_CONFIG_LOCKED', 'AUTH_MODE', 'HOSTNAME', 'SEARXNG_URL', 'NEXT_RUNTIME'];

/** Runs fn with a fresh DATA_DIR and only the given env (Redis names cleared). */
function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('REDIS_') || RESET_KEYS.includes(key)) delete process.env[key];
  }
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'data-'));
  Object.assign(process.env, { DATA_DIR: dataDir }, vars);
  try {
    return fn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('REDIS_') || RESET_KEYS.includes(key)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
}

/** Async variant: the env stays set until the awaited body settles. */
async function withEnvAsync<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('REDIS_') || RESET_KEYS.includes(key)) delete process.env[key];
  }
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'data-'));
  Object.assign(process.env, { DATA_DIR: dataDir }, vars);
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('REDIS_') || RESET_KEYS.includes(key)) delete process.env[key];
    }
    Object.assign(process.env, saved);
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

test('loading, reloading, saving and redacting a sentinel config without hosts do not throw', () =>
  withEnv({ REDIS_BACKEND: 'sentinel' }, () => {
    assert.equal(getBootstrapConfig().redis.backend, 'memory');
    assert.equal(getBootstrapConfig(true).redis.backend, 'memory');
    saveBootstrapConfig({ redis: { backend: 'sentinel', sentinelHosts: '' } } as Partial<BootstrapConfig>);
    assert.equal(getRedactedBootstrapConfig().redis.backend, 'sentinel');
  }));

test('POST /api/infra-settings persists a partial sentinel save and answers 200', () =>
  withEnvAsync({ AUTH_MODE: 'open-dev', HOSTNAME: '127.0.0.1' }, async () => {
    const { POST } = await import('../src/app/api/infra-settings/route');
    const req = new Request('http://localhost/api/infra-settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redis: { backend: 'sentinel', sentinelHosts: '' } }),
    });
    const res = await POST(req as unknown as NextRequest);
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
  withEnv({ REDIS_BACKEND: 'sentinel', DATA_DIR: dataDir }, () => {
    assert.doesNotThrow(() => assertRschHaTopology());
  });
});

test('default path: whitespace-only saved sentinelHosts counts as empty', () => {
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'saved-ws-'));
  writeSaved(dataDir, { redis: { backend: 'sentinel', sentinelHosts: '   ' } });
  withEnv({ DATA_DIR: dataDir }, assertStartsWithoutRedis);
});

// ---- 3. Two-save repair: after repair the gate passes ------------------

test('two-save repair: after a second save with hosts the topology gate passes', () =>
  withEnv({}, () => {
    saveBootstrapConfig({ redis: { backend: 'sentinel', sentinelHosts: '' } } as Partial<BootstrapConfig>);
    assert.equal(getBootstrapConfig().redis.backend, 'memory');
    assert.equal(getRedactedBootstrapConfig().redis.backend, 'sentinel');
    saveBootstrapConfig({ redis: { sentinelHosts: 's1.example:26379' } } as Partial<BootstrapConfig>);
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

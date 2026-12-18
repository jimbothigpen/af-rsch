import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getBootstrapConfig,
  type BootstrapConfig,
} from '../src/lib/config/bootstrap';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-redis-env-'));

const RESET_PREFIXES = ['REDIS_'];
const RESET_KEYS = ['DATA_DIR', 'INFRA_CONFIG_LOCKED'];

function clearRedisEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (RESET_KEYS.includes(key) || RESET_PREFIXES.some((p) => key.startsWith(p))) {
      delete process.env[key];
    }
  }
}

function secretFile(name: string, value: string): string {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, `${value}\n`);
  return file;
}

type Loaded = { result?: BootstrapConfig; error?: Error; logs: string[] };

/**
 * Loads bootstrap config from exactly the given Redis env vars, capturing
 * every console line so tests can assert on what was logged.
 */
function loadWithRedisEnv(vars: Record<string, string>): Loaded {
  const saved = { ...process.env };
  clearRedisEnv();
  Object.assign(process.env, { DATA_DIR: tmpDir, INFRA_CONFIG_LOCKED: 'true' }, vars);

  const logs: string[] = [];
  const sink = (...args: unknown[]) => {
    logs.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
  };
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = sink;
  console.warn = sink;
  console.error = sink;
  try {
    return { result: getBootstrapConfig(true), logs };
  } catch (error) {
    return { error: error as Error, logs };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
    clearRedisEnv();
    Object.assign(process.env, saved);
  }
}

test('canonical Redis names configure Sentinel (REDIS_SENTINELS, REDIS_MASTER_NAME, *_FILE secrets)', () => {
  const loaded = loadWithRedisEnv({
    REDIS_SENTINELS: 'redis00.example:26379,redis01.example:26379,redis02.example:26379',
    REDIS_MASTER_NAME: 'mymaster',
    REDIS_USERNAME: 'af_rsch',
    REDIS_PASSWORD_FILE: secretFile('canon-redis-pw', 'canon-pw-value'),
    REDIS_SENTINEL_USERNAME: 'sentinelmon',
    REDIS_SENTINEL_PASSWORD_FILE: secretFile('canon-sentinel-pw', 'canon-sentinel-pw-value'),
  });
  assert.equal(loaded.error, undefined);
  const redis = loaded.result!.redis;
  assert.equal(redis.backend, 'sentinel');
  assert.equal(redis.sentinelHosts, 'redis00.example:26379,redis01.example:26379,redis02.example:26379');
  assert.equal(redis.sentinelMaster, 'mymaster');
  assert.equal(redis.username, 'af_rsch');
  assert.equal(redis.password, 'canon-pw-value');
  assert.equal(redis.sentinelUsername, 'sentinelmon');
  assert.equal(redis.sentinelPassword, 'canon-sentinel-pw-value');
  assert.equal(redis.keyPrefix, 'af_rsch:');
  assert.equal(redis.tls, false);
  assert.equal(redis.db, 0);
});

test('legacy Redis names (live env shape) still configure Sentinel and log a names-only deprecation', () => {
  const loaded = loadWithRedisEnv({
    REDIS_BACKEND: 'sentinel',
    REDIS_SENTINEL_HOSTS: 'redis00.example:26379,redis01.example:26379',
    REDIS_SENTINEL_MASTER: 'mymaster',
    REDIS_USERNAME: 'af_rsch',
    REDIS_KEY_PREFIX: 'af_rsch:',
    REDIS_PASSWORD_FILE: secretFile('legacy-redis-pw', 'legacy-pw-value'),
    REDIS_SENTINEL_USERNAME: 'sentinelmon',
    REDIS_SENTINEL_PASSWORD_FILE: secretFile('legacy-sentinel-pw', 'legacy-sentinel-pw-value'),
  });
  assert.equal(loaded.error, undefined);
  const redis = loaded.result!.redis;
  assert.equal(redis.backend, 'sentinel');
  assert.equal(redis.sentinelHosts, 'redis00.example:26379,redis01.example:26379');
  assert.equal(redis.sentinelMaster, 'mymaster');
  assert.equal(redis.password, 'legacy-pw-value');
  assert.equal(redis.sentinelPassword, 'legacy-sentinel-pw-value');
  assert.equal(redis.keyPrefix, 'af_rsch:');

  const deprecation = loaded.logs.find((line) => /deprecat/i.test(line));
  assert.ok(deprecation, `expected a deprecation log, got: ${JSON.stringify(loaded.logs)}`);
  for (const name of ['REDIS_SENTINEL_HOSTS', 'REDIS_SENTINEL_MASTER', 'REDIS_BACKEND']) {
    assert.ok(deprecation!.includes(name), `deprecation log must name ${name}`);
  }
});

test('canonical Redis names win over legacy names when both are set', () => {
  const loaded = loadWithRedisEnv({
    REDIS_SENTINELS: 'canon-redis.example:26379',
    REDIS_SENTINEL_HOSTS: 'legacy-redis.example:26379',
    REDIS_MASTER_NAME: 'canon-master',
    REDIS_SENTINEL_MASTER: 'legacy-master',
  });
  assert.equal(loaded.error, undefined);
  const redis = loaded.result!.redis;
  assert.equal(redis.backend, 'sentinel');
  assert.equal(redis.sentinelHosts, 'canon-redis.example:26379');
  assert.equal(redis.sentinelMaster, 'canon-master');
});

test('no Redis names keeps the existing memory fallback', () => {
  const loaded = loadWithRedisEnv({});
  assert.equal(loaded.error, undefined);
  const redis = loaded.result!.redis;
  assert.equal(redis.backend, 'memory');
  assert.equal(redis.url, '');
  assert.equal(redis.sentinelHosts, '');
  assert.equal(redis.password, '');
  assert.equal(redis.keyPrefix, 'af_rsch:');
  assert.ok(!loaded.logs.some((line) => /deprecat/i.test(line)));
});

test('unreadable REDIS_PASSWORD_FILE fails closed instead of falling back to an empty password', () => {
  const loaded = loadWithRedisEnv({
    REDIS_SENTINELS: 'redis00.example:26379',
    REDIS_PASSWORD_FILE: path.join(tmpDir, 'does-not-exist'),
    REDIS_PASSWORD: 'inline-pw-must-not-be-used',
  });
  assert.equal(loaded.result, undefined, 'bootstrap must not produce a config');
  assert.ok(loaded.error, 'an unreadable password file must throw');
  assert.ok(loaded.error!.message.includes('REDIS_PASSWORD_FILE'));
  assert.ok(!loaded.error!.message.includes('inline-pw-must-not-be-used'));
});

test('Redis secrets never appear in logs; deprecation log names variables only', () => {
  const loaded = loadWithRedisEnv({
    REDIS_BACKEND: 'sentinel',
    REDIS_SENTINEL_HOSTS: 'redis00.example:26379',
    REDIS_SENTINEL_MASTER: 'mymaster',
    REDIS_PASSWORD_FILE: secretFile('marker-redis-pw', 'SECRET-MARKER-PW-7f3a'),
    REDIS_SENTINEL_PASSWORD_FILE: secretFile('marker-sentinel-pw', 'SECRET-MARKER-SENT-9c1e'),
  });
  assert.equal(loaded.error, undefined);
  const output = loaded.logs.join('\n');
  assert.ok(!output.includes('SECRET-MARKER-PW-7f3a'), 'password must not be logged');
  assert.ok(!output.includes('SECRET-MARKER-SENT-9c1e'), 'sentinel password must not be logged');
  assert.ok(/deprecat/i.test(output), 'deprecation log expected');
});

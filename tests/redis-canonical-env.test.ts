import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getBootstrapConfig,
  resetRedisEnvWarningsForTests,
  saveBootstrapConfig,
  type BootstrapConfig,
} from '../src/lib/config/bootstrap';
import { assertRschHaTopology } from '../src/lib/db/client';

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
function loadWithRedisEnv(
  vars: Record<string, string>,
  options: { keepWarnings?: boolean } = {},
): Loaded {
  if (!options.keepWarnings) resetRedisEnvWarningsForTests();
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
    const result = getBootstrapConfig(true);
    assertRschHaTopology();
    return { result, logs };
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
  for (const name of ['REDIS_SENTINEL_HOSTS', 'REDIS_SENTINEL_MASTER']) {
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

// ---- Explicit REDIS_BACKEND matrix -------------------------------------
// Expected backends. An explicit REDIS_BACKEND always wins, sentinels or a URL
// infer only when it is unset, and garbage values resolve to memory as on base.
const MATRIX_SOURCES: Record<string, Record<string, string>> = {
  none: {},
  sentinels: { REDIS_SENTINELS: 'redis00.example:26379' },
  url: { REDIS_URL: 'redis://redis00.example:6379/0' },
  both: {
    REDIS_SENTINELS: 'redis00.example:26379',
    REDIS_URL: 'redis://redis00.example:6379/0',
  },
  legacy: { REDIS_SENTINEL_HOSTS: 'redis00.example:26379' },
};

const THROW = 'THROW';
const MATRIX_EXPECTED: Record<string, Record<string, string>> = {
  unset: { none: 'memory', sentinels: 'sentinel', url: 'standalone', both: 'sentinel', legacy: 'sentinel' },
  memory: { none: 'memory', sentinels: 'memory', url: 'memory', both: 'memory', legacy: 'memory' },
  standalone: { none: 'standalone', sentinels: 'standalone', url: 'standalone', both: 'standalone', legacy: 'standalone' },
  sentinel: { none: THROW, sentinels: 'sentinel', url: THROW, both: 'sentinel', legacy: 'sentinel' },
  garbage: { none: 'memory', sentinels: 'memory', url: 'memory', both: 'memory', legacy: 'memory' },
};

for (const [backend, row] of Object.entries(MATRIX_EXPECTED)) {
  for (const [source, expected] of Object.entries(row)) {
    test(`matrix: REDIS_BACKEND=${backend} with ${source} resolves to ${expected}`, () => {
      const vars: Record<string, string> = { ...MATRIX_SOURCES[source] };
      if (backend !== 'unset') {
        vars.REDIS_BACKEND = backend === 'garbage' ? 'not-a-backend' : backend;
      }
      const loaded = loadWithRedisEnv(vars);
      if (expected === THROW) {
        assert.ok(loaded.error, 'expected bootstrap to refuse this combination');
        return;
      }
      assert.equal(loaded.error, undefined, loaded.error?.message);
      assert.equal(loaded.result!.redis.backend, expected);
    });
  }
}

// ---- Whitespace-only values count as unset -----------------------------

test('whitespace-only REDIS_SENTINELS is unset: no sentinel inference', () => {
  const loaded = loadWithRedisEnv({ REDIS_SENTINELS: '   ' });
  assert.equal(loaded.error, undefined);
  assert.equal(loaded.result!.redis.backend, 'memory');
});

test('whitespace-only legacy REDIS_SENTINEL_HOSTS is unset: no sentinel inference', () => {
  const loaded = loadWithRedisEnv({ REDIS_SENTINEL_HOSTS: '  ' });
  assert.equal(loaded.error, undefined);
  assert.equal(loaded.result!.redis.backend, 'memory');
});

test('whitespace-only REDIS_SENTINELS with a URL infers standalone', () => {
  const loaded = loadWithRedisEnv({
    REDIS_SENTINELS: '   ',
    REDIS_URL: 'redis://redis00.example:6379/0',
  });
  assert.equal(loaded.error, undefined);
  assert.equal(loaded.result!.redis.backend, 'standalone');
});

test('explicit REDIS_BACKEND=sentinel with whitespace-only sentinels is refused', () => {
  const loaded = loadWithRedisEnv({ REDIS_BACKEND: 'sentinel', REDIS_SENTINELS: '   ' });
  assert.ok(loaded.error, 'sentinel without usable hosts must be refused');
});

// ---- Once-per-process deprecation warning ------------------------------

test('deprecation warning fires once per process per variable name', () => {
  const DEPRECATION = /Deprecated Redis env names/;
  const first = loadWithRedisEnv({
    REDIS_SENTINEL_HOSTS: 'redis00.example:26379',
    REDIS_SENTINEL_MASTER: 'mymaster',
  });
  assert.equal(first.logs.filter((l) => DEPRECATION.test(l)).length, 1);

  const second = loadWithRedisEnv(
    { REDIS_SENTINEL_HOSTS: 'redis00.example:26379', REDIS_SENTINEL_MASTER: 'mymaster' },
    { keepWarnings: true },
  );
  assert.equal(second.error, undefined);
  assert.equal(second.logs.filter((l) => DEPRECATION.test(l)).length, 0, 'no repeat warning on reload');

  const third = loadWithRedisEnv(
    { REDIS_SENTINEL_NODES: 'redis00.example:26379' },
    { keepWarnings: true },
  );
  const newWarnings = third.logs.filter((l) => DEPRECATION.test(l));
  assert.equal(newWarnings.length, 1, 'a new legacy name warns once');
  assert.ok(newWarnings[0].includes('REDIS_SENTINEL_NODES'));
  assert.ok(!newWarnings[0].includes('REDIS_SENTINEL_HOSTS'), 'already-warned names are not repeated');
});

// ---- Unreadable secret file: name the variable, never a path -----------

test('unreadable REDIS_PASSWORD_FILE error names the variable and no path', () => {
  const missing = path.join(tmpDir, 'no-such-password-file');
  const loaded = loadWithRedisEnv({
    REDIS_SENTINELS: 'redis00.example:26379',
    REDIS_PASSWORD_FILE: missing,
  });
  assert.ok(loaded.error, 'unreadable file must throw');
  assert.ok(loaded.error!.message.includes('REDIS_PASSWORD_FILE'));
  assert.ok(!loaded.error!.message.includes(tmpDir), 'error must not contain the file path');
  assert.ok(!loaded.error!.message.includes('no-such-password-file'), 'error must not contain the file name');
});

// ---- Mutation killers ---------------------------------------------------

test('REDIS_BACKEND=sentinel without any sentinel hosts is refused (mutation: removing the throw)', () => {
  const loaded = loadWithRedisEnv({ REDIS_BACKEND: 'sentinel' });
  assert.ok(loaded.error, 'explicit sentinel with no hosts must throw');
});

test('REDIS_PASSWORD_FILE wins over an inline REDIS_PASSWORD (mutation: inline beats file)', () => {
  const loaded = loadWithRedisEnv({
    REDIS_SENTINELS: 'redis00.example:26379',
    REDIS_PASSWORD: 'inline-value-loses',
    REDIS_PASSWORD_FILE: secretFile('precedence-redis-pw', 'file-value-wins'),
  });
  assert.equal(loaded.error, undefined);
  assert.equal(loaded.result!.redis.password, 'file-value-wins');
});

test('legacy REDIS_SENTINEL_NODES alone configures sentinel hosts (mutation: dropping the alias)', () => {
  const loaded = loadWithRedisEnv({ REDIS_SENTINEL_NODES: 'redis00.example:26379,redis01.example:26379' });
  assert.equal(loaded.error, undefined);
  assert.equal(loaded.result!.redis.backend, 'sentinel');
  assert.equal(loaded.result!.redis.sentinelHosts, 'redis00.example:26379,redis01.example:26379');
});

// ---- Sentinel refusal is evaluated on the merged config ----------------

const SENTINEL_REFUSAL = 'refusing to start without sentinel hosts';

/**
 * Loads bootstrap config with a saved bootstrap.json in a fresh DATA_DIR, the
 * way a real service boots. `locked` sets INFRA_CONFIG_LOCKED=true.
 */
function loadWithSavedConfig(
  vars: Record<string, string>,
  saved: Record<string, unknown> | null,
  locked: boolean,
): { result?: BootstrapConfig; error?: Error } {
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'saved-'));
  if (saved) {
    fs.mkdirSync(path.join(dataDir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'data', 'bootstrap.json'), JSON.stringify(saved));
  }
  const savedEnv = { ...process.env };
  clearRedisEnv();
  Object.assign(
    process.env,
    { DATA_DIR: dataDir },
    locked ? { INFRA_CONFIG_LOCKED: 'true' } : {},
    vars,
  );
  try {
    const result = getBootstrapConfig(true);
    assertRschHaTopology();
    return { result };
  } catch (error) {
    return { error: error as Error };
  } finally {
    clearRedisEnv();
    Object.assign(process.env, savedEnv);
  }
}

test('env sentinel with hosts only in saved bootstrap.json starts and uses the saved hosts', () => {
  const loaded = loadWithSavedConfig(
    { REDIS_BACKEND: 'sentinel' },
    { redis: { sentinelHosts: 'saved-redis.example:26379' } },
    false,
  );
  assert.equal(loaded.error, undefined, loaded.error?.message);
  assert.equal(loaded.result!.redis.backend, 'sentinel');
  assert.equal(loaded.result!.redis.sentinelHosts, 'saved-redis.example:26379');
});

test('env sentinel with no hosts in env or saved file is refused', () => {
  const loaded = loadWithSavedConfig({ REDIS_BACKEND: 'sentinel' }, null, false);
  assert.ok(loaded.error, 'must refuse');
  assert.ok(loaded.error!.message.includes(SENTINEL_REFUSAL));
});

test('INFRA_CONFIG_LOCKED ignores the saved file, so env sentinel without hosts is refused', () => {
  const loaded = loadWithSavedConfig(
    { REDIS_BACKEND: 'sentinel' },
    { redis: { sentinelHosts: 'saved-redis.example:26379' } },
    true,
  );
  assert.ok(loaded.error, 'locked config must ignore saved hosts and refuse');
  assert.ok(loaded.error!.message.includes(SENTINEL_REFUSAL));
});

test('saved redis.backend=memory over env sentinel without hosts resolves to memory and does not throw', () => {
  const loaded = loadWithSavedConfig(
    { REDIS_BACKEND: 'sentinel' },
    { redis: { backend: 'memory' } },
    false,
  );
  assert.equal(loaded.error, undefined, loaded.error?.message);
  assert.equal(loaded.result!.redis.backend, 'memory');
});

// ---- Explicit REDIS_BACKEND is trimmed, then lowercased ----------------

test('padded explicit REDIS_BACKEND "sentinel " is trimmed and honored', () => {
  const loaded = loadWithSavedConfig(
    { REDIS_BACKEND: 'sentinel ', REDIS_SENTINELS: 'redis00.example:26379' },
    null,
    false,
  );
  assert.equal(loaded.error, undefined, loaded.error?.message);
  assert.equal(loaded.result!.redis.backend, 'sentinel');
});

test('padded explicit REDIS_BACKEND " standalone" is trimmed and honored', () => {
  const loaded = loadWithSavedConfig(
    { REDIS_BACKEND: ' standalone', REDIS_URL: 'redis://redis00.example:6379/0' },
    null,
    false,
  );
  assert.equal(loaded.error, undefined, loaded.error?.message);
  assert.equal(loaded.result!.redis.backend, 'standalone');
});

test('whitespace-only explicit REDIS_BACKEND stays memory even with env sentinels', () => {
  const loaded = loadWithSavedConfig(
    { REDIS_BACKEND: '   ', REDIS_SENTINELS: 'redis00.example:26379' },
    null,
    false,
  );
  assert.equal(loaded.error, undefined, loaded.error?.message);
  assert.equal(loaded.result!.redis.backend, 'memory');
});

test('saving a sentinel config without hosts persists the file (matches previous release)', () => {
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'save-'));
  const savedEnv = { ...process.env };
  clearRedisEnv();
  Object.assign(process.env, { DATA_DIR: dataDir });
  try {
    saveBootstrapConfig({ redis: { backend: 'sentinel' } } as Partial<BootstrapConfig>);
    const written = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'data', 'bootstrap.json'), 'utf8'),
    );
    assert.equal(written.redis.backend, 'sentinel');
  } finally {
    clearRedisEnv();
    Object.assign(process.env, savedEnv);
  }
});

// ---- Partial saves can be repaired; the boot refusal stays intact --------

/** Runs fn with DATA_DIR pointed at a fresh directory and an unlocked config. */
function withFreshDataDir<T>(fn: () => T): T {
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'data-'));
  const savedEnv = { ...process.env };
  clearRedisEnv();
  Object.assign(process.env, { DATA_DIR: dataDir });
  try {
    return fn();
  } finally {
    clearRedisEnv();
    Object.assign(process.env, savedEnv);
  }
}

function persistedBootstrapFile(): Record<string, any> {
  return JSON.parse(
    fs.readFileSync(path.join(process.env.DATA_DIR!, 'data', 'bootstrap.json'), 'utf8'),
  );
}

test('two-save repair: a second save completes a persisted partial sentinel config', () =>
  withFreshDataDir(() => {
    saveBootstrapConfig({ redis: { backend: 'sentinel', sentinelHosts: '' } } as Partial<BootstrapConfig>);
    saveBootstrapConfig({ redis: { sentinelHosts: 's1.example:26379' } } as Partial<BootstrapConfig>);
    const written = persistedBootstrapFile();
    assert.equal(written.redis.backend, 'sentinel');
    assert.equal(written.redis.sentinelHosts, 's1.example:26379');
    assert.doesNotThrow(() => assertRschHaTopology());
  }));

test('a partial sentinel save loads without throwing; the topology gate refuses it', () =>
  withFreshDataDir(() => {
    saveBootstrapConfig({ redis: { backend: 'sentinel', sentinelHosts: '' } } as Partial<BootstrapConfig>);
    assert.equal(getBootstrapConfig().redis.backend, 'sentinel');
    assert.throws(
      () => assertRschHaTopology(),
      (err: Error) => err.name === 'HaTopologyError' && err.message.includes(SENTINEL_REFUSAL),
    );
  }));

test('booting with a persisted partial sentinel file still refuses', () => {
  const loaded = loadWithSavedConfig({}, { redis: { backend: 'sentinel', sentinelHosts: '' } }, false);
  assert.ok(loaded.error, 'partial persisted sentinel config must refuse at boot');
  assert.ok(loaded.error!.message.includes(SENTINEL_REFUSAL));
});

test('whitespace-only saved sentinelHosts counts as empty and refuses at boot', () => {
  const loaded = loadWithSavedConfig({}, { redis: { backend: 'sentinel', sentinelHosts: '   ' } }, false);
  assert.ok(loaded.error, 'whitespace-only saved hosts must refuse');
  assert.ok(loaded.error!.message.includes(SENTINEL_REFUSAL));
});

test('the sentinel refusal is a HaTopologyError, so /api/ready reports ha_topology_invalid', () => {
  const loaded = loadWithSavedConfig({ REDIS_BACKEND: 'sentinel' }, null, false);
  assert.equal(loaded.error?.name, 'HaTopologyError');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Own file: the config cache is module state, so these run in a fresh process
// and are not answered from a config cached by an earlier test.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-ready-topo-'));
const RESET_KEYS = ['HA_MODE', 'REPLICAS', 'DATA_DIR', 'INFRA_CONFIG_LOCKED', 'AUTH_MODE', 'HOSTNAME', 'SEARXNG_URL', 'NEXT_RUNTIME'];

function clearEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('REDIS_') || RESET_KEYS.includes(key)) delete process.env[key];
  }
}

async function withEnvAsync<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  clearEnv();
  Object.assign(process.env, { DATA_DIR: fs.mkdtempSync(path.join(tmpDir, 'data-')) }, vars);
  try {
    return await fn();
  } finally {
    clearEnv();
    Object.assign(process.env, saved);
  }
}

// Sentinel without hosts is Redis not configured, so only an HA setup refuses it.

// ---- 4. /api/ready reports ha_topology_invalid through the real handler --

test('GET /api/ready reports no topology error for a single replica with empty sentinel hosts', () =>
  withEnvAsync({ REDIS_BACKEND: 'sentinel', DB_BACKEND: 'sqlite' }, async () => {
    const { GET } = await import('../src/app/api/ready/route');
    const body = (await (await GET()).json()) as { checks: Record<string, { status: string }> };
    assert.equal(body.checks.ha.status, 'ok');
  }));

test('GET /api/ready answers 503 with ha_topology_invalid for two replicas with empty sentinel hosts', () =>
  withEnvAsync({ REDIS_BACKEND: 'sentinel', DB_BACKEND: 'sqlite', REPLICAS: '2' }, async () => {
    const { GET } = await import('../src/app/api/ready/route');
    const res = await GET();
    const body = (await res.json()) as {
      checks: Record<string, { status: string; code?: string }>;
    };
    assert.equal(res.status, 503);
    assert.equal(body.checks.ha.status, 'error');
    assert.equal(body.checks.ha.code, 'ha_topology_invalid');
  }));

// ---- 5. Instrumentation register() refuses at startup -------------------

test('register() rejects with HaTopologyError for two replicas with empty sentinel hosts', () =>
  withEnvAsync({ REDIS_BACKEND: 'sentinel', NEXT_RUNTIME: 'nodejs', REPLICAS: '2' }, async () => {
    const { register } = await import('../src/instrumentation');
    const originalError = console.error;
    console.error = () => {};
    try {
      await assert.rejects(register(), (err: Error) => {
        assert.equal(err.name, 'HaTopologyError');
        assert.match(err.message, /cache backend is in-memory/);
        return true;
      });
    } finally {
      console.error = originalError;
    }
  }));

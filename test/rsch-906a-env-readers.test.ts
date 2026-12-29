import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-906a-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.SEED_DEFAULTS = 'false';

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const REPO_ROOT = path.resolve(__dirname, '..');

test('.env.example documents AUTH_SESSION_MAX_AGE_SECONDS, OLLAMA_BASE_URL, LOG_LEVEL, MCP_MAX_OUTPUT_CHARS, and PGHOST, and omits removed names', () => {
  const envExample = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');
  for (const name of [
    'AUTH_SESSION_MAX_AGE_SECONDS',
    'OLLAMA_BASE_URL',
    'LOG_LEVEL',
    'MCP_MAX_OUTPUT_CHARS',
    'PGHOST',
  ]) {
    assert.match(
      envExample,
      new RegExp(`^#?\\s*${name}=`, 'm'),
      `.env.example must document ${name}`,
    );
  }
  for (const removed of [
    'OLLAMA_API_URL',
    'OIDC_SESSION_TTL_SECONDS',
    'AF_RSCH_LOCAL_LOGIN_UNKNOWN_IP_RPM',
    'LOCAL_ADMIN_PASSWORD',
  ]) {
    assert.doesNotMatch(
      envExample,
      new RegExp(`^#?\\s*${removed}=`, 'm'),
      `.env.example must not document removed/unused ${removed}`,
    );
  }
});

test('.env.example includes every serviceEnv key once with no duplicates', async () => {
  const { serviceEnv } = await import('../src/lib/env');
  const envExample = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');
  const counts = new Map<string, number>();
  for (const line of envExample.split(/\r?\n/)) {
    const match = line.match(/^#?\s*([A-Z][A-Z0-9_]+)=/);
    if (!match?.[1]) continue;
    counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
  }
  for (const [name, count] of counts) {
    assert.equal(count, 1, `.env.example must list ${name} once (found ${count})`);
  }
  for (const key of Object.keys(serviceEnv.table)) {
    assert.ok(counts.has(key), `.env.example must document serviceEnv key ${key}`);
  }
});

test('target modules use core env readers instead of direct process.env reads', () => {
  const checks: Array<{ file: string; forbidden: RegExp }> = [
    { file: 'src/lib/logger.ts', forbidden: /process\.env\.LOG_LEVEL/ },
    { file: 'src/lib/mcp/server.ts', forbidden: /process\.env\.MCP_MAX_OUTPUT_CHARS/ },
    { file: 'src/lib/auth/apiKeys.ts', forbidden: /process\.env\.AF_RSCH_CENTRAL_KEY_DEFAULT_RPM/ },
    { file: 'src/lib/db/client.ts', forbidden: /process\.env\.DATA_DIR/ },
    { file: 'src/lib/auth/session.ts', forbidden: /process\.env\.HOSTNAME/ },
    { file: 'src/lib/auth/session.ts', forbidden: /\benv\.PUBLIC_URL\b/ },
  ];

  for (const { file, forbidden } of checks) {
    const src = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.equal(
      forbidden.test(src),
      false,
      `${file} should not read ${forbidden} directly; use @agent-fabric/core env readers`,
    );
  }
});

test('assertRschHaTopology supports *_FILE env vars via getEnvOrFile', async () => {
  const { assertRschHaTopology } = await import('../src/lib/db/client');
  const pghostFile = path.join(tmpDir, 'pghost');
  const redisFile = path.join(tmpDir, 'redis_url');
  fs.writeFileSync(pghostFile, 'pg.example.com\n', 'utf8');
  fs.writeFileSync(redisFile, 'redis://redis.example.com:6379\n', 'utf8');

  const topology = assertRschHaTopology({
    HA_MODE: 'true',
    REPLICAS: '2',
    PGHOST_FILE: pghostFile,
    REDIS_URL_FILE: redisFile,
  });

  assert.equal(topology.haMode, true);
  assert.equal(topology.replicas, 2);
});

test('resolveSessionSecret validates production secrets with core secret-validation', async () => {
  const { resolveSessionSecret } = await import('../src/lib/auth/session');
  assert.throws(
    () =>
      resolveSessionSecret({
        NODE_ENV: 'production',
        AUTH_SESSION_SECRET: 'short',
      }),
    /at least (16|32)/i,
  );
  assert.equal(
    resolveSessionSecret({
      NODE_ENV: 'production',
      AUTH_SESSION_SECRET: 'a-very-strong-session-secret-0123456789',
    }),
    'a-very-strong-session-secret-0123456789',
  );
});

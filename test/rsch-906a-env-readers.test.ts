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

test('.env.example documents OIDC_SESSION_TTL_SECONDS, OLLAMA_API_URL, LOG_LEVEL, MCP_MAX_OUTPUT_CHARS, and PGHOST', () => {
  const envExample = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');
  for (const name of [
    'OIDC_SESSION_TTL_SECONDS',
    'OLLAMA_API_URL',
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
  fs.writeFileSync(pghostFile, 'pg.internal\n', 'utf8');
  fs.writeFileSync(redisFile, 'redis://redis.internal:6379\n', 'utf8');

  const topology = assertRschHaTopology({
    HA_MODE: 'true',
    REPLICAS: '2',
    PGHOST_FILE: pghostFile,
    REDIS_URL_FILE: redisFile,
  });

  assert.equal(topology.ha, true);
  assert.equal(topology.backend, 'postgres');
  assert.equal(topology.cache, 'redis');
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

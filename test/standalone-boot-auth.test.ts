import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-standalone-boot-'));

const CLEAR_PREFIXES = [
  'DB_',
  'DATABASE_',
  'PG',
  'REDIS_',
  'S3_',
  'OIDC_',
  'LOCAL_ADMIN_',
  'OPENAI_',
  'OPENBAO_',
  'OTEL_',
  'AF_RSCH_ROLE_',
];

const CLEAR_KEYS = [
  'HA_MODE',
  'REPLICAS',
  'DATA_DIR',
  'INFRA_CONFIG_LOCKED',
  'AUTH_MODE',
  'AUTH_OPEN_DEV_ALLOW_REMOTE',
  'AUTH_SESSION_SECRET',
  'APP_ENCRYPTION_KEY',
  'HOSTNAME',
  'SEARXNG_URL',
  'AF_RSCH_SEARXNG_API_URL',
  'SERVICE_VERSION',
  'NEXT_RUNTIME',
  'NODE_ENV',
  'LOCAL_LOGIN_ENABLED',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GROQ_API_KEY',
  'OLLAMA_BASE_URL',
  'AF_KEYS_URL',
  'AF_KEYS_INTROSPECT_TOKEN',
];

const VALID_SESSION_SECRET = 'a'.repeat(64);
const VALID_ENCRYPTION_KEY = 'b'.repeat(64);

function clearEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (CLEAR_KEYS.includes(key) || CLEAR_PREFIXES.some((p) => key.startsWith(p))) {
      delete process.env[key];
    }
  }
}

async function withStandaloneEnv<T>(
  vars: Record<string, string>,
  fn: (dataDir: string) => Promise<T>,
): Promise<T> {
  const saved = { ...process.env };
  clearEnv();
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'data-'));
  Object.assign(process.env, { DATA_DIR: dataDir }, vars);
  const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
  const { closeDbConnections } = await import('../src/lib/db/client');
  const { resetMigrationsState } = await import('../src/lib/db/migrate');
  getBootstrapConfig(true);
  try {
    return await fn(dataDir);
  } finally {
    await closeDbConnections();
    resetMigrationsState();
    clearEnv();
    Object.assign(process.env, saved);
    getBootstrapConfig(true);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('standalone production boot without PG/Redis/S3/model/auth logs OIDC_*/LOCAL_ADMIN_* error and /api/ready returns 200', () =>
  withStandaloneEnv(
    {
      NEXT_RUNTIME: 'nodejs',
      NODE_ENV: 'production',
      HOSTNAME: '127.0.0.1',
      AUTH_SESSION_SECRET: VALID_SESSION_SECRET,
      APP_ENCRYPTION_KEY: VALID_ENCRYPTION_KEY,
    },
    async () => {
      const { register } = await import('../src/instrumentation');
      const { GET } = await import('../src/app/api/ready/route');

      const logChunks: string[] = [];
      const origStdoutWrite = process.stdout.write.bind(process.stdout);
      const origStderrWrite = process.stderr.write.bind(process.stderr);
      process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        logChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return origStdoutWrite(chunk, ...(rest as []));
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        logChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return origStderrWrite(chunk, ...(rest as []));
      }) as typeof process.stderr.write;
      try {
        await register();
      } finally {
        process.stdout.write = origStdoutWrite;
        process.stderr.write = origStderrWrite;
      }

      const loggedOutput = logChunks.join('');
      assert.ok(
        /OIDC_\*/.test(loggedOutput) && /LOCAL_ADMIN_\*/.test(loggedOutput),
        `Expected boot error log naming OIDC_* and LOCAL_ADMIN_*, got: ${loggedOutput}`,
      );

      const res = await GET();
      const body = (await res.json()) as {
        status: string;
        testLocalStateAllowed?: unknown;
        checks: Record<string, { status: string }>;
      };
      assert.equal(res.status, 200);
      assert.equal(body.status, 'ready');
      assert.equal('testLocalStateAllowed' in body, false);
      assert.equal(body.checks.secrets?.status, 'ok');
      assert.equal(body.checks.ha?.status, 'ok');
      assert.equal(body.checks.database?.status, 'ok');
      assert.equal(body.checks.migrations?.status, 'ok');
    },
  ));

test('production boot still fails on clear LOCAL_ADMIN_PASSWORD, open-dev on non-loopback bind, missing secrets, and HA without Redis', async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    await withStandaloneEnv(
      {
        NEXT_RUNTIME: 'nodejs',
        NODE_ENV: 'production',
        HOSTNAME: '127.0.0.1',
        AUTH_SESSION_SECRET: VALID_SESSION_SECRET,
        APP_ENCRYPTION_KEY: VALID_ENCRYPTION_KEY,
        LOCAL_ADMIN_PASSWORD: 'some-clear-password-1234',
      },
      async () => {
        const { register } = await import('../src/instrumentation');
        await assert.rejects(register(), /LOCAL_ADMIN_PASSWORD_HASH/);
      },
    );

    await withStandaloneEnv(
      {
        NEXT_RUNTIME: 'nodejs',
        NODE_ENV: 'production',
        HOSTNAME: '0.0.0.0',
        AUTH_MODE: 'open-dev',
        AUTH_SESSION_SECRET: VALID_SESSION_SECRET,
        APP_ENCRYPTION_KEY: VALID_ENCRYPTION_KEY,
      },
      async () => {
        const { register } = await import('../src/instrumentation');
        await assert.rejects(register(), { name: 'AuthConfigurationError' });
      },
    );

    await withStandaloneEnv(
      {
        NEXT_RUNTIME: 'nodejs',
        NODE_ENV: 'production',
        HOSTNAME: '127.0.0.1',
        APP_ENCRYPTION_KEY: VALID_ENCRYPTION_KEY,
      },
      async () => {
        const { register } = await import('../src/instrumentation');
        await assert.rejects(register(), /AUTH_SESSION_SECRET/);
      },
    );

    await withStandaloneEnv(
      {
        NEXT_RUNTIME: 'nodejs',
        NODE_ENV: 'production',
        HOSTNAME: '127.0.0.1',
        AUTH_SESSION_SECRET: VALID_SESSION_SECRET,
        APP_ENCRYPTION_KEY: VALID_ENCRYPTION_KEY,
        REPLICAS: '2',
      },
      async () => {
        const { register } = await import('../src/instrumentation');
        await assert.rejects(register(), { name: 'HaTopologyError' });
      },
    );
  } finally {
    console.error = originalError;
  }
});

test('with nothing configured, REST, MCP, A2A, AG-UI, and /api/v1 refuse anonymous calls (401/403) and /api/ready is 200', () =>
  withStandaloneEnv(
    {
      NEXT_RUNTIME: 'nodejs',
      NODE_ENV: 'production',
      HOSTNAME: '127.0.0.1',
      AUTH_SESSION_SECRET: VALID_SESSION_SECRET,
      APP_ENCRYPTION_KEY: VALID_ENCRYPTION_KEY,
    },
    async () => {
      const { register } = await import('../src/instrumentation');
      const originalError = console.error;
      console.error = () => {};
      try {
        await register();
      } finally {
        console.error = originalError;
      }

      const readyRes = await (await import('../src/app/api/ready/route')).GET();
      assert.equal(readyRes.status, 200);

      const assertRefused = async (label: string, response: Response) => {
        assert.ok(
          response.status === 401 || response.status === 403,
          `${label}: expected 401 or 403, got ${response.status}`,
        );
      };

      const chats = await import('../src/app/api/chats/route');
      await assertRefused('GET /api/chats', await chats.GET(new Request('http://127.0.0.1/api/chats')));

      const chatMessages = await import('../src/app/api/chat-messages/route');
      await assertRefused(
        'POST /api/chat-messages',
        await chatMessages.POST(
          new Request('http://127.0.0.1/api/chat-messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ content: 'anon' }),
          }),
        ),
      );

      const settings = await import('../src/app/api/settings/route');
      await assertRefused('GET /api/settings', await settings.GET(new Request('http://127.0.0.1/api/settings')));
      await assertRefused(
        'PATCH /api/settings',
        await settings.PATCH(
          new Request('http://127.0.0.1/api/settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          }),
        ),
      );

      const keys = await import('../src/app/api/keys/route');
      await assertRefused('GET /api/keys', await keys.GET(new Request('http://127.0.0.1/api/keys')));
      await assertRefused(
        'POST /api/keys',
        await keys.POST(
          new Request('http://127.0.0.1/api/keys', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'anon-key' }),
          }),
        ),
      );

      const localUsers = await import('../src/app/api/auth/local-users/route');
      await assertRefused(
        'GET /api/auth/local-users',
        await localUsers.GET(new Request('http://127.0.0.1/api/auth/local-users')),
      );
      await assertRefused(
        'POST /api/auth/local-users',
        await localUsers.POST(
          new Request('http://127.0.0.1/api/auth/local-users', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'hacker', password: 'Password1234!', role: 'admin' }),
          }),
        ),
      );

      const providers = await import('../src/app/api/providers/route');
      await assertRefused(
        'GET /api/providers',
        await providers.GET(new Request('http://127.0.0.1/api/providers')),
      );
      await assertRefused(
        'POST /api/providers',
        await providers.POST(
          new Request('http://127.0.0.1/api/providers', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'anon' }),
          }),
        ),
      );

      const agents = await import('../src/app/api/agents/route');
      await assertRefused('GET /api/agents', await agents.GET(new Request('http://127.0.0.1/api/agents')));

      const mcp = await import('../src/app/api/mcp/route');
      await assertRefused(
        'POST /api/mcp',
        await mcp.POST(
          new Request('http://127.0.0.1/api/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
          }),
        ),
      );

      const a2a = await import('../src/app/api/a2a/route');
      await assertRefused(
        'POST /api/a2a',
        await a2a.POST(
          new Request('http://127.0.0.1/api/a2a', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params: {} }),
          }),
        ),
      );

      const agui = await import('../src/app/api/ag-ui/route');
      await assertRefused(
        'POST /api/ag-ui',
        await agui.POST(
          new Request('http://127.0.0.1/api/ag-ui', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ threadId: 't1', runId: 'r1', messages: [] }),
          }),
        ),
      );

      const aguiMode = await import('../src/app/api/ag-ui/[mode]/route');
      await assertRefused(
        'POST /api/ag-ui/balanced',
        await aguiMode.POST(
          new Request('http://127.0.0.1/api/ag-ui/balanced', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ threadId: 't1', runId: 'r1', messages: [] }),
          }),
          { params: Promise.resolve({ mode: 'balanced' }) },
        ),
      );

      const v1Chat = await import('../src/app/api/v1/chat/completions/route');
      await assertRefused(
        'POST /api/v1/chat/completions',
        await v1Chat.POST(
          new Request('http://127.0.0.1/api/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'af-rsch-balanced', messages: [{ role: 'user', content: 'hi' }] }),
          }),
        ),
      );

      const v1Models = await import('../src/app/api/v1/models/route');
      await assertRefused(
        'GET /api/v1/models',
        await v1Models.GET(new Request('http://127.0.0.1/api/v1/models')),
      );
    },
  ));

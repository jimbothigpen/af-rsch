import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pgUrl =
  process.env.TEST_DATABASE_URL ||
  process.env.TEST_POSTGRES_URL ||
  process.env.DATABASE_URL;

// Own file: the config cache is module state, so these run in a fresh process
// and are not answered from a config cached by an earlier test.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-ready-topo-'));
const RESET_KEYS = [
  'HA_MODE',
  'REPLICAS',
  'DATA_DIR',
  'INFRA_CONFIG_LOCKED',
  'AUTH_MODE',
  'HOSTNAME',
  'SEARXNG_URL',
  'AF_RSCH_SEARXNG_API_URL',
  'SERVICE_VERSION',
  'NEXT_RUNTIME',
  'NODE_ENV',
  'DB_BACKEND',
  'DB_SSL',
  'DATABASE_URL',
  'APP_ENCRYPTION_KEY',
  'AF_TEST_ALLOW_LOCAL_STATE',
];

function clearEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('REDIS_') || RESET_KEYS.includes(key)) delete process.env[key];
  }
}

async function withEnvAsync<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  clearEnv();
  Object.assign(process.env, { DATA_DIR: fs.mkdtempSync(path.join(tmpDir, 'data-')) }, vars);
  const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
  getBootstrapConfig(true);
  try {
    return await fn();
  } finally {
    clearEnv();
    Object.assign(process.env, saved);
    getBootstrapConfig(true);
  }
}

// Sentinel without hosts is Redis not configured, so only an HA setup refuses it.

// ---- 4. /api/ready reports ha_topology_invalid through the real handler --

test('GET /api/ready reports no topology error for a single replica with empty sentinel hosts', () =>
  withEnvAsync({ REDIS_BACKEND: 'sentinel', DB_BACKEND: 'sqlite' }, async () => {
    const { GET } = await import('../src/app/api/ready/route');
    const body = (await (await GET()).json()) as { checks: Record<string, { status: string }> };
    assert.ok(body.checks.ha);
    assert.equal(body.checks.ha.status, 'ok');
  }));

test('GET /api/ready answers 503 with not_ready and ha error for two replicas with empty sentinel hosts', () =>
  withEnvAsync({ REDIS_BACKEND: 'sentinel', DB_BACKEND: 'sqlite', REPLICAS: '2' }, async () => {
    const { GET } = await import('../src/app/api/ready/route');
    const res = await GET();
    const body = (await res.json()) as {
      status: string;
      checks: Record<string, { status: string; critical?: boolean }>;
    };
    assert.equal(res.status, 503);
    assert.equal(body.status, 'not_ready');
    assert.ok(body.checks.ha);
    assert.equal(body.checks.ha.status, 'error');
    assert.equal(body.checks.ha.critical, true);
  }));

// ---- 5. Instrumentation register() refuses at startup -------------------

test('register() rejects with HaTopologyError for two replicas with empty sentinel hosts', () =>
  withEnvAsync({ REDIS_BACKEND: 'sentinel', NEXT_RUNTIME: 'nodejs', REPLICAS: '2' }, async () => {
    const { register } = await import('../src/instrumentation');
    const { closeDbConnections } = await import('../src/lib/db/client');
    const { resetMigrationsState } = await import('../src/lib/db/migrate');
    const { getBootstrapConfig } = await import('../src/lib/config/bootstrap');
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
      await closeDbConnections();
      resetMigrationsState();
      getBootstrapConfig(true);
    }
  }));

test(
  'register() rejects with HaTopologyError in HA mode when Redis is missing from env and database',
  { skip: !pgUrl },
  async () => {
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgUrl });
    await admin.connect();
    const dbName = `ha_topo_missing_${Date.now().toString(36)}`;
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(pgUrl!);
    url.pathname = `/${dbName}`;
    try {
      await withEnvAsync(
        {
          NEXT_RUNTIME: 'nodejs',
          DB_BACKEND: 'postgres',
          DATABASE_URL: url.href,
          DB_SSL: 'disable',
          REPLICAS: '2',
          APP_ENCRYPTION_KEY:
            '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
        async () => {
          const { register } = await import('../src/instrumentation');
          const { closeDbConnections } = await import('../src/lib/db/client');
          const { resetMigrationsState } = await import('../src/lib/db/migrate');
          const { getBootstrapConfig } = await import(
            '../src/lib/config/bootstrap'
          );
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
            await closeDbConnections();
            resetMigrationsState();
            getBootstrapConfig(true);
          }
        },
      );
    } finally {
      await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
      await admin.end();
    }
  },
);

test(
  'register() rejects in HA mode on PostgreSQL when Redis settings are only stored in the database',
  { skip: !pgUrl },
  async () => {
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgUrl });
    await admin.connect();
    const dbName = `ha_topo_ok_${Date.now().toString(36)}`;
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(pgUrl!);
    url.pathname = `/${dbName}`;
    try {
      await withEnvAsync(
        {
          NEXT_RUNTIME: 'nodejs',
          DB_BACKEND: 'postgres',
          DATABASE_URL: url.href,
          DB_SSL: 'disable',
          REPLICAS: '2',
          AUTH_MODE: 'open-dev',
          HOSTNAME: '127.0.0.1',
          APP_ENCRYPTION_KEY:
            '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
        async () => {
          const { getBootstrapConfig, getDbInfraStore } = await import(
            '../src/lib/config/bootstrap'
          );
          const { closeDbConnections } = await import('../src/lib/db/client');
          const { resetMigrationsState, runMigrations } = await import(
            '../src/lib/db/migrate'
          );
          // Seed as a single replica: createDbClient refuses HA without Redis in the env.
          delete process.env.REPLICAS;
          await runMigrations();
          await getDbInfraStore().save({
            redis: {
              backend: 'standalone',
              url: 'redis://127.0.0.1:6379/0',
            },
          });
          await closeDbConnections();
          resetMigrationsState();
          process.env.REPLICAS = '2';
          getBootstrapConfig(true);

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
            await closeDbConnections();
            resetMigrationsState();
            getBootstrapConfig(true);
          }
        },
      );
    } finally {
      await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
      await admin.end();
    }
  },
);

test(
  'register() succeeds in HA mode on PostgreSQL when REDIS_URL is in the environment',
  { skip: !pgUrl },
  async () => {
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgUrl });
    await admin.connect();
    const dbName = `ha_topo_env_${Date.now().toString(36)}`;
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(pgUrl!);
    url.pathname = `/${dbName}`;
    try {
      await withEnvAsync(
        {
          NEXT_RUNTIME: 'nodejs',
          DB_BACKEND: 'postgres',
          DATABASE_URL: url.href,
          DB_SSL: 'disable',
          REPLICAS: '2',
          AUTH_MODE: 'open-dev',
          HOSTNAME: '127.0.0.1',
          REDIS_URL: 'redis://127.0.0.1:6379/0',
          APP_ENCRYPTION_KEY:
            '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
        async () => {
          const { getBootstrapConfig } = await import(
            '../src/lib/config/bootstrap'
          );
          const { closeDbConnections } = await import('../src/lib/db/client');
          const { resetMigrationsState } = await import(
            '../src/lib/db/migrate'
          );
          const { stopRagRefreshScheduler } = await import(
            '../src/lib/rag/scheduler'
          );
          const { register } = await import('../src/instrumentation');
          try {
            await register();
            assert.equal(getBootstrapConfig().redis.backend, 'standalone');
            assert.equal(getBootstrapConfig().dbBackend, 'postgres');
          } finally {
            stopRagRefreshScheduler();
            await closeDbConnections();
            resetMigrationsState();
            getBootstrapConfig(true);
          }
        },
      );
    } finally {
      await admin.query(`DROP DATABASE ${dbName} WITH (FORCE)`);
      await admin.end();
    }
  },
);

test('the HA check follows createDbClient: REDIS_BACKEND=memory is not a shared Redis', async () => {
  const { assertRschHaTopology } = await import('../src/lib/db/client');
  assert.throws(
    () =>
      assertRschHaTopology({
        DB_BACKEND: 'postgres',
        REDIS_URL: 'redis://127.0.0.1:6379/0',
        REDIS_BACKEND: 'memory',
        REPLICAS: '2',
      }),
    { name: 'HaTopologyError', message: /cache backend is in-memory/ },
  );
});

test('register() no longer refuses production for an unset DATABASE_URL (core 0.4.28)', () =>
  withEnvAsync({ NEXT_RUNTIME: 'nodejs', NODE_ENV: 'production' }, async () => {
    const { register } = await import('../src/instrumentation');
    const originalError = console.error;
    console.error = () => {};
    try {
      // The next gate, authentication, is the one that refuses.
      await assert.rejects(register(), { name: 'AuthConfigurationError' });
    } finally {
      console.error = originalError;
    }
  }));

// ---- 6. Readiness degraded, DB recovery, and unified resolveVersion() ---

test('GET /api/ready answers 200 with status degraded when an optional dependency is down', () =>
  withEnvAsync(
    { DB_BACKEND: 'sqlite', AF_RSCH_SEARXNG_API_URL: 'http://127.0.0.1:1' },
    async () => {
      const { closeDbConnections } = await import('../src/lib/db/client');
      const { resetMigrationsState, runMigrations } = await import(
        '../src/lib/db/migrate'
      );
      const { default: configManager } = await import('../src/lib/config');
      const { GET } = await import('../src/app/api/ready/route');
      try {
        await runMigrations();
        await configManager.updateConfig(
          'search.searxngURL',
          'http://127.0.0.1:1',
        );
        const res = await GET();
        const body = (await res.json()) as {
          status: string;
          checks: Record<string, { status: string; critical?: boolean }>;
        };
        assert.equal(res.status, 200);
        assert.equal(body.status, 'degraded');
        assert.equal(body.checks.searxng?.status, 'error');
        assert.equal(body.checks.searxng?.critical, false);
        assert.equal(body.checks.database?.status, 'ok');
        assert.equal(body.checks.migrations?.status, 'ok');
      } finally {
        await configManager
          .updateConfig('search.searxngURL', '')
          .catch(() => {});
        await closeDbConnections();
        resetMigrationsState();
      }
    },
  ));

test('GET /api/ready recovers without a restart when database is away at start and then comes back', async () => {
  const blockedDataDir = path.join(tmpDir, `db-away-${Date.now()}`);
  fs.writeFileSync(blockedDataDir, 'not-a-directory');

  const saved = { ...process.env };
  clearEnv();
  Object.assign(process.env, {
    DB_BACKEND: 'sqlite',
    DATA_DIR: blockedDataDir,
  });

  const { closeDbConnections } = await import('../src/lib/db/client');
  const { resetMigrationsState } = await import('../src/lib/db/migrate');
  const { GET } = await import('../src/app/api/ready/route');

  try {
    await closeDbConnections();
    resetMigrationsState();

    const firstRes = await GET();
    const firstBody = (await firstRes.json()) as {
      status: string;
      checks: Record<string, { status: string; critical?: boolean }>;
    };
    assert.equal(firstRes.status, 503);
    assert.equal(firstBody.status, 'not_ready');
    assert.equal(firstBody.checks.database?.status, 'error');
    assert.equal(firstBody.checks.migrations?.status, 'error');

    // Bring the database back without restarting the process.
    fs.unlinkSync(blockedDataDir);
    fs.mkdirSync(blockedDataDir, { recursive: true });

    const secondRes = await GET();
    const secondBody = (await secondRes.json()) as {
      status: string;
      checks: Record<string, { status: string; critical?: boolean }>;
    };
    assert.equal(secondRes.status, 200);
    assert.equal(secondBody.status, 'ready');
    assert.equal(secondBody.checks.database?.status, 'ok');
    assert.equal(secondBody.checks.migrations?.status, 'ok');
  } finally {
    await closeDbConnections();
    resetMigrationsState();
    clearEnv();
    Object.assign(process.env, saved);
  }
});

test('resolveVersion() drives the same version across health, capabilities, openapi, and mcp replies', () =>
  withEnvAsync(
    { DB_BACKEND: 'sqlite', SERVICE_VERSION: '2.4.6-test' },
    async () => {
      const { closeDbConnections } = await import('../src/lib/db/client');
      const { resetMigrationsState, runMigrations } = await import(
        '../src/lib/db/migrate'
      );
      try {
        await runMigrations();
        const { createApiKey } = await import('../src/lib/auth/apiKeys');
        const { token } = await createApiKey(
          {
            name: 'version-check',
            scopes: ['rsch:rag:read'],
          },
          {
            userId: 'version-check-user',
            role: 'admin',
            tenantId: 'default',
            groups: [],
            oidcEnabled: false,
          },
        );

        const { GET: healthGet } = await import('../src/app/api/health/route');
        const { GET: capsGet } = await import(
          '../src/app/api/capabilities/route'
        );
        const { GET: openapiGet } = await import(
          '../src/app/api/openapi.json/route'
        );
        const { POST: mcpPost } = await import('../src/app/api/mcp/route');

        const healthBody = (await (await healthGet()).json()) as {
          version: string;
        };
        const capsBody = (await (await capsGet()).json()) as {
          version: string;
        };
        const openapiBody = (await (await openapiGet()).json()) as {
          info: { version: string };
        };

        const mcpRes = await mcpPost(
          new Request('http://localhost/api/mcp', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: {
                protocolVersion: '2025-03-26',
                capabilities: {},
                clientInfo: { name: 'test-client', version: '1.0.0' },
              },
            }),
          }),
        );
        assert.equal(mcpRes.status, 200);
        const mcpText = await mcpRes.text();
        const mcpJsonLine = mcpText.startsWith('{')
          ? mcpText
          : mcpText
              .split('\n')
              .find((line) => line.startsWith('data: '))
              ?.slice(6) ?? '';
        const mcpBody = JSON.parse(mcpJsonLine) as {
          result: { serverInfo: { version: string } };
        };

        assert.equal(healthBody.version, '2.4.6-test');
        assert.equal(capsBody.version, '2.4.6-test');
        assert.equal(openapiBody.info.version, '2.4.6-test');
        assert.equal(mcpBody.result.serverInfo.version, '2.4.6-test');
      } finally {
        await closeDbConnections();
        resetMigrationsState();
      }
    },
  ));

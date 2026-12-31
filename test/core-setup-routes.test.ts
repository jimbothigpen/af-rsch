import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, test, vi } from 'vitest';

// OIDC sign-in settings, the discovery test, the infrastructure settings and
// first-run setup on core's addresses.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-setup-routes-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.APP_ENCRYPTION_KEY = 'setup-routes-test-key-0123456789abcdef';
process.env.AUTH_SESSION_SECRET = 'setup-routes-session-secret-0123456789';
process.env.PUBLIC_URL = 'http://localhost:3000';

import configManager from '../src/lib/config';
import { getOidcConfig } from '../src/lib/auth/config';
import { createApiKey } from '../src/lib/auth/apiKeys';
import { SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { logger } from '../src/lib/logger';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';

const ORIGIN = 'http://localhost:3000';
const tokens = { admin: '', configWrite: '', search: '' };

beforeAll(async () => {
  await runMigrations();
  const key = async (name: string, scopes: string[]) =>
    (await createApiKey({ name, scopes, rateLimitRpm: 1000 }, SYSTEM_ADMIN_ACTOR)).token;
  tokens.admin = await key('admin', ['rsch:admin']);
  tokens.configWrite = await key('config-write', ['rsch:config:write']);
  tokens.search = await key('search', ['rsch:search:read']);
});

afterAll(async () => {
  await closeDbConnections();
  resetMigrationsState();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function req(url: string, token: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}${url}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const settings = () => import('../src/app/api/settings/route');
const oidcTests = () => import('../src/app/api/oidc-tests/route');
const infra = () => import('../src/app/api/infra-settings/route');
const infraTest = () => import('../src/app/api/infra-settings/test/route');

/** The audit lines written while `run` ran. */
async function audited(run: () => Promise<void>) {
  const info = vi.spyOn(logger, 'info');
  try {
    await run();
    return info.mock.calls
      .filter(([message]) => message === 'audit')
      .map(([, record]) => record as Record<string, unknown>);
  } finally {
    info.mockRestore();
  }
}

test('the old addresses are gone', () => {
  for (const file of ['admin/auth', 'admin/auth/test', 'admin/infra', 'admin/infra/test', 'config/setup-complete']) {
    assert.equal(fs.existsSync(path.join('src/app/api', file, 'route.ts')), false, file);
  }
});

test('OIDC settings: an admin reads and saves them, and a masked secret is kept', async () => {
  const { GET, PATCH } = await settings();
  const oidc = { issuer: 'https://id.example.com', clientId: 'af-rsch', clientSecret: 'stored-client-secret' };
  const lines = await audited(async () => {
    const saved = await PATCH(req('/api/settings', tokens.admin, 'PATCH', { auth: { oidc } }));
    assert.equal(saved.status, 200, await saved.clone().text());
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.resource, '/api/settings');
  assert.equal(JSON.stringify(lines).includes(oidc.clientSecret), false);

  const read = await (await GET(req('/api/settings', tokens.admin))).json();
  assert.equal(read.values.auth.oidc.clientSecret, '********');
  assert.equal(read.values.auth.oidc.issuer, oidc.issuer);

  const resaved = await PATCH(
    req('/api/settings', tokens.admin, 'PATCH', {
      auth: { oidc: { ...read.values.auth.oidc, clientId: 'renamed' } },
    }),
  );
  assert.equal(resaved.status, 200);
  assert.equal(getOidcConfig().clientId, 'renamed');
  assert.equal(getOidcConfig().clientSecret, oidc.clientSecret);
});

test('OIDC settings: rsch:config:write does not reach them', async () => {
  const { PATCH } = await settings();
  const res = await PATCH(req('/api/settings', tokens.configWrite, 'PATCH', { auth: { oidc: {} } }));
  assert.equal(res.status, 403);
});

test('setup is completed through /api/settings', async () => {
  const { PATCH } = await settings();
  const body = { setupComplete: { value: true } };
  assert.equal((await PATCH(req('/api/settings', tokens.search, 'PATCH', body))).status, 403);
  assert.equal(configManager.isSetupComplete(), false);
  const lines = await audited(async () => {
    const res = await PATCH(req('/api/settings', tokens.configWrite, 'PATCH', body));
    assert.equal(res.status, 200, await res.clone().text());
  });
  assert.equal(lines.length, 1);
  assert.equal(configManager.isSetupComplete(), true);
  await configManager.hydrateFromDatabase(true);
  assert.equal(configManager.isSetupComplete(), true);
});

test('OIDC discovery test: admins only, same-origin, and public addresses only', async () => {
  const { POST } = await oidcTests();
  const issuer = { issuer: 'https://127.0.0.1/' };
  assert.equal((await POST(req('/api/oidc-tests', tokens.configWrite, 'POST', issuer))).status, 403);
  const crossSite = await POST(
    req('/api/oidc-tests', tokens.admin, 'POST', issuer, {
      cookie: `${SESSION_COOKIE_NAME}=x`,
      origin: 'http://evil.example',
    }),
  );
  assert.equal(crossSite.status, 403);
  assert.equal((await POST(req('/api/oidc-tests', tokens.admin, 'POST', {}))).status, 400);
  const res = await POST(req('/api/oidc-tests', tokens.admin, 'POST', issuer));
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.ok, false);
  assert.match(result.error, /private or reserved address/i);
});

test('infrastructure settings: read with status, for admins and rsch:config:write', async () => {
  const { GET } = await infra();
  assert.equal((await GET(req('/api/infra-settings', tokens.search))).status, 403);
  const res = await GET(req('/api/infra-settings', tokens.configWrite));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.config.locked, false);
  assert.equal(body.status.database.ok, true);
  assert.ok(body.status.redis);
  assert.ok(body.status.storage);
});

test('infrastructure settings: a save is audited and masked values keep what is stored', async () => {
  const { POST, PATCH } = await infra();
  const url = 'postgresql://rsch:db-pass@db.example.com:5432/rsch';
  const lines = await audited(async () => {
    const res = await POST(
      req('/api/infra-settings', tokens.configWrite, 'POST', {
        postgres: { url },
        s3: { secretKey: 's3-secret' },
      }),
    );
    assert.equal(res.status, 200, await res.clone().text());
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.resource, '/api/infra-settings');
  assert.equal(lines[0]!.action, 'infra_config.update');
  assert.equal(lines[0]!.outcome, 'success');

  // The page sends the address back as it got it: masked.
  const res = await PATCH(
    req('/api/infra-settings', tokens.configWrite, 'PATCH', {
      postgres: { url: '********', poolMax: 7 },
      s3: { secretKey: '********' },
    }),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.restartRequired, true);
  assert.equal(body.config.postgres.url, '********');
  assert.equal(body.config.s3.secretKey, '********');
  const stored = getBootstrapConfig(true);
  assert.equal(stored.postgres.url, url);
  assert.equal(stored.postgres.poolMax, 7);
  assert.equal(stored.s3.secretKey, 's3-secret');
});

test('infrastructure settings: a locked service refuses a save', async () => {
  const { POST } = await infra();
  process.env.INFRA_CONFIG_LOCKED = '1';
  try {
    const res = await POST(req('/api/infra-settings', tokens.admin, 'POST', {}));
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'infra_config_locked');
  } finally {
    delete process.env.INFRA_CONFIG_LOCKED;
  }
});

test('infrastructure settings: a failed save is audited and hides the cause', async () => {
  const { POST } = await infra();
  const lines = await audited(async () => {
    const res = await POST(
      req('/api/infra-settings', tokens.admin, 'POST', { redis: { backend: 'bad-backend' } }),
    );
    assert.equal(res.status, 503);
    assert.equal((await res.text()).includes('bad-backend'), false);
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.outcome, 'failure');
});

test('connection test: runs the named target and refuses any other', async () => {
  const { POST } = await infraTest();
  const url = '/api/infra-settings/test';
  assert.equal((await POST(req(url, tokens.search, 'POST', { target: 'redis' }))).status, 403);
  assert.equal((await POST(req(url, tokens.configWrite, 'POST', { target: 'nope' }))).status, 400);
  const res = await POST(req(url, tokens.configWrite, 'POST', { target: 'redis', config: { backend: 'memory' } }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
});

test('connection test: PostgreSQL answers with its version, apart from the service pool', async () => {
  const exec = promisify(execFile);
  const pgBin = '/usr/lib/postgresql/18/bin';
  const env = { PATH: process.env.PATH, HOME: tmpDir } as unknown as NodeJS.ProcessEnv;
  const data = path.join(tmpDir, 'pg');
  const port = await new Promise<number>((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
  const { POST } = await infraTest();
  const probe = async () => {
    const res = await POST(
      req('/api/infra-settings/test', tokens.admin, 'POST', {
        target: 'postgres',
        config: {
          url: `postgresql://postgres@127.0.0.1:${port}/postgres`,
          sslMode: 'disable',
        },
      }),
    );
    assert.equal(res.status, 200);
    return res.json();
  };

  const down = await probe();
  assert.equal(down.ok, false);
  assert.match(down.error, /ECONNREFUSED/);

  await exec(`${pgBin}/initdb`, ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-locale'], { env });
  await exec(
    `${pgBin}/pg_ctl`,
    ['-D', data, '-l', path.join(tmpDir, 'pg.log'), '-o', `-h 127.0.0.1 -p ${port} -k ''`, '-w', 'start'],
    { env },
  );
  // The service's own parts must not be mixed into the typed address.
  process.env.DB_HOST = 'service-db.invalid';
  try {
    const up = await probe();
    assert.equal(up.ok, true, up.error);
    assert.match(up.version, /PostgreSQL 18/);
    assert.deepEqual(up.extensions, {});
  } finally {
    delete process.env.DB_HOST;
    await exec(`${pgBin}/pg_ctl`, ['-D', data, '-m', 'immediate', '-w', 'stop'], { env });
  }
});

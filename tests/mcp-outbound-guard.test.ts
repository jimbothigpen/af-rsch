import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { SafeFetchError } from '@agent-fabric/core/net';

const tmpDir = fs.mkdtempSync('/var/tmp/af-rsch-mcp-guard-');
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
delete process.env.SCRAPER_ALLOW_INTERNAL_URLS;
delete process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS;

const PUBLIC_IP = '93.184.216.34';

test('assertMcpServerUrlSafe: blocks metadata, loopback, and IPv6-embedded destinations', async () => {
  const { assertMcpServerUrlSafe } = await import('../src/lib/mcp/client');

  for (const url of [
    'http://169.254.169.254/',
    'http://169.254.169.254/latest/meta-data',
    'http://[::ffff:169.254.169.254]/latest/meta-data',
    'http://[64:ff9b::a9fe:a9fe]/latest/meta-data',
  ]) {
    await assert.rejects(
      () => assertMcpServerUrlSafe(url),
      (err: unknown) =>
        err instanceof SafeFetchError &&
        (err.code === 'blocked_address' || err.code === 'dns_failed'),
      `${url} must be fail-closed before a request`,
    );
  }
});

test('assertMcpServerUrlSafe: rejects loopback and empty-port loopback', async () => {
  const { assertMcpServerUrlSafe } = await import('../src/lib/mcp/client');

  for (const url of [
    'http://127.0.0.1/',
    'http://127.0.0.1:',
    'http://127.0.0.1:8080/mcp',
  ]) {
    await assert.rejects(
      () => assertMcpServerUrlSafe(url),
      (err: unknown) =>
        err instanceof SafeFetchError && err.code === 'blocked_address',
      `${url} must be blocked`,
    );
  }
});

test('assertMcpServerUrlSafe: public IP literal passes protocol/format validation', async () => {
  const { assertMcpServerUrlSafe } = await import('../src/lib/mcp/client');
  await assertMcpServerUrlSafe(`http://${PUBLIC_IP}/`);
});

test('assertMcpServerUrlSafe: operator allowlist reaches internal hosts', async () => {
  const { assertMcpServerUrlSafe } = await import('../src/lib/mcp/client');
  process.env.SCRAPER_ALLOW_INTERNAL_URLS = 'true';
  try {
    await assertMcpServerUrlSafe('http://127.0.0.1:8080/mcp');
  } finally {
    delete process.env.SCRAPER_ALLOW_INTERNAL_URLS;
  }
});

test('createMcpClientServer: private URL is rejected before DB insert', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();

  const { createMcpClientServer, listMcpClientServers } =
    await import('../src/lib/mcp/client');

  await assert.rejects(
    () =>
      createMcpClientServer({
        name: 'ssrf-mcp',
        url: 'http://169.254.169.254/latest/meta-data',
      }),
    (err: unknown) =>
      err instanceof SafeFetchError && err.code === 'blocked_address',
    'private URL must throw before the DB insert',
  );

  const after = await listMcpClientServers();
  assert.equal(
    after.filter((s) => s.name === 'ssrf-mcp').length,
    0,
    'rejected server must never be persisted',
  );
});

test('mcp-servers/test route: returns 400 for a private URL', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();

  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { POST } = await import('../src/app/api/mcp-servers/test/route');

  const { token } = await createApiKey(
    { name: 'mcp-guard', scopes: ['search'], rateLimitRpm: 1000 },
    SYSTEM_ADMIN_ACTOR,
  );

  const res = await POST(
    new Request('http://localhost:3000/api/mcp-servers/test', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data' }),
    }),
  );

  assert.equal(res.status, 400, 'private URL must return 400');
  const body = (await res.json()) as { error?: string; message?: string };
  assert.equal(body.error, 'blocked_address');
  assert.match(body.message ?? '', /private or reserved|not allowed/i);
});

test('MCP transport refuses metadata even with operator internal access', async () => {
  const { discoverMcpServerTools } = await import('../src/lib/mcp/client');
  process.env.SCRAPER_ALLOW_INTERNAL_URLS = 'true';
  try {
    await assert.rejects(
      () =>
        discoverMcpServerTools({
          url: 'http://169.254.169.254/latest/meta-data',
        }),
      (err: unknown) =>
        err instanceof Error &&
        err.name === 'SafeFetchError' &&
        'code' in err &&
        err.code === 'blocked_address',
    );
  } finally {
    delete process.env.SCRAPER_ALLOW_INTERNAL_URLS;
  }
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

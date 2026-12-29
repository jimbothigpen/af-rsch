/** MCP servers are managed at core's addresses, by API key and without the web UI. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { onTestFinished, test } from 'vitest';
import { NextRequest } from 'next/server';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-mcp-api-'));
Object.assign(process.env, {
  DATA_DIR: tmpDir,
  DB_BACKEND: 'sqlite',
  AUTH_MODE: 'local',
  OIDC_ENABLED: 'false',
  UI_ENABLED: 'false',
  REDIS_ENABLED: 'false',
  S3_ENABLED: 'false',
  APP_ENCRYPTION_KEY: 'a'.repeat(64),
  SCRAPER_ALLOWED_INTERNAL_HOSTS: '127.0.0.1',
});

const ORIGIN = 'http://localhost:3000';
const SECRET = 'Bearer mcp-api-secret';

test('add, change, test and remove by API key with UI_ENABLED=false', async () => {
  const seen: string[] = [];
  const fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      seen.push(String(req.headers.authorization ?? ''));
      const rpc = raw ? JSON.parse(raw) : {};
      if (req.method !== 'POST') return void res.writeHead(405).end();
      if (rpc.id === undefined) return void res.writeHead(202).end();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: rpc.method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
          : { tools: [{ name: 'list_docs', inputSchema: { type: 'object' } }] },
      }));
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/mcp`;

  const { runMigrations, resetMigrationsState } = await import('../src/lib/db/migrate');
  const { closeDbConnections } = await import('../src/lib/db/client');
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { getMcpClientServerById } = await import('../src/lib/mcp/client');
  const { proxy } = await import('../src/proxy');
  const list = await import('../src/app/api/mcp-servers/route');
  const one = await import('../src/app/api/mcp-servers/[id]/route');
  const probe = await import('../src/app/api/mcp-servers/test/route');
  await runMigrations();
  onTestFinished(async () => {
    fake.close();
    await closeDbConnections();
    resetMigrationsState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const key = async (name: string, scopes: string[]) =>
    (await createApiKey({ name, scopes, rateLimitRpm: 1000 }, SYSTEM_ADMIN_ACTOR)).token;
  const admin = await key('admin', ['rsch:admin', 'rsch:search:read']);
  const viewer = await key('viewer', ['rsch:search:read']);

  const request = (token: string, method: string, at: string, body?: unknown) =>
    new NextRequest(ORIGIN + at, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const at = (id: string) => ({ params: Promise.resolve({ id }) });
  const patch = (token: string, id: string, body: unknown) =>
    one.PATCH(request(token, 'PATCH', `/api/mcp-servers/${id}`, body), at(id));
  const remove = (token: string, id: string) =>
    one.DELETE(request(token, 'DELETE', `/api/mcp-servers/${id}`), at(id));
  const check = (token: string, body: unknown) =>
    probe.POST(request(token, 'POST', '/api/mcp-servers/test', body));
  const items = async (token: string) =>
    (await (await list.GET(request(token, 'GET', '/api/mcp-servers'))).json()).items;

  // The API stays open without the web UI.
  assert.notEqual((await proxy(request(admin, 'GET', '/api/mcp-servers'))).status, 404);

  const added = await list.POST(request(admin, 'POST', '/api/mcp-servers', {
    name: 'Shared', url, scope: 'global_optional', authHeaderValue: SECRET, defaultEnabled: false,
  }));
  const shared = await added.json();
  assert.equal(added.status, 201, JSON.stringify(shared));
  assert.deepEqual([shared.scope, shared.hasAuthHeader, shared.defaultEnabled], ['global_optional', true, false]);
  assert.equal(JSON.stringify(shared).includes(SECRET), false);
  // Sessions read what core stored.
  assert.equal((await getMcpClientServerById(shared.id))?.authHeader, SECRET);

  const changed = await patch(admin, shared.id, { name: 'Shared docs', timeoutMs: 5000 });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).name, 'Shared docs');

  const tested = await check(admin, { id: shared.id });
  const report = await tested.json();
  assert.equal(tested.status, 200, JSON.stringify(report));
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual(report.tools.map((tool: { name: string }) => tool.name), ['list_docs']);
  assert.ok(seen.includes(SECRET));

  // A viewer sees the shared server without its address and cannot change it for all.
  const [asViewer] = await items(viewer);
  assert.deepEqual([asViewer.url, asViewer.hasAuthHeader, asViewer.canEdit], ['', false, false]);
  for (const res of [
    await patch(viewer, shared.id, { name: 'Hijacked' }),
    await patch(viewer, shared.id, { enabled: false }),
    await patch(viewer, shared.id, { defaultEnabled: true }),
    await remove(viewer, shared.id),
    await check(viewer, { id: shared.id }),
    await list.POST(request(viewer, 'POST', '/api/mcp-servers', { name: 'Mine for all', url, scope: 'global_required' })),
  ]) {
    assert.equal(res.status, 403);
  }
  const [kept] = await items(admin);
  assert.deepEqual([kept.name, kept.enabled, kept.defaultEnabled], ['Shared docs', true, false]);

  assert.equal((await remove(admin, shared.id)).status, 200);
  assert.deepEqual(await items(admin), []);
});

test('the admin addresses are gone', () => {
  assert.equal(fs.existsSync(path.join(process.cwd(), 'src/app/api/admin/mcp-servers')), false);
});

test('returns 503 without internal driver text when connectDb() fails', async () => {
  const { closeDbConnections } = await import('../src/lib/db/client');
  const { resetMigrationsState } = await import('../src/lib/db/migrate');
  const list = await import('../src/app/api/mcp-servers/route');
  const one = await import('../src/app/api/mcp-servers/[id]/route');
  const probe = await import('../src/app/api/mcp-servers/test/route');

  const badDir = path.join(os.tmpdir(), `af-rsch-mcp-bad-dir-${process.pid}-${Date.now()}`);
  fs.writeFileSync(badDir, 'not a directory');
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = badDir;
  await closeDbConnections();
  resetMigrationsState();

  onTestFinished(async () => {
    process.env.DATA_DIR = prevDataDir;
    await closeDbConnections();
    resetMigrationsState();
    fs.rmSync(badDir, { force: true });
  });

  const at = (id: string) => ({ params: Promise.resolve({ id }) });
  const calls: Array<[string, () => Promise<Response>]> = [
    ['GET /api/mcp-servers', () => list.GET(new NextRequest(ORIGIN + '/api/mcp-servers', { method: 'GET' }))],
    [
      'POST /api/mcp-servers',
      () =>
        list.POST(
          new NextRequest(ORIGIN + '/api/mcp-servers', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'x', url: 'http://127.0.0.1:1/mcp' }),
          }),
        ),
    ],
    [
      'PATCH /api/mcp-servers/[id]',
      () =>
        one.PATCH(
          new NextRequest(ORIGIN + '/api/mcp-servers/id-1', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'y' }),
          }),
          at('id-1'),
        ),
    ],
    [
      'DELETE /api/mcp-servers/[id]',
      () => one.DELETE(new NextRequest(ORIGIN + '/api/mcp-servers/id-1', { method: 'DELETE' }), at('id-1')),
    ],
    [
      'POST /api/mcp-servers/test',
      () =>
        probe.POST(
          new NextRequest(ORIGIN + '/api/mcp-servers/test', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: 'id-1' }),
          }),
        ),
    ],
  ];

  for (const [label, invoke] of calls) {
    const res = await invoke();
    assert.equal(res.status, 503, `${label} should return 503`);
    const bodyText = await res.text();
    assert.equal(bodyText.includes(badDir), false, `${label} leaked path`);
    assert.equal(
      /SQLITE|ENOTDIR|ENOENT|EACCES|stack|at \//i.test(bodyText),
      false,
      `${label} leaked driver text: ${bodyText}`,
    );
    const parsed = JSON.parse(bodyText);
    assert.ok(parsed && typeof parsed === 'object', `${label} should return JSON`);
  }
});

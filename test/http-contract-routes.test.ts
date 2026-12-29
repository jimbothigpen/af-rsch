import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-906b-'));
process.env.DB_BACKEND = 'sqlite';
process.env.AF_RSCH_DB_BACKEND = 'sqlite';
delete process.env.DATABASE_URL;
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

const who = vi.hoisted(() => ({ role: 'admin' as 'admin' | 'user' | null }));

vi.mock('@/lib/auth/session', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/auth/session')>();
  const { apiError } = await import('@agent-fabric/core/ops');
  const requireAuth = async () =>
    who.role
      ? {
          ok: true,
          user: { id: 'u-1', groups: [], role: who.role, tenantId: 'default' },
          oidcEnabled: false,
          openDev: false,
        }
      : { ok: false, response: apiError(401, 'unauthorized', 'Unauthorized') };
  return {
    ...real,
    requireAuth,
    requireAdmin: async () => {
      const auth = await requireAuth();
      return who.role === 'user'
        ? { ok: false, response: apiError(403, 'admin_required', 'Admin') }
        : auth;
    },
  };
});

import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { writeAuditLog } from '../src/lib/audit/logger';

beforeAll(async () => {
  resetMigrationsState();
  await runMigrations();
});
beforeEach(() => {
  who.role = 'admin';
});
afterAll(async () => {
  await closeDbConnections();
});

const url = (p: string) => `http://localhost:3000${p}`;
const postKey = async (body: unknown) => {
  const { POST } = await import('../src/app/api/keys/route');
  return POST(
    new Request(url('/api/keys'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
};
const getKeys = async (query = '') => {
  const { GET } = await import('../src/app/api/keys/route');
  return GET(new Request(url(`/api/keys${query}`)));
};

test('POST /api/keys answers 400 to a wrongly typed body', async () => {
  for (const body of [
    null,
    [],
    'text',
    { name: 123 },
    { name: 'k', scopes: 'rsch:rag:read' },
    { name: 'k', rateLimitRpm: '5' },
    { name: 'k', expiresInDays: '5' },
    { name: 'k', expiresAt: 5 },
  ]) {
    const res = await postKey(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).error, 'invalid_request');
  }
});

test('GET /api/keys answers { items, nextCursor } in pages', async () => {
  for (const name of ['a', 'b', 'c']) {
    assert.equal((await postKey({ name })).status, 201);
  }
  const all = await (await getKeys()).json();
  assert.deepEqual(Object.keys(all).sort(), ['items', 'nextCursor']);
  assert.equal(all.items.length, 3);
  assert.equal(all.nextCursor, null);

  const first = await (await getKeys('?limit=2')).json();
  assert.equal(first.items.length, 2);
  const rest = await (
    await getKeys(`?limit=2&cursor=${first.nextCursor}`)
  ).json();
  assert.equal(rest.nextCursor, null);
  assert.deepEqual(
    [...first.items, ...rest.items].map((k) => k.id),
    all.items.map((k: { id: string }) => k.id),
  );
});

test('GET /api/keys answers 400 to a bad limit or cursor', async () => {
  for (const [query, error] of [
    ['?limit=0', 'invalid_limit'],
    ['?limit=x', 'invalid_limit'],
    ['?cursor=nonsense', 'invalid_cursor'],
  ]) {
    const res = await getKeys(query);
    assert.equal(res.status, 400, query);
    assert.equal((await res.json()).error, error);
  }
});

test('GET /api/audit lists the audit log for admins only', async () => {
  await writeAuditLog({
    actor: 'u-1',
    action: 'api_key.create',
    summary: 'audit-route-row',
    tenantId: 'default',
  });
  const { GET } = await import('../src/app/api/audit/route');
  const res = await GET(new NextRequest(url('/api/audit?limit=200')));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok('nextCursor' in body);
  assert.ok(
    body.items.some((i: { summary: string }) => i.summary === 'audit-route-row'),
  );
  who.role = 'user';
  assert.equal((await GET(new NextRequest(url('/api/audit')))).status, 403);
  who.role = null;
  assert.equal((await GET(new NextRequest(url('/api/audit')))).status, 401);
});

// Core's audit routes are read-only, so PUT is refused and nothing is written.
test('PUT /api/audit answers 405', async () => {
  const { PUT } = await import('../src/app/api/audit/route');
  const res = await PUT(new NextRequest(url('/api/audit'), { method: 'PUT' }));
  assert.equal(res.status, 405);
  assert.equal((await res.json()).error, 'method_not_allowed');
});

test('unknown /api/* addresses answer 404 { error }', async () => {
  const route = await import('../src/app/api/[...notFound]/route');
  for (const method of ['GET', 'POST'] as const) {
    const res = route[method](new Request(url('/api/nope'), { method }));
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, 'not_found');
  }
});

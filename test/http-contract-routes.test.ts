import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: { ok: true, openDev: false, user: { id: 'u1', role: 'admin', tenantId: 'tenant-a' } },
  list: vi.fn(async () => [{ id: 'a' }, { id: 'b' }, { id: 'c' }]),
  create: vi.fn(async (input) => {
    if (typeof input.name !== 'string') throw new TypeError('name.trim is not a function');
    return { apiKey: { id: 'new' }, token: 'secret' };
  }),
  audit: vi.fn(async (_req: Request) => Response.json({ items: [], nextCursor: null })),
}));
vi.mock('@/lib/auth/session', () => ({
  requireAuth: async () => mocks.auth,
  requireAdmin: async () => mocks.auth,
  enforceCsrf: () => null,
}));
vi.mock('@/lib/auth/apiKeys', () => ({
  API_KEY_SCOPES: ['rsch:search:read'], listApiKeys: mocks.list, createApiKey: mocks.create,
}));
vi.mock('@/lib/rag/service', () => ({ actorFromAuth: (auth: typeof mocks.auth) => auth.user }));
vi.mock('@/lib/audit/logger', () => ({ logAuditEvent: vi.fn() }));
vi.mock('@/lib/db/client', () => ({
  connectDb: vi.fn(), getCoreDbClient: () => ({}), getDbBackend: () => 'sqlite', getPgReadDb: () => ({}),
}));
vi.mock('@agent-fabric/core/auth', async (original) => ({
  ...await original<typeof import('@agent-fabric/core/auth')>(),
  createAuditRoutes: (options: Parameters<typeof import('@agent-fabric/core/auth').createAuditRoutes>[0]) => async (req: Request) => {
    const actor = await options.authenticate(req);
    assert.equal(actor?.tenantId, 'tenant-a');
    return mocks.audit(req);
  },
}));

test('keys list uses core cursor pages', async () => {
  const { GET } = await import('../src/app/api/keys/route');
  const first = await GET(new Request('http://localhost/api/keys?limit=2'));
  const body = await first.json();
  assert.deepEqual(body.items, [{ id: 'a' }, { id: 'b' }]);
  assert.equal(typeof body.nextCursor, 'string');
  const second = await GET(new Request(`http://localhost/api/keys?limit=2&cursor=${encodeURIComponent(body.nextCursor)}`));
  assert.deepEqual(await second.json(), { items: [{ id: 'c' }], nextCursor: null });
  for (const query of ['limit=bad', 'cursor=bad']) {
    const res = await GET(new Request(`http://localhost/api/keys?${query}`));
    assert.equal(res.status, 400);
    assert.equal(typeof (await res.json()).error, 'string');
  }
});

test('keys rejects wrongly typed create fields before persistence', async () => {
  const { POST } = await import('../src/app/api/keys/route');
  for (const body of [null, [], 5, { name: 5 }, { name: 'key', scopes: 'read' }, { name: 'key', scopes: [1] }, { name: 'key', rateLimitRpm: '60' }, { name: 'key', expiresInDays: '2' }, { name: 'key', expiresAt: 42 }]) {
    const res = await POST(new Request('http://localhost/api/keys', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal((await res.json()).error, 'invalid_request');
  }
  assert.equal(mocks.create.mock.calls.length, 0);
});

test('audit GET delegates to tenant-scoped core route', async () => {
  const { GET } = await import('../src/app/api/audit/route');
  const res = await GET(new Request('http://localhost/api/audit?limit=2'));
  assert.deepEqual(await res.json(), { items: [], nextCursor: null });
  assert.equal(mocks.audit.mock.calls.length, 1);
});

test('unknown API GET and POST return JSON 404', async () => {
  const route = await import('../src/app/api/[...notFound]/route');
  for (const method of ['GET', 'POST'] as const) {
    const res = route[method](new Request('http://localhost/api/missing', { method }));
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, 'not_found');
  }
});

test('empty server action module is removed', () => {
  assert.equal(fs.existsSync('src/lib/serverActions.ts'), false);
});

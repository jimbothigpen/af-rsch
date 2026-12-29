import assert from 'node:assert/strict';
import { decodeCursor } from '@agent-fabric/core/db';
import { test, vi } from 'vitest';

// Two keys share a timestamp, so the id has to break the tie.
const KEYS = vi.hoisted(() => [
  { id: 'a', createdAt: '2026-01-01T00:00:00.000Z' },
  { id: 'c', createdAt: '2026-01-02T00:00:00.000Z' },
  { id: 'b', createdAt: '2026-01-02T00:00:00.000Z' },
]);

// Open-dev has no user, so it lists no keys: page as a signed-in admin.
vi.mock('@/lib/auth/session', () => ({
  enforceCsrf: () => null,
  requireAuth: async () => ({
    ok: true,
    openDev: false,
    oidcEnabled: false,
    user: { id: 'admin-1', username: 'admin', role: 'admin', groups: [] },
  }),
}));
vi.mock('@/lib/auth/apiKeys', () => ({
  API_KEY_SCOPES: [],
  createApiKey: async () => assert.fail('not used'),
  listApiKeys: async () => [...KEYS],
}));

type Page = { items: { id: string }[]; nextCursor: string | null };

test('GET /api/keys pages with core keyset cursors over { createdAt, id }', async () => {
  const { GET } = await import('../src/app/api/keys/route');
  const list = async (query: string) => {
    const res = await GET(new Request(`http://localhost:3000/api/keys?${query}`));
    assert.equal(res.status, 200);
    return (await res.json()) as Page;
  };
  const ids = (page: Page) => page.items.map((key) => key.id);

  const all = await list('');
  assert.deepEqual(ids(all), ['c', 'b', 'a']);
  assert.equal(all.nextCursor, null);

  const first = await list('limit=1');
  assert.deepEqual(ids(first), ['c']);
  assert.ok(first.nextCursor);
  assert.deepEqual(decodeCursor(first.nextCursor), {
    createdAt: '2026-01-02T00:00:00.000Z',
    id: 'c',
  });
  const rest = await list(`cursor=${first.nextCursor}`);
  assert.deepEqual(ids(rest), ['b', 'a']);
  assert.equal(rest.nextCursor, null);

  const bad = await GET(
    new Request('http://localhost:3000/api/keys?cursor=not-a-cursor'),
  );
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { error: string }).error, 'invalid_cursor');
});

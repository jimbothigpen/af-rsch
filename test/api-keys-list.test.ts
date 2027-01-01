import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterAll, beforeAll, beforeEach, test, vi } from 'vitest';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-keylist-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.AF_RSCH_DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  process.env.AUTH_MODE = 'open-dev';
  process.env.OIDC_ENABLED = 'false';
  process.env.HOSTNAME = '127.0.0.1';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  return { tmpDir };
});

import { closeDbConnections, getSqliteInstance } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { createApiKey, generateApiKeyToken, hashApiKey } from '../src/lib/auth/apiKeys';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';
import { GET } from '../src/app/api/keys/route';

type Item = Record<string, unknown> & { id: string; name: string };
type Page = { items: Item[]; nextCursor: string | null };

beforeAll(async () => {
  resetMigrationsState();
  await runMigrations();
});
beforeEach(() => {
  getSqliteInstance().exec('DELETE FROM api_keys');
});
afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const admin = { ...SYSTEM_ADMIN_ACTOR, userId: null, tenantId: 'default' };
const make = async (name: string, actor: Parameters<typeof createApiKey>[1] = admin) =>
  (await createApiKey({ name }, actor)).apiKey;
const set = (id: string, column: 'revoked_at' | 'expires_at', daysAgo: number) => {
  // Core's SQLite timestamp columns hold epoch values in the unit drizzle wrote.
  const db = getSqliteInstance();
  const { created_at: created } = db
    .prepare('SELECT created_at FROM api_keys WHERE id = ?')
    .get(id) as { created_at: number };
  const unit = created > 1e11 ? 1 : 1000;
  db.prepare(`UPDATE api_keys SET ${column} = ? WHERE id = ?`).run(
    created - Math.round((daysAgo * 86_400_000) / unit),
    id,
  );
};

/** An rsch:admin key reads the list: the session-free way to be a real admin. */
async function adminToken(tenantId = 'default') {
  const { token, apiKey } = await createApiKey(
    { name: `reader-${tenantId}`, scopes: ['rsch:admin'] },
    { ...admin, tenantId },
  );
  return { token, id: apiKey.id };
}
async function list(query: string, token: string): Promise<Page> {
  const res = await GET(
    new Request(`http://localhost:3000/api/keys${query}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()) as Page;
}
const names = (page: Page) => page.items.map((item) => item.name).sort();

test('50 keys by default, at most 200, and nextCursor pages on', async () => {
  const reader = await adminToken();
  for (let i = 0; i < 204; i++) await make(`k${i}`);
  const first = await list('?all=true', reader.token);
  assert.equal(first.items.length, 50);
  assert.ok(first.nextCursor);
  const big = await list('?all=true&limit=1000', reader.token);
  assert.equal(big.items.length, 200);
  const rest = await list(`?all=true&limit=200&cursor=${big.nextCursor}`, reader.token);
  assert.equal(rest.items.length, 5);
  assert.equal(rest.nextCursor, null);
  assert.equal(new Set([...big.items, ...rest.items].map((k) => k.id)).size, 205);
});

test('revoked and expired keys are left out unless include=inactive', async () => {
  const reader = await adminToken();
  await make('live');
  set((await make('revoked')).id, 'revoked_at', 1);
  set((await make('expired')).id, 'expires_at', 1);
  assert.deepEqual(names(await list('?all=true', reader.token)), ['live', 'reader-default']);
  assert.deepEqual(names(await list('?all=true&include=inactive', reader.token)), [
    'expired', 'live', 'reader-default', 'revoked',
  ]);
});

test('q searches name and prefix', async () => {
  const reader = await adminToken();
  const alpha = await make('Alpha deploy');
  await make('beta');
  assert.deepEqual(names(await list('?all=true&q=ALPHA', reader.token)), ['Alpha deploy']);
  const prefix = encodeURIComponent(alpha.keyPrefix);
  assert.deepEqual(names(await list(`?all=true&q=${prefix}`, reader.token)), ['Alpha deploy']);
});

test('items keep the service shape and stay inside the tenant', async () => {
  const reader = await adminToken();
  await make('other-tenant', { ...admin, tenantId: 'elsewhere' });
  const page = await list('?all=true', reader.token);
  assert.deepEqual(names(page), ['reader-default']);
  assert.deepEqual(Object.keys(page.items[0]!).sort(), [
    'createdAt', 'expiresAt', 'id', 'keyPrefix', 'lastUsedAt', 'name',
    'rateLimitRpm', 'revokedAt', 'scopes', 'tenantId', 'userId',
  ]);
  assert.equal(page.items[0]!.tenantId, 'default');
});

test('without all=true an admin key sees only keys of its own user', async () => {
  const reader = await adminToken();
  await make('somebody', { ...admin, userId: 'user-1' });
  assert.deepEqual(await list('', reader.token), { items: [], nextCursor: null });
});

test('a bound admin key without all=true lists its owner\'s keys only', async () => {
  const token = generateApiKeyToken();
  const owned = { ...admin, userId: 'env-owner' };
  await make('mine', owned);
  await make('theirs', { ...admin, userId: 'someone-else' });
  const mine = await createApiKey({ name: 'bound', scopes: ['rsch:admin'] }, owned);
  getSqliteInstance()
    .prepare('UPDATE api_keys SET key_hash = ? WHERE id = ?')
    .run(hashApiKey(token), mine.apiKey.id);
  assert.deepEqual(names(await list('', token)), ['bound', 'mine']);
});

test('a bad q, limit or cursor answers 400', async () => {
  const reader = await adminToken();
  for (const [query, error] of [
    [`?all=true&q=${'x'.repeat(201)}`, 'invalid_request'],
    ['?all=true&limit=0', 'invalid_limit'],
    ['?all=true&cursor=nonsense', 'invalid_cursor'],
  ]) {
    const res = await GET(
      new Request(`http://localhost:3000/api/keys${query}`, {
        headers: { authorization: `Bearer ${reader.token}` },
      }),
    );
    assert.equal(res.status, 400, query);
    assert.equal((await res.json()).error, error);
  }
});

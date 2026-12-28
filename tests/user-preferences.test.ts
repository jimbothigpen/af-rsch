import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { Client } from 'pg';
import { NextRequest } from 'next/server';

// SQLite by default; PostgreSQL when TEST_POSTGRES_URL names a server.
const PG_ADMIN_URL = process.env.TEST_POSTGRES_URL;
const PG_NAME = `user_prefs_${process.pid}`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-prefs-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = PG_ADMIN_URL ? 'postgres' : 'sqlite';
process.env.AF_RSCH_DB_BACKEND = process.env.DB_BACKEND;
delete process.env.DATABASE_URL;
if (PG_ADMIN_URL) {
  const url = new URL(PG_ADMIN_URL);
  url.pathname = `/${PG_NAME}`;
  process.env.DATABASE_URL = url.href;
  process.env.DB_SSL = 'disable';
}
delete process.env.AUTH_MODE;
process.env.OIDC_ENABLED = 'false';
process.env.HOSTNAME = '127.0.0.1';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

const ORIGIN = 'http://localhost:3000';
const URL_PREFS = `${ORIGIN}/api/user/preferences`;
const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const SERVER_ID = 'mcp-server-1';

const OLD = {
  [ALICE]: {
    preferences: { theme: 'dark', mcpDefaultServerIds: { [SERVER_ID]: false } },
    personalization: { systemInstructions: 'be brief', extra: { tone: 'dry' } },
  },
  [BOB]: {
    preferences: { theme: 'light' },
    personalization: { systemInstructions: 'be thorough' },
  },
};

/** The users table of af-rsch before core's, with saved values. */
async function seedOldUsers() {
  const time = '2026-01-01T00:00:00.000Z';
  const rows = Object.entries(OLD).map(([id, v]) => [
    id, `sub-${id}`, 'https://issuer.test', `user-${id}`,
    JSON.stringify(v.preferences), JSON.stringify(v.personalization), time, time,
  ]);
  const table = (sub: string, json: string, created: string, login: string) =>
    `CREATE TABLE users (id TEXT PRIMARY KEY, ${sub} TEXT NOT NULL, issuer TEXT NOT NULL,
      username TEXT NOT NULL, email TEXT, name TEXT, groups ${json} NOT NULL DEFAULT '[]',
      role TEXT NOT NULL DEFAULT 'user', preferences ${json} NOT NULL DEFAULT '{}',
      personalization ${json} NOT NULL DEFAULT '{}', ${created} TEXT NOT NULL,
      ${login} TEXT NOT NULL, tenant_id TEXT NOT NULL DEFAULT 'default')`;
  if (PG_ADMIN_URL) {
    const admin = new Client({ connectionString: PG_ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${PG_NAME}`);
    await admin.end();
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    await client.query(table('oidc_sub', 'JSONB', 'created_at', 'last_login_at'));
    for (const row of rows) {
      await client.query(
        `INSERT INTO users (id, oidc_sub, issuer, username, preferences, personalization, created_at, last_login_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        row,
      );
    }
    await client.end();
    return;
  }
  const db = new Database(path.join(tmpDir, 'data', 'db.sqlite'));
  db.exec(table('oidcSub', 'TEXT', 'createdAt', 'lastLoginAt'));
  const insert = db.prepare(
    `INSERT INTO users (id, oidcSub, issuer, username, preferences, personalization, createdAt, lastLoginAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) insert.run(...row);
  db.close();
}

type Route = Record<string, (req: NextRequest) => Promise<Response>>;
let route: Route;
let repo: typeof import('../src/lib/db/repository').dbRepo;
let closeAll: () => Promise<void>;
const cookies: Record<string, string> = {};
let localCookie = '';

test.before(async () => {
  fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });
  await seedOldUsers();
  const { closeDbConnections } = await import('../src/lib/db/client');
  const { runMigrations, resetMigrationsState } = await import('../src/lib/db/migrate');
  const { getSessionManager, SESSION_COOKIE_NAME } = await import('../src/lib/auth/session');
  const { getLocalUserStore } = await import('../src/lib/auth/local');
  repo = (await import('../src/lib/db/repository')).dbRepo;
  closeAll = async () => {
    await closeDbConnections();
    resetMigrationsState();
  };
  await runMigrations();

  const cookieFor = async (sub: string, authMethod: 'local' | 'oidc_session') => {
    const { token } = await getSessionManager(process.env, 3600).create({
      sub, roles: ['user'], tenantId: 'default', authMethod,
    });
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
  };
  const store = await getLocalUserStore();
  assert.ok(store);
  const local = await store.createUser({
    username: 'local-prefs', passwordHash: 'unused-hash', role: 'user',
  });
  localCookie = await cookieFor(local.id, 'local');
  for (const id of [ALICE, BOB]) cookies[id] = await cookieFor(id, 'oidc_session');
  route = (await import('../src/app/api/user/preferences/route')) as unknown as Route;
});

test.after(async () => {
  await closeAll?.();
  if (PG_ADMIN_URL) {
    const admin = new Client({ connectionString: PG_ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${PG_NAME} WITH (FORCE)`);
    await admin.end();
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function read(cookie: string) {
  const res = await route.GET(new NextRequest(URL_PREFS, { headers: { cookie } }));
  assert.equal(res.status, 200);
  return (await res.json()).preferences;
}

function change(cookie: string, body: unknown, origin = ORIGIN) {
  return route.PATCH(
    new NextRequest(URL_PREFS, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie, origin },
      body: JSON.stringify(body),
    }),
  );
}

const expected = (id: keyof typeof OLD) => ({
  ...OLD[id].preferences,
  personalization: OLD[id].personalization,
});

test('values saved before the start are read by their owner only', async () => {
  assert.deepEqual(await read(cookies[ALICE]), expected(ALICE));
  assert.deepEqual(await read(cookies[BOB]), expected(BOB));
});

test('a change reaches the own preferences only and keeps their effect', async () => {
  const res = await change(cookies[ALICE], {
    personalization: { systemInstructions: 'in German' },
  });
  assert.equal(res.status, 200);
  const personalization = { ...OLD[ALICE].personalization, systemInstructions: 'in German' };
  assert.deepEqual(await read(cookies[ALICE]), { ...expected(ALICE), personalization });
  assert.deepEqual(await read(cookies[BOB]), expected(BOB));
  // What the MCP routes and the rest of the service read.
  const user = await repo.findUserById(ALICE);
  assert.deepEqual(user?.preferences.mcpDefaultServerIds, { [SERVER_ID]: false });
  assert.deepEqual(user?.personalization, personalization);
});

test('mcpDefaultServerIds is changed by its owner', async () => {
  const res = await change(cookies[ALICE], { mcpDefaultServerIds: { [SERVER_ID]: true } });
  assert.equal(res.status, 200);
  const user = await repo.findUserById(ALICE);
  assert.deepEqual(user?.preferences.mcpDefaultServerIds, { [SERVER_ID]: true });
});

test('no request names another user; anonymous and cross-site requests are refused', async () => {
  assert.equal((await change(cookies[ALICE], { userId: BOB })).status, 400);
  assert.equal((await change(cookies[ALICE], { theme: 'light' }, 'https://evil.test')).status, 403);
  assert.equal((await route.GET(new NextRequest(URL_PREFS))).status, 401);
  assert.equal((await change('', { theme: 'light' })).status, 401);
  assert.deepEqual(await read(cookies[BOB]), expected(BOB));
});

test('a local user reads back what they saved', async () => {
  assert.deepEqual(await read(localCookie), {});
  assert.equal((await change(localCookie, { theme: 'dark' })).status, 200);
  assert.deepEqual(await read(localCookie), { theme: 'dark' });
  assert.deepEqual(await read(cookies[BOB]), expected(BOB));
});

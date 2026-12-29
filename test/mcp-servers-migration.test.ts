import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { Client } from 'pg';
import { encryptSecret } from '@agent-fabric/core/config';

const execFileAsync = promisify(execFile);
const SETTINGS_KEY = Buffer.alloc(32, 7).toString('base64');
const SECRET = 'Bearer old-secret';
const ENC = encryptSecret(SECRET, { env: { NODE_ENV: 'test', APP_ENCRYPTION_KEY: SETTINGS_KEY } });

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const PERSONAL = '44444444-4444-4444-8444-444444444444';
const SECURED = '55555555-5555-4555-8555-555555555555';
const CHAT = '33333333-3333-4333-8333-333333333333';
const T = '2026-01-15T10:20:30.000Z';
const MS = Date.parse(T);

const repoImport = (rel: string) => JSON.stringify(path.join(process.cwd(), rel));

type ChildResult = { servers: Array<{ id: string; scope: string; allowedTools: string[]; allowedGroups: string[];
  timeoutMs: number; ownerUserId: string | null; defaultEnabled: boolean; enabled: boolean; authHeader: string | null }>;
  alice: { visible: string[]; tools: string[]; failed: string[] };
  bob: { visible: string[]; tools: string[]; failed: string[] } };

async function runInChild<T = ChildResult>(env: Record<string, string>, body: string): Promise<T> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', body],
    {
      env: {
        PATH: process.env.PATH!,
        HOME: process.env.HOME!,
        NODE_ENV: 'test',
        APP_ENCRYPTION_KEY: SETTINGS_KEY,
        AUTH_SESSION_SECRET: 'test-session-secret-0123456789abcdef',
        OIDC_ENABLED: 'false',
        REDIS_ENABLED: 'false',
        S3_ENABLED: 'false',
        SCRAPER_ALLOW_INTERNAL_URLS: 'true',
        ...env,
      },
    },
  );
  return JSON.parse(stdout.trim().split(/\r?\n/).pop() || 'null');
}

/** A minimal MCP server that records the Authorization header per path. */
async function startMcpServer() {
  const seen: Record<string, string> = {};
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      seen[req.url!] = req.headers.authorization ?? '';
      const message = raw ? JSON.parse(raw) : {};
      if (message.id === undefined) return void res.writeHead(202).end();
      const tool = (name: string) => ({ name, inputSchema: { type: 'object' } });
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: message.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'fake', version: '1' },
            }
          : message.method === 'tools/list'
            ? { tools: [tool('search_docs'), tool('list_docs')] }
            : { content: [{ type: 'text', text: 'ok' }] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: (p: string) => `http://127.0.0.1:${port}/${p}`,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

interface TestDb {
  env: Record<string, string>;
  exec: (sql: string) => Promise<unknown>;
  query: (sql: string) => Promise<Record<string, unknown>[]>;
  columns: (table: string) => Promise<string[]>;
  close: () => Promise<unknown>;
}

async function openSqlite(): Promise<TestDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-mcp-sqlite-'));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const withDb = <R>(fn: (db: InstanceType<typeof Database>) => R): R => {
    const db = new Database(path.join(dir, 'data', 'db.sqlite'));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const query = async (sql: string) =>
    withDb((db) => db.prepare(sql).all() as Record<string, unknown>[]);
  return {
    env: { DATA_DIR: dir, DB_BACKEND: 'sqlite' },
    exec: async (sql) => withDb((db) => db.exec(sql)),
    query,
    columns: async (table) =>
      (await query(`PRAGMA table_info(${table})`)).map((row) => String(row.name)),
    close: async () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

async function openPostgres(): Promise<TestDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-mcp-pg-'));
  const name = `mcp_m_${process.pid}`;
  const admin = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(process.env.TEST_POSTGRES_URL!);
  url.pathname = `/${name}`;
  const client = new Client({ connectionString: url.href });
  await client.connect();
  const query = async (sql: string) => (await client.query(sql)).rows;
  return {
    env: { DATA_DIR: dir, DB_BACKEND: 'postgres', DATABASE_URL: url.href, DB_SSL: 'disable' },
    exec: (sql) => client.query(sql),
    query,
    columns: async (table) =>
      (
        await query(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = '${table}' ORDER BY ordinal_position`,
        )
      ).map((row) => String(row.column_name)),
    close: async () => {
      await client.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** `legacy-all` is for everyone, one server is Alice's own, one has a saved header. */
function oldDatabase(backend: 'SQLite' | 'PostgreSQL', url: (p: string) => string): string {
  const pg = backend === 'PostgreSQL';
  const c = (snake: string, camel: string) => (pg ? snake : camel);
  const json = pg ? 'jsonb' : 'TEXT';
  const time = pg ? 'timestamptz' : 'INTEGER';
  const at = pg ? `'${T}'` : String(MS);
  const yes = pg ? 'true' : '1';
  const no = pg ? 'false' : '0';
  const prefs = JSON.stringify({
    theme: 'dark',
    mcpDefaultServerIds: { 'legacy-all': false, [SECURED]: false, ghost: true },
  });
  const users = pg
    ? `CREATE TABLE users (
         id uuid PRIMARY KEY, oidc_sub text NOT NULL, issuer text NOT NULL, username text NOT NULL,
         email text, name text, groups jsonb NOT NULL DEFAULT '[]', role text NOT NULL DEFAULT 'user',
         preferences jsonb NOT NULL DEFAULT '{}', personalization jsonb NOT NULL DEFAULT '{}',
         created_at timestamptz NOT NULL DEFAULT now(), last_login_at timestamptz NOT NULL DEFAULT now(),
         tenant_id text NOT NULL DEFAULT 'default');
       INSERT INTO users (id, oidc_sub, issuer, username, preferences, groups) VALUES
         ('${ALICE}', 'sub-1', 'https://iss.example', 'alice', '${prefs}', '["eng"]'),
         ('${BOB}', 'sub-2', 'https://iss.example', 'bob', '{}', '[]');`
    : `CREATE TABLE users (
         id text PRIMARY KEY, email text, username text, display_name text, password_hash text,
         issuer text, oidc_subject text, groups text NOT NULL DEFAULT '[]',
         session_version integer NOT NULL DEFAULT 1, preferences text NOT NULL DEFAULT '{}',
         last_login_at integer, role text NOT NULL DEFAULT 'user',
         is_active integer NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
         tenant_id text NOT NULL DEFAULT 'default', created_at integer NOT NULL, updated_at integer NOT NULL);
       CREATE TABLE drizzle_migrations (
         id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
         run_on DATETIME DEFAULT CURRENT_TIMESTAMP);
       INSERT INTO drizzle_migrations (name) VALUES ('0000'), ('0001'), ('0002');
       INSERT INTO users (id, oidc_subject, issuer, username, preferences, groups, created_at, updated_at) VALUES
         ('${ALICE}', 'sub-1', 'https://iss.example', 'alice', '${prefs}', '["eng"]', ${MS}, ${MS}),
         ('${BOB}', 'sub-2', 'https://iss.example', 'bob', '{}', '[]', ${MS}, ${MS});`;
  return `${users}
    CREATE TABLE chats (
      id TEXT PRIMARY KEY, ${c('user_id', 'userId')} TEXT, title TEXT NOT NULL,
      ${c('created_at', 'createdAt')} ${time} NOT NULL, sources ${json} DEFAULT '[]',
      files ${json} DEFAULT '[]', ${c('mcp_server_ids', 'mcpServerIds')} ${json} NOT NULL DEFAULT '[]',
      tenant_id TEXT NOT NULL DEFAULT 'default');
    INSERT INTO chats (id, ${c('user_id', 'userId')}, title, ${c('created_at', 'createdAt')}, ${c('mcp_server_ids', 'mcpServerIds')})
      VALUES ('${CHAT}', '${ALICE}', 'Chat', ${at}, '["legacy-all","${PERSONAL}","ghost"]');
    CREATE TABLE mcp_client_servers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL,
      enabled ${pg ? 'boolean' : 'INTEGER'} NOT NULL DEFAULT ${yes},
      ${c('auth_header_name', 'authHeaderName')} TEXT NOT NULL DEFAULT 'Authorization',
      ${c('auth_header_enc', 'authHeaderEnc')} TEXT,
      ${c('allowed_tools', 'allowedTools')} ${json} NOT NULL DEFAULT '[]',
      ${c('allowed_groups', 'allowedGroups')} ${json} NOT NULL DEFAULT '[]',
      ${c('timeout_ms', 'timeoutMs')} INTEGER NOT NULL DEFAULT 10000,
      scope TEXT NOT NULL DEFAULT 'global_optional',
      ${c('owner_user_id', 'ownerUserId')} TEXT,
      ${c('default_enabled', 'defaultEnabled')} ${pg ? 'boolean' : 'INTEGER'} NOT NULL DEFAULT ${no},
      ${c('created_at', 'createdAt')} ${time} NOT NULL, ${c('updated_at', 'updatedAt')} ${time} NOT NULL,
      tenant_id TEXT NOT NULL DEFAULT 'default');
    INSERT INTO mcp_client_servers (id, name, url, ${c('allowed_tools', 'allowedTools')}, ${c('allowed_groups', 'allowedGroups')}, ${c('timeout_ms', 'timeoutMs')}, scope, ${c('owner_user_id', 'ownerUserId')}, ${c('default_enabled', 'defaultEnabled')}, ${c('auth_header_enc', 'authHeaderEnc')}, ${c('created_at', 'createdAt')}, ${c('updated_at', 'updatedAt')}) VALUES
      ('legacy-all', 'All', '${url('all')}', '["list_docs"]', '["eng"]', 20000, 'global_optional', NULL, ${yes}, NULL, ${at}, ${at}),
      ('${PERSONAL}', 'Personal', '${url('personal')}', '[]', '[]', 10000, 'user', '${ALICE}', ${no}, NULL, ${at}, ${at}),
      ('${SECURED}', 'Secured', '${url('secured')}', '[]', '[]', 10000, 'global_required', NULL, ${yes}, '${ENC}', ${at}, ${at});`;
}

/** Runs the migrations and reads everything through the service. */
const inspect = `
  import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
  import * as mcp from ${repoImport('src/lib/mcp/client.ts')};
  await runMigrations();
  const actor = (userId, groups, role = 'user') => ({ userId, groups, role, tenantId: 'default' });
  const view = async (who) => {
    const set = await mcp.buildNativeMcpTools(who, undefined, true);
    const results = [];
    for (const tool of set.tools) results.push((await set.executeTool(tool.name, {})).error ?? 'ok');
    return {
      visible: (await mcp.listAccessibleMcpServers(who)).map((s) => s.name).sort(),
      tools: set.tools.map((t) => t.name).sort(),
      failed: results.filter((r) => r !== 'ok'),
    };
  };
  const servers = (await mcp.listMcpClientServers()).sort((a, b) => a.name.localeCompare(b.name));
  console.log(JSON.stringify({
    servers: servers.map(({ url, createdAt, updatedAt, ...s }) => s),
    alice: await view(actor('${ALICE}', ['eng'])),
    bob: await view(actor('${BOB}', [])),
  }));
  process.exit(0);
`;

/** Alice and Bob through the routes, then Alice is deleted. */
const routes = (allId: string) => `
  import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
  import { getSessionManager, SESSION_COOKIE_NAME } from ${repoImport('src/lib/auth/session.ts')};
  import * as list from ${repoImport('src/app/api/mcp-servers/route.ts')};
  import * as one from ${repoImport('src/app/api/mcp-servers/[id]/route.ts')};
  await runMigrations();
  const origin = 'http://localhost:3000';
  const cookie = async (sub, role, groups) => {
    const { token } = await getSessionManager(process.env, 3600).create({ sub, roles: [role], groups, tenantId: 'default', authMethod: 'oidc_session' });
    return SESSION_COOKIE_NAME + '=' + encodeURIComponent(token);
  };
  const alice = await cookie('${ALICE}', 'user', ['eng']);
  const get = async (who) => (await (await list.GET(new Request(origin + '/api/mcp-servers', { headers: { cookie: who } }))).json()).items
    .map((s) => [s.name, s.effectiveDefault]).sort();
  const patch = async (who, id, body) => (await one.PATCH(
    new Request(origin + '/api/mcp-servers/' + id, { method: 'PATCH', headers: { cookie: who, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  )).status;
  const before = await get(alice);
  const changed = await patch(alice, '${allId}', { userDefaultEnabled: true });
  const oldId = await patch(alice, 'legacy-all', { userDefaultEnabled: true });
  console.log(JSON.stringify({ before, changed, oldId, after: await get(alice) }));
  process.exit(0);
`;

const others = `
  import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
  import * as mcp from ${repoImport('src/lib/mcp/client.ts')};
  await runMigrations();
  const names = async (userId, role) => (await mcp.listAccessibleMcpServers({ userId, role, groups: ['eng'], tenantId: 'default' }, true)).map((s) => s.name).sort();
  console.log(JSON.stringify({ bob: await names('${BOB}', 'user'), admin: await names('${BOB}', 'admin'), nobody: await names(null, 'user') }));
  process.exit(0);
`;

const CORE_COLUMNS = [
  'allowed_groups', 'allowed_tools', 'auth_header_name', 'created_at', 'encrypted_auth_header_value',
  'id', 'is_default_enabled', 'is_enabled', 'name', 'owner_subject', 'scope', 'tenant_id',
  'timeout_ms', 'updated_at', 'url',
];

for (const [backend, open, skip] of [
  ['SQLite', openSqlite, false],
  ['PostgreSQL', openPostgres, !process.env.TEST_POSTGRES_URL],
] as const) {
  test(`${backend}: the old MCP servers work from core's table`, { skip }, async () => {
    const db = await open();
    const fake = await startMcpServer();
    try {
      await db.exec(oldDatabase(backend, fake.url));
      const first = await runInChild(db.env, inspect);

      assert.deepEqual((await db.columns('mcp_client_servers')).sort(), CORE_COLUMNS);
      const [all, personal, secured] = first.servers as [ChildResult['servers'][number], ChildResult['servers'][number], ChildResult['servers'][number]];
      assert.match(all.id, /^[0-9a-f]{8}-[0-9a-f]{4}-/);
      assert.deepEqual(
        [all.scope, all.allowedTools, all.allowedGroups, all.timeoutMs, all.ownerUserId, all.defaultEnabled, all.enabled],
        ['global_optional', ['list_docs'], ['eng'], 20000, null, true, true],
      );
      assert.deepEqual([personal.id, personal.scope, personal.ownerUserId], [PERSONAL, 'user', ALICE]);
      assert.deepEqual([secured.id, secured.scope, secured.authHeader], [SECURED, 'global_required', SECRET]);
      assert.deepEqual(first.alice.visible, ['All', 'Personal', 'Secured']);
      assert.deepEqual(first.bob.visible, ['Secured']);
      assert.deepEqual(first.alice.tools, ['mcp__all__list_docs', 'mcp__secured__list_docs', 'mcp__secured__search_docs']);
      assert.deepEqual(first.alice.failed, []);
      assert.equal(fake.seen['/secured'], SECRET);
      assert.equal(fake.seen['/all'], '');

      const chats = await db.query('SELECT mcp_server_ids FROM chats');
      assert.ok(chats[0]);
      const ids = chats[0].mcp_server_ids;
      assert.deepEqual(typeof ids === 'string' ? JSON.parse(ids) : ids, [all.id, PERSONAL]);
      const choices = () =>
        db.query('SELECT subject, mcp_client_server_id AS id, is_enabled FROM mcp_client_server_choices ORDER BY mcp_client_server_id');
      assert.deepEqual(
        (await choices()).map((r) => [r.subject, r.id, Boolean(r.is_enabled)]),
        [[ALICE, all.id, false], [ALICE, SECURED, false]].sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
      );
      const [user] = await db.query(`SELECT preferences FROM users WHERE id = '${ALICE}'`);
      assert.ok(user);
      const prefs = user.preferences;
      const parsed = typeof prefs === 'string' ? JSON.parse(prefs) : prefs;
      assert.equal((parsed as { theme: string }).theme, 'dark');
      assert.equal('mcpDefaultServerIds' in (parsed as object), false);
      const kept = await db.query('SELECT id, external_id FROM mcp_client_servers_before_core');
      assert.equal(kept.length, 3);
      assert.equal(kept.find((r) => r.external_id === 'legacy-all')?.id, all.id);

      // A second start changes nothing.
      const snapshot = async () =>
        JSON.stringify(
          await Promise.all(
            ['mcp_client_servers', 'mcp_client_servers_before_core', 'mcp_client_server_choices', 'chats', 'users', 'ran_migrations'].map(
              (table) => db.query(`SELECT * FROM ${table} ORDER BY 1, 2`),
            ),
          ),
        );
      const before = await snapshot();
      assert.deepEqual(await runInChild(db.env, inspect), first);
      assert.equal(await snapshot(), before);

      const route = await runInChild<{ before: [string, boolean][]; changed: number; oldId: number; after: [string, boolean][] }>(db.env, routes(all.id));
      assert.deepEqual(route.before, [['All', false], ['Personal', false], ['Secured', true]]);
      assert.deepEqual([route.changed, route.oldId], [200, 404]);
      assert.deepEqual(route.after, [['All', true], ['Personal', false], ['Secured', true]]);
      assert.equal((await choices()).find((r) => r.id === all.id)?.is_enabled == true, true);

      // Deleting a user does not expose their own servers to others.
      await db.exec(`DELETE FROM users WHERE id = '${ALICE}'`);
      assert.deepEqual(await runInChild(db.env, others), {
        bob: ['All', 'Secured'],
        admin: ['All', 'Secured'],
        nobody: ['All', 'Secured'],
      });
    } finally {
      await fake.close();
      await db.close();
    }
  });
}

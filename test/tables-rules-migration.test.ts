import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { Client } from 'pg';

const execFileAsync = promisify(execFile);
const SETTINGS_KEY = Buffer.alloc(32, 7).toString('base64');

function repoImport(relPath: string): string {
  return JSON.stringify(path.join(process.cwd(), relPath));
}

type ChildResult = { chatCount: number; c1: unknown; c2: unknown; m1: unknown; m2: unknown; m3: unknown;
  mcpCount: number; oldId: string | null; s1: unknown; s2: unknown };

async function runInChild<T = ChildResult>(env: Record<string, string>, body: string): Promise<T> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', body],
    {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH!,
        HOME: process.env.HOME!,
        NODE_ENV: 'test',
        AUTH_MODE: 'open-dev',
        APP_ENCRYPTION_KEY: SETTINGS_KEY,
        ...env,
      },
    },
  );
  const last = stdout.trim().split(/\r?\n/).pop() || 'null';
  return JSON.parse(last);
}

interface TestDb {
  backend: 'sqlite' | 'postgres';
  env: Record<string, string>;
  dbFile?: string;
  dbUrlFile?: string;
  exec: (sql: string) => Promise<unknown>;
  query: (sql: string) => Promise<Record<string, unknown>[]>;
  close: () => Promise<unknown>;
}

async function openSqlite(): Promise<TestDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-tbl-rules-sqlite-'));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const dbPath = path.join(dir, 'data', 'db.sqlite');
  const withDb = <T>(fn: (db: InstanceType<typeof Database>) => T): T => {
    const db = new Database(dbPath);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  return {
    backend: 'sqlite',
    env: { DATA_DIR: dir, DB_BACKEND: 'sqlite' },
    dbFile: dbPath,
    exec: async (sql) => withDb((db) => db.exec(sql)),
    query: async (sql) => withDb((db) => db.prepare(sql).all() as Record<string, unknown>[]),
    close: async () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

async function openPostgres(): Promise<TestDb> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-tbl-rules-pg-'));
  const name = `tbl_r_${path.basename(dir).slice(-6).toLowerCase()}`;
  const admin = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(process.env.TEST_POSTGRES_URL!);
  url.pathname = `/${name}`;
  const urlFile = path.join(dir, 'db-url.txt');
  fs.writeFileSync(urlFile, url.href, 'utf8');
  const client = new Client({ connectionString: url.href });
  await client.connect();
  return {
    backend: 'postgres',
    env: {
      DATA_DIR: dir,
      DB_BACKEND: 'postgres',
      DATABASE_URL: url.href,
      DB_SSL: 'disable',
    },
    dbUrlFile: urlFile,
    exec: (sql) => client.query(sql),
    query: async (sql) => (await client.query(sql)).rows,
    close: async () => {
      await client.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const CHAT_UUID = '33333333-3333-4333-8333-333333333333';
const MCP_UUID = '44444444-4444-4444-8444-444444444444';

const T1_PG = '2026-01-15T10:20:30.123456Z';
const T2_PG = '2026-02-20T12:00:00.654321Z';
const T3_PG = '2026-03-01T00:00:00.000000Z';
const T1_MS = Date.parse(T1_PG);
const T2_MS = Date.parse(T2_PG);
const T3_MS = Date.parse(T3_PG);

const PRESENT_SQLITE = `
  CREATE TABLE drizzle_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    run_on DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  INSERT INTO drizzle_migrations (name) VALUES ('0000'), ('0001'), ('0002');

  CREATE TABLE users (
    id text PRIMARY KEY,
    email text,
    username text,
    display_name text,
    password_hash text,
    issuer text,
    oidc_subject text,
    groups text NOT NULL DEFAULT '[]',
    session_version integer NOT NULL DEFAULT 1,
    preferences text NOT NULL DEFAULT '{}',
    last_login_at integer,
    role text NOT NULL DEFAULT 'user',
    is_active integer NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    tenant_id text NOT NULL DEFAULT 'default',
    created_at integer NOT NULL,
    updated_at integer NOT NULL
  );

  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    userId TEXT,
    title TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    sources TEXT DEFAULT '[]',
    files TEXT DEFAULT '[]',
    mcpServerIds TEXT DEFAULT '[]',
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE INDEX idx_chats_user_id ON chats(userId);
  CREATE INDEX idx_chats_created_at ON chats(createdAt);

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    messageId TEXT NOT NULL,
    chatId TEXT NOT NULL,
    backendId TEXT NOT NULL,
    query TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    responseBlocks TEXT DEFAULT '[]',
    agenticDigest TEXT,
    status TEXT DEFAULT 'answering'
  );
  CREATE INDEX idx_messages_chat_id ON messages(chatId);
  CREATE INDEX idx_messages_chat_msg ON messages(chatId, messageId);

  CREATE TABLE mcp_client_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    authHeaderName TEXT NOT NULL DEFAULT 'Authorization',
    authHeaderEnc TEXT,
    allowedTools TEXT NOT NULL DEFAULT '[]',
    allowedGroups TEXT NOT NULL DEFAULT '[]',
    timeoutMs INTEGER NOT NULL DEFAULT 10000,
    scope TEXT NOT NULL DEFAULT 'global_optional',
    ownerUserId TEXT,
    defaultEnabled INTEGER NOT NULL DEFAULT 0,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    tenant_id TEXT NOT NULL DEFAULT 'default'
  );
  CREATE INDEX idx_mcp_client_servers_owner ON mcp_client_servers(ownerUserId);

  INSERT INTO users (id, oidc_subject, issuer, username, created_at, updated_at, last_login_at) VALUES
    ('${U1}', 'sub-1', 'https://iss.example', 'alice', ${T1_MS}, ${T1_MS}, ${T1_MS}),
    ('${U2}', 'sub-2', 'https://iss.example', 'bob', ${T2_MS}, ${T2_MS}, ${T2_MS});

  INSERT INTO chats (id, userId, title, createdAt, mcpServerIds) VALUES
    ('legacy-chat-1', '${U1}', 'Legacy Chat 1', ${T1_MS}, '["legacy-mcp-1"]'),
    ('${CHAT_UUID}', NULL, 'UUID Chat 2', ${T2_MS}, '[]'),
    ('legacy-chat-3', '${U2}', 'Legacy Chat 3', ${T3_MS}, '["${MCP_UUID}"]');

  INSERT INTO messages (messageId, chatId, backendId, query, createdAt, agenticDigest, status) VALUES
    ('m-1', 'legacy-chat-1', 'b-1', 'q1', ${T1_MS}, 'digest-1', 'completed'),
    ('m-2', '${CHAT_UUID}', 'b-2', 'q2', ${T2_MS}, NULL, 'answering'),
    ('m-3', 'legacy-chat-3', 'b-3', 'q3', ${T3_MS}, NULL, 'error');

  INSERT INTO mcp_client_servers (id, name, url, enabled, ownerUserId, defaultEnabled, createdAt, updatedAt) VALUES
    ('legacy-mcp-1', 'Server 1', 'http://localhost:9001', 1, '${U1}', 1, ${T1_MS}, ${T2_MS}),
    ('${MCP_UUID}', 'Server 2', 'http://localhost:9002', 0, NULL, 0, ${T2_MS}, ${T3_MS}),
    ('legacy-mcp-3', 'Server 3', 'http://localhost:9003', 1, '${U2}', 0, ${T3_MS}, ${T3_MS});
`;

const PRESENT_PG = `
  CREATE TABLE users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    oidc_sub text NOT NULL,
    issuer text NOT NULL,
    username text NOT NULL,
    email text,
    name text,
    groups jsonb NOT NULL DEFAULT '[]'::jsonb,
    role text NOT NULL DEFAULT 'user',
    preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
    personalization jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_login_at timestamptz NOT NULL DEFAULT now(),
    tenant_id text NOT NULL DEFAULT 'default'
  );

  CREATE TABLE chats (
    id text PRIMARY KEY,
    user_id text,
    title text NOT NULL,
    created_at timestamptz NOT NULL,
    sources jsonb NOT NULL DEFAULT '[]'::jsonb,
    files jsonb NOT NULL DEFAULT '[]'::jsonb,
    mcp_server_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
    tenant_id text NOT NULL DEFAULT 'default'
  );
  CREATE INDEX idx_chats_user_id ON chats(user_id);
  CREATE INDEX idx_chats_created_at ON chats(created_at DESC);

  CREATE TABLE messages (
    id serial PRIMARY KEY,
    message_id text NOT NULL,
    chat_id text NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    backend_id text NOT NULL,
    query text NOT NULL,
    created_at timestamptz NOT NULL,
    response_blocks jsonb NOT NULL DEFAULT '[]'::jsonb,
    agentic_digest text,
    status text NOT NULL DEFAULT 'answering'
  );
  CREATE INDEX idx_messages_chat_id ON messages(chat_id);
  CREATE INDEX idx_messages_chat_msg ON messages(chat_id, message_id);

  CREATE TABLE mcp_client_servers (
    id text PRIMARY KEY,
    name text NOT NULL,
    url text NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    auth_header_name text NOT NULL DEFAULT 'Authorization',
    auth_header_enc text,
    allowed_tools jsonb NOT NULL DEFAULT '[]'::jsonb,
    allowed_groups jsonb NOT NULL DEFAULT '[]'::jsonb,
    timeout_ms integer NOT NULL DEFAULT 10000,
    scope text NOT NULL DEFAULT 'global_optional',
    owner_user_id text,
    default_enabled boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    tenant_id text NOT NULL DEFAULT 'default'
  );
  CREATE INDEX idx_mcp_client_servers_owner ON mcp_client_servers(owner_user_id);

  INSERT INTO users (id, oidc_sub, issuer, username) VALUES
    ('${U1}'::uuid, 'sub-1', 'https://iss.example', 'alice'),
    ('${U2}'::uuid, 'sub-2', 'https://iss.example', 'bob');

  INSERT INTO chats (id, user_id, title, created_at, mcp_server_ids) VALUES
    ('legacy-chat-1', '${U1}', 'Legacy Chat 1', '${T1_PG}', '["legacy-mcp-1"]'::jsonb),
    ('${CHAT_UUID}', NULL, 'UUID Chat 2', '${T2_PG}', '[]'::jsonb),
    ('legacy-chat-3', '${U2}', 'Legacy Chat 3', '${T3_PG}', '["${MCP_UUID}"]'::jsonb);

  INSERT INTO messages (message_id, chat_id, backend_id, query, created_at, agentic_digest, status) VALUES
    ('m-1', 'legacy-chat-1', 'b-1', 'q1', '${T1_PG}', 'digest-1', 'completed'),
    ('m-2', '${CHAT_UUID}', 'b-2', 'q2', '${T2_PG}', NULL, 'answering'),
    ('m-3', 'legacy-chat-3', 'b-3', 'q3', '${T3_PG}', NULL, 'error');

  INSERT INTO mcp_client_servers (id, name, url, enabled, owner_user_id, default_enabled, created_at, updated_at) VALUES
    ('legacy-mcp-1', 'Server 1', 'http://localhost:9001', true, '${U1}', true, '${T1_PG}', '${T2_PG}'),
    ('${MCP_UUID}', 'Server 2', 'http://localhost:9002', false, NULL, false, '${T2_PG}', '${T3_PG}'),
    ('legacy-mcp-3', 'Server 3', 'http://localhost:9003', true, '${U2}', false, '${T3_PG}', '${T3_PG}');
`;

for (const [backend, open, skip] of [
  ['SQLite', openSqlite, false],
  ['PostgreSQL', openPostgres, !process.env.TEST_POSTGRES_URL],
] as const) {
  test(`${backend}: chats, messages, mcp_client_servers follow core database rules, keep all 3 rows + nulls, and pass af-verify --strict-db`, { skip }, async () => {
    const db = await open();
    try {
      await db.exec(backend === 'SQLite' ? PRESENT_SQLITE : PRESENT_PG);

      const inspectScript = `
        import { runMigrations } from ${repoImport('src/lib/db/migrate.ts')};
        import { dbRepo, ALL_CHATS } from ${repoImport('src/lib/db/repository.ts')};
        import { listMcpClientServers, getMcpClientServerById } from ${repoImport('src/lib/mcp/client.ts')};

        await runMigrations();

        const chats = await dbRepo.listChats(ALL_CHATS, 'default');
        const c1 = await dbRepo.findChatById('legacy-chat-1', '${U1}', 'default');
        const c2 = await dbRepo.findChatById('${CHAT_UUID}', ALL_CHATS, 'default');
        const m1 = await dbRepo.findMessageById('legacy-chat-1', 'm-1');
        const m2 = await dbRepo.findMessageById('${CHAT_UUID}', 'm-2');
        const m3 = await dbRepo.findMessageById('legacy-chat-3', 'm-3');
        const mcps = await listMcpClientServers('default');
        const s1 = mcps.find((s) => s.name === 'Server 1');
        const oldId = await getMcpClientServerById('legacy-mcp-1');
        const s2 = await getMcpClientServerById('${MCP_UUID}');

        console.log(JSON.stringify({
          chatCount: chats.length,
          c1: c1 ? { id: c1.id, userId: c1.userId, title: c1.title } : null,
          c2: c2 ? { id: c2.id, userId: c2.userId, title: c2.title } : null,
          m1: m1 ? { messageId: m1.messageId, chatId: m1.chatId, status: m1.status, agenticDigest: m1.agenticDigest } : null,
          m2: m2 ? { messageId: m2.messageId, chatId: m2.chatId, status: m2.status, agenticDigest: m2.agenticDigest } : null,
          m3: m3 ? { messageId: m3.messageId, chatId: m3.chatId, status: m3.status, agenticDigest: m3.agenticDigest } : null,
          mcpCount: mcps.length,
          oldId,
          s1: s1 ? { uuid: /^[0-9a-f-]{36}$/.test(s1.id), enabled: s1.enabled, defaultEnabled: s1.defaultEnabled, ownerUserId: s1.ownerUserId } : null,
          s2: s2 ? { id: s2.id, enabled: s2.enabled, defaultEnabled: s2.defaultEnabled, ownerUserId: s2.ownerUserId } : null,
        }));
      `;

      const first = await runInChild(db.env, inspectScript);
      assert.equal(first.chatCount, 3);
      assert.deepEqual(first.c1, { id: 'legacy-chat-1', userId: U1, title: 'Legacy Chat 1' });
      assert.deepEqual(first.c2, { id: CHAT_UUID, userId: null, title: 'UUID Chat 2' });
      assert.deepEqual(first.m1, { messageId: 'm-1', chatId: 'legacy-chat-1', status: 'completed', agenticDigest: 'digest-1' });
      assert.deepEqual(first.m2, { messageId: 'm-2', chatId: CHAT_UUID, status: 'answering', agenticDigest: null });
      assert.deepEqual(first.m3, { messageId: 'm-3', chatId: 'legacy-chat-3', status: 'error', agenticDigest: null });
      assert.equal(first.mcpCount, 3);
      assert.equal(first.oldId, null);
      assert.deepEqual(first.s1, { uuid: true, enabled: true, defaultEnabled: true, ownerUserId: U1 });
      assert.deepEqual(first.s2, { id: MCP_UUID, enabled: false, defaultEnabled: false, ownerUserId: null });

      if (backend === 'PostgreSQL') {
        const rows = await db.query(`
          SELECT table_name, column_name, udt_name
          FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name IN ('chats', 'messages', 'mcp_client_servers')
        `);
        const typeOf = (t: string, c: string) =>
          rows.find((r) => r.table_name === t && r.column_name === c)?.udt_name;

        assert.equal(typeOf('chats', 'id'), 'uuid');
        assert.equal(typeOf('chats', 'user_id'), 'text');
        assert.equal(typeOf('chats', 'created_at'), 'timestamptz');
        assert.equal(typeOf('messages', 'id'), 'uuid');
        assert.equal(typeOf('messages', 'chat_id'), 'uuid');
        assert.equal(typeOf('messages', 'tenant_id'), 'text');
        assert.equal(typeOf('messages', 'created_at'), 'timestamptz');
        assert.equal(typeOf('mcp_client_servers', 'id'), 'uuid');
        assert.equal(typeOf('mcp_client_servers', 'owner_subject'), 'text');
        assert.equal(typeOf('mcp_client_servers', 'is_enabled'), 'bool');
        assert.equal(typeOf('mcp_client_servers', 'is_default_enabled'), 'bool');

        // Microseconds preserved on PostgreSQL
        const tsRows = await db.query(
          `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts FROM chats WHERE external_id = 'legacy-chat-1'`,
        );
        assert.equal(tsRows[0]?.ts, T1_PG);
      }

      // Run af-verify --only db --strict-db and assert 0 findings for chats, messages, mcp_client_servers
      const verifyArgs = [
        'node_modules/@agent-fabric/verify/dist/cli.js',
        '.',
        '--only',
        'db',
        '--strict-db',
        ...(db.dbUrlFile ? ['--db-url-file', db.dbUrlFile] : ['--db-file', db.dbFile!]),
      ];
      let verifyOutput = '';
      try {
        const res = await execFileAsync(process.execPath, verifyArgs, { cwd: process.cwd() });
        verifyOutput = res.stdout + res.stderr;
      } catch (err: unknown) {
        const output = err as { stdout?: string; stderr?: string };
        verifyOutput = (output.stdout || '') + (output.stderr || '');
      }
      const targetFindings = verifyOutput
        .split(/\r?\n/)
        .filter((line) => /^\s*rule \d+: (chats|messages|mcp_client_servers)\b/.test(line));
      assert.deepEqual(targetFindings, [], `Expected 0 strict-db findings for target tables, got:\n${targetFindings.join('\n')}`);

      // Second start changes nothing
      const second = await runInChild(db.env, inspectScript);
      assert.deepEqual(second, first);
    } finally {
      await db.close();
    }
  });
}

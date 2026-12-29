import type { RagActor } from '../src/lib/rag/types';
import { afterAll, test } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { Client } from 'pg';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-bundle1-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.APP_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.AUTH_SESSION_SECRET = 'test-session-secret-for-bundle1-suite';
process.env.PUBLIC_URL = 'http://localhost:3000';
delete process.env.AF_KEYS_URL;
delete process.env.AF_KEYS_INTROSPECT_TOKEN;

import { closeDbConnections, getCoreDbClient, getSqliteDb, getSqliteInstance } from '../src/lib/db/client';
import { runMigrations } from '../src/lib/db/migrate';
import { eq } from 'drizzle-orm';
import { withTransaction } from '@agent-fabric/core/db';
import { apiKeys, users } from '../src/lib/db/schema.sqlite';

let migrations: Promise<void> | null = null;
async function ensureDb(): Promise<void> {
  if (!migrations) migrations = runMigrations();
  await migrations;
}

afterAll(async () => {
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function mcpRpc(token: string, method: string, params: unknown): Request {
  return new Request('http://localhost:3000/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

test('27237486: af_live_* keys propagate groups so group-visibility RAG collections admit agents', async () => {
  await ensureDb();
  const { authenticateApiKey, hashApiKey } = await import('../src/lib/auth/apiKeys');

  const token = `af_live_groups_${crypto.randomBytes(8).toString('hex')}`;
  const userRows = await getSqliteDb().select().from(users);
  const boundUser = userRows.find((u) => u.id === 'bundle1-user');
  if (!boundUser) {
    const now = new Date();
    await getSqliteDb().insert(users).values({
      id: 'bundle1-user',
      oidcSubject: 'bundle1-user',
      issuer: 'local',
      username: 'bundle1',
      email: 'bundle1@example.com',
      groups: ['ops'],
      role: 'user',
      preferences: {},
      createdAt: now,
      updatedAt: now,
      lastLoginAt: now,
    });
  } else {
    await getSqliteDb()
      .update(users)
      .set({ groups: ['ops'] })
      .where(eq(users.id, 'bundle1-user'));
  }

  await getSqliteDb().insert(apiKeys).values({
    id: `bundle1-central-${crypto.randomUUID()}`,
    userId: 'bundle1-user',
    name: 'bundle1-central',
    keyPrefix: token.slice(0, 18),
    keyHash: hashApiKey(token),
    scopes: ['rsch:rag:write'],
    rateLimitRpm: 600,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    tenantId: 'default',
  });

  const originalFetch = globalThis.fetch;
  const centralGroups = ['central-team'];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) === 'https://af-keys.example/api/keys/introspect') {
      return new Response(
        JSON.stringify({
          active: true,
          subject: 'bundle1-central-subject',
          tenant_id: 'default',
          grants: ['rsch:rag:write'],
          groups: centralGroups,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    process.env.AF_KEYS_URL = 'https://af-keys.example';
    process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret';

    const res = await authenticateApiKey(
      new Request('http://localhost:3000/api/mcp', {
        headers: { authorization: `Bearer ${token}` },
      }),
      ['rsch:rag:write'],
    );
    assert.ok(res.ok, 'central key should authenticate');
    if (res.ok) {
      assert.equal(res.authMethod, 'af_keys');
      assert.ok(
        res.actor.groups.includes('ops'),
        'bound local user groups are propagated to the actor',
      );

      // Group-visibility RAG collections admit the matching central agent.
      const { createCollection, canReadCollection, canWriteCollection } =
        await import('../src/lib/rag/service');
      const collection = await createCollection(
        {
          name: 'bundle1-group-col',
          slug: 'bundle1-group-col',
          visibility: 'group',
          allowedGroups: ['ops'],
        },
        res.actor,
      );
      const readable = {
        ...collection,
        documentCount: 0,
      };
      assert.ok(
        canReadCollection(readable, res.actor),
        'actor matching allowedGroups can read the group collection',
      );
      assert.ok(
        canWriteCollection(readable, res.actor),
        'actor matching allowedGroups can write the group collection',
      );

      // Fail-closed: an actor whose groups do not intersect the allowlist and
      // who is not the owner is denied.
      const outsider = {
        ...res.actor,
        userId: null,
        subject: 'outsider-key-1',
        groups: ['other'],
      };
      assert.ok(
        !canReadCollection(readable, outsider),
        'non-matching groups are denied',
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
});

test('27237486: af_live_* auth is fail-closed when no groups are present', async () => {
  await ensureDb();
  const { authenticateApiKey, hashApiKey } = await import('../src/lib/auth/apiKeys');

  const token = `af_live_nogroups_${crypto.randomBytes(8).toString('hex')}`;
  await getSqliteDb().insert(apiKeys).values({
    id: `bundle1-nogroups-${crypto.randomUUID()}`,
    userId: null,
    name: 'bundle1-nogroups',
    keyPrefix: token.slice(0, 18),
    keyHash: hashApiKey(token),
    scopes: ['rsch:rag:read'],
    rateLimitRpm: 600,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    tenantId: 'default',
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) === 'https://af-keys.example/api/keys/introspect') {
      return new Response(
        JSON.stringify({
          active: true,
          subject: 'bundle1-nogroups-subject',
          tenant_id: 'default',
          grants: ['rsch:rag:read'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    process.env.AF_KEYS_URL = 'https://af-keys.example';
    process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret';

    const res = await authenticateApiKey(
      new Request('http://localhost:3000/api/mcp', {
        headers: { authorization: `Bearer ${token}` },
      }),
      ['rsch:rag:read'],
    );
    assert.ok(res.ok);
    if (res.ok) {
      assert.deepEqual(res.actor.groups, []);
      const { canReadCollection } = await import('../src/lib/rag/service');
      const denied = canReadCollection(
        {
          id: 'nope',
          slug: 'nope',
          name: 'nope',
          description: '',
          ownerUserId: 'someone-else',
          visibility: 'group',
          allowedGroups: ['ops'],
          tenantId: 'default',
          createdAt: '',
          updatedAt: '',
          documentCount: 0,
        },
        res.actor,
      );
      assert.ok(!denied, 'empty groups must fail closed for group collections');
    }
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
});

test('1377761a: rsch_rag_create_collection MCP tool enforces rag:write and per-collection ACLs', async () => {
  await ensureDb();
  const { hashApiKey } = await import('../src/lib/auth/apiKeys');
  const { POST } = await import('../src/app/api/mcp/route');

  const writerToken = `af_rsch_live_${crypto.randomBytes(8).toString('hex')}`;
  const readerToken = `af_rsch_live_${crypto.randomBytes(8).toString('hex')}`;
  for (const [id, token, scopes] of [
    ['bundle1-mcp-writer', writerToken, ['rsch:rag:write']],
    ['bundle1-mcp-reader', readerToken, ['rsch:rag:read']],
  ] as const) {
    await getSqliteDb().insert(apiKeys).values({
      id,
      userId: null,
      name: id,
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes: [...scopes],
      rateLimitRpm: 600,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      tenantId: 'default',
    });
  }

  const createCall = (token: string, args: unknown) =>
    POST(mcpRpc(token, 'tools/call', { name: 'rsch_rag_create_collection', arguments: args }));

  const okRes = await createCall(writerToken, {
    name: 'bundle1-mcp-collection',
    slug: 'bundle1-mcp-collection',
    visibility: 'group',
    allowedGroups: ['research'],
  });
  assert.equal(okRes.status, 200);
  const okBody: { result?: { content?: { text: string }[] } } = await okRes.json();
  const toolText = okBody.result?.content?.[0]?.text ?? '';
  const created = JSON.parse(toolText);
  assert.equal(created.name, 'bundle1-mcp-collection');
  assert.equal(created.visibility, 'group');
  assert.deepEqual(created.allowedGroups, ['research']);

  // Reader (no rag:write) is rejected at the scope gate with a tool error.
  const deniedRes = await createCall(readerToken, { name: 'bundle1-denied' });
  assert.equal(deniedRes.status, 200);
  const deniedBody: { result?: { isError?: boolean; content?: { text: string }[] } } = await deniedRes.json();
  assert.equal(deniedBody.result?.isError, true);
  assert.match(
    String(deniedBody.result?.content?.[0]?.text ?? ''),
    /Missing required scope\(s\):.*rag:write/,
  );

  // REST parity: the same per-collection ACL logic gates reads/writes.
  const { listAccessibleCollections } = await import('../src/lib/rag/service');
  const readerActor: RagActor = {
    userId: null,
    subject: 'bundle1-mcp-reader',
    groups: [],
    role: 'user',
    oidcEnabled: true,
    tenantId: 'default',
  };
  const listed = await listAccessibleCollections(readerActor);
  assert.ok(
    !listed.some((c) => c.slug === 'bundle1-mcp-collection'),
    'reader without matching group cannot see the group collection',
  );
  const groupActor: RagActor = {
    ...readerActor,
    groups: ['research'],
  };
  const listedForGroup = await listAccessibleCollections(groupActor);
  assert.ok(
    listedForGroup.some((c) => c.slug === 'bundle1-mcp-collection'),
    'matching group member can see the group collection',
  );
});

test('f52cff7b: RAG crawl routes require the scrape scope for API key callers', async () => {
  await ensureDb();
  const { hashApiKey } = await import('../src/lib/auth/apiKeys');

  const ragWriteOnly = `af_rsch_live_${crypto.randomBytes(8).toString('hex')}`;
  const withScrape = `af_rsch_live_${crypto.randomBytes(8).toString('hex')}`;
  for (const [id, token, scopes] of [
    ['bundle1-crawl-noscrape', ragWriteOnly, ['rsch:rag:write']],
    ['bundle1-crawl-scrape', withScrape, ['rsch:rag:write', 'rsch:search:read']],
  ] as const) {
    await getSqliteDb().insert(apiKeys).values({
      id,
      userId: null,
      name: id,
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes: [...scopes],
      rateLimitRpm: 600,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      tenantId: 'default',
    });
  }

  const { POST: crawlPost } = await import('../src/app/api/rag/crawl/route');
  const crawlBody = JSON.stringify({
    url: 'https://example.com/bundle1',
  });

  const denied = await crawlPost(
    new Request('http://localhost:3000/api/rag/crawl', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ragWriteOnly}`,
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
      },
      body: crawlBody,
    }),
  );
  assert.equal(denied.status, 403);
  const deniedJson: { error: string; message: string } = await denied.json();
  assert.equal(deniedJson.error, 'forbidden');
  assert.match(deniedJson.message, /missing scope: rsch:search:read/);

  // A key with scrape is not rejected at the scope gate (may fail later on
  // network/scraper, but must not fail on the scrape scope check).
  const allowed = await crawlPost(
    new Request('http://localhost:3000/api/rag/crawl', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${withScrape}`,
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
      },
      body: crawlBody,
    }),
  );
  assert.notEqual(allowed.status, 403);

  const { POST: recrawlPost } = await import(
    '../src/app/api/rag/documents/[id]/recrawl/route'
  );
  const deniedRecrawl = await recrawlPost(
    new Request('http://localhost:3000/api/rag/documents/nope/recrawl', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ragWriteOnly}`,
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
      },
    }),
    { params: Promise.resolve({ id: 'nope' }) },
  );
  assert.equal(deniedRecrawl.status, 403);
  const deniedRecrawlJson: { error: string; message: string } = await deniedRecrawl.json();
  assert.equal(deniedRecrawlJson.error, 'forbidden');
  assert.match(deniedRecrawlJson.message, /missing scope: rsch:search:read/);
});

test('cef63798: MCP audit rows record the real auth method', async () => {
  await ensureDb();
  const { hashApiKey } = await import('../src/lib/auth/apiKeys');
  const { POST } = await import('../src/app/api/mcp/route');
  const { listAuditLogs } = await import('../src/lib/audit/logger');

  const localToken = `af_rsch_live_${crypto.randomBytes(8).toString('hex')}`;
  await getSqliteDb().insert(apiKeys).values({
    id: 'bundle1-audit-local',
    userId: null,
    name: 'bundle1-audit-local',
    keyPrefix: localToken.slice(0, 18),
    keyHash: hashApiKey(localToken),
    scopes: ['rsch:rag:read'],
    rateLimitRpm: 600,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    tenantId: 'default',
  });

  const res = await POST(
    mcpRpc(localToken, 'tools/call', {
      name: 'rsch_rag_list_collections',
      arguments: {},
    }),
  );
  assert.equal(res.status, 200);

  const localAudit = await listAuditLogs(50);
  const localRow = localAudit.find(
    (r) => r.resourceType === 'mcp:rsch_rag_list_collections',
  );
  assert.ok(localRow, 'MCP audit row is recorded for the local key');
  assert.equal(localRow.authMethod, 'api_key');

  const centralToken = `af_live_audit_${crypto.randomBytes(8).toString('hex')}`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) === 'https://af-keys.example/api/keys/introspect') {
      return new Response(
        JSON.stringify({
          active: true,
          subject: 'bundle1-audit-subject',
          tenant_id: 'default',
          grants: ['rsch:rag:read'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    process.env.AF_KEYS_URL = 'https://af-keys.example';
    // af-core keeps one af-keys client per configuration; a new token gets this mock.
    process.env.AF_KEYS_INTROSPECT_TOKEN = 'introspect-secret-audit';

    const centralRes = await POST(
      mcpRpc(centralToken, 'tools/call', {
        name: 'rsch_rag_list_collections',
        arguments: {},
      }),
    );
    assert.equal(centralRes.status, 200);

    // MCP audit rows are written fire-and-forget; allow a brief settle.
    await new Promise((r) => setTimeout(r, 250));
    const centralAudit = await listAuditLogs(50);
    const centralRows = centralAudit.filter(
      (r) =>
        r.resourceType === 'mcp:rsch_rag_list_collections' &&
        String(r.actor ?? '').endsWith('bundle1-audit-subject'),
    );
    assert.ok(centralRows.length > 0, 'MCP audit row for the af_live_* key is recorded');
    assert.equal(
      centralRows.at(-1)?.authMethod,
      'af_keys',
      'af_live_* keys must be audited with authMethod "af_keys", not "api_key"',
    );
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
});

test('rsch-108: a secret in an audit detail is removed from every stored column', async () => {
  await ensureDb();
  const { writeAuditLog } = await import('../src/lib/audit/logger');
  await writeAuditLog({
    action: 'rsch108.secret',
    detail: { apiKey: 'clear-key-rsch108', note: 'password=clear-pw-rsch108' },
  });
  const row = getSqliteInstance()
    .prepare("SELECT * FROM audit_logs WHERE action = 'rsch108.secret'")
    .get() as Record<string, unknown>;
  assert.doesNotMatch(JSON.stringify(row), /clear-key-rsch108|clear-pw-rsch108/);
  // Core keeps a structured copy beside the text; it holds the redacted value.
  assert.match(String(row.detail_data), /apiKey/);
});

test('rsch-108: the audit list holds one tenant, the default one when none is named', async () => {
  await ensureDb();
  const { listAuditLogs, writeAuditLog } = await import('../src/lib/audit/logger');
  for (const tenantId of ['rsch108-a', 'rsch108-b', ' ']) {
    await writeAuditLog({ action: 'rsch108.tenant', resourceId: tenantId.trim(), tenantId });
  }
  const ids = async (tenantId?: string) =>
    (await listAuditLogs(500, tenantId))
      .filter((r) => r.action === 'rsch108.tenant')
      .map((r) => [r.tenantId, r.resourceId]);
  assert.deepEqual(await ids('rsch108-a'), [['rsch108-a', 'rsch108-a']]);
  assert.deepEqual(await ids('rsch108-b'), [['rsch108-b', 'rsch108-b']]);
  assert.deepEqual(await ids(), [['default', null]]);
});

test('rsch-108: a failed audit insert inside a transaction fails the change', async () => {
  await ensureDb();
  const { writeAuditLog } = await import('../src/lib/audit/logger');
  const sqlite = getSqliteInstance();
  sqlite.exec(`
    CREATE TABLE rsch108_change (id TEXT);
    CREATE TRIGGER rsch108_refuse BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit refused'); END;`);
  try {
    await assert.rejects(
      withTransaction(getCoreDbClient(), async (tx) => {
        sqlite.prepare("INSERT INTO rsch108_change VALUES ('c1')").run();
        await writeAuditLog({ action: 'rsch108.change' }, { tx });
      }),
      (err: Error) => /audit refused/.test(`${err.message} ${(err.cause as Error)?.message}`),
    );
    assert.deepEqual(sqlite.prepare('SELECT id FROM rsch108_change').all(), []);
    // Outside a transaction auditing still never breaks the caller.
    assert.equal(await writeAuditLog({ action: 'rsch108.change' }), null);
  } finally {
    sqlite.exec('DROP TRIGGER rsch108_refuse; DROP TABLE rsch108_change;');
  }
});

type ConvertedResult = {
  listed: (typeof OLD_ROW)[];
  other: unknown[];
  failed: string;
  changes: { id: string }[];
  kept: { id: string; created_at: string }[];
};

/** Runs `body` in its own process, for a database this process is not bound to. */
async function inProcess(env: Record<string, string> & { DATA_DIR: string }, body: string): Promise<ConvertedResult> {
  const script = path.join(env.DATA_DIR, 'run.cts');
  const src = (p: string) => JSON.stringify(path.join(process.cwd(), 'src', p));
  fs.writeFileSync(
    script,
    `(async () => {
      const { runMigrations } = require(${src('lib/db/migrate')});
      const audit = require(${src('lib/audit/logger')});
      const { getCoreDbClient } = require(${src('lib/db/client')});
      const { withTransaction } = require(${JSON.stringify(require.resolve('@agent-fabric/core/db'))});
      await runMigrations();
      ${body}
    })().then((out) => { process.stdout.write('\\nRESULT ' + JSON.stringify(out ?? null)); process.exit(0); })
      .catch((err) => { console.error(err); process.exit(1); });`,
  );
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', script], {
    env: {
      PATH: process.env.PATH!,
      HOME: process.env.HOME!,
      NODE_ENV: 'test',
      AUTH_MODE: 'open-dev',
      APP_ENCRYPTION_KEY: process.env.APP_ENCRYPTION_KEY!,
      ...env,
    },
  });
  return JSON.parse(stdout.split('\nRESULT ').pop()!);
}

const OLD_AUDIT_TABLE = `CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY, actor TEXT, auth_method TEXT, resource_type TEXT, resource_id TEXT,
  action TEXT NOT NULL, summary TEXT, detail TEXT, tenant_id TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL);
  CREATE INDEX audit_logs_created_at_idx ON audit_logs(created_at);`;

const OLD_ROW = {
  id: '3f0c2f9e-1d55-4a57-9a43-1d3c7c1f0a11',
  actor: 'user-1',
  authMethod: 'session',
  resourceType: '/api/config',
  resourceId: 'r1',
  action: 'update',
  summary: 'kept',
  detail: '{"outcome":"success"}',
  tenantId: 't1',
  createdAt: '2026-12-01T10:20:30.456Z',
};

const OLD_INSERT = `INSERT INTO audit_logs VALUES (${Object.values(OLD_ROW)
  .map((v) => `'${v}'`)
  .join(', ')})`;

/** Lists, then tries a change whose audit row the database refuses. */
const convertedBody = (refuse: string) => `
  const listed = await audit.listAuditLogs(10, 't1');
  const other = await audit.listAuditLogs(10, 't2');
  const client = getCoreDbClient();
  const run = (sql) => client.backend === 'postgres' ? client.pool.query(sql).then((r) => r.rows) : client.sqlite.prepare(sql).all();
  const exec = (sql) => client.backend === 'postgres' ? client.pool.query(sql) : client.sqlite.exec(sql);
  await exec('CREATE TABLE rsch108_change (id TEXT)');
  await exec(${JSON.stringify(refuse)});
  let failed = null;
  try {
    await withTransaction(client, async (tx) => {
      const insert = "INSERT INTO rsch108_change VALUES ('c1')";
      if (tx.backend === 'postgres') await tx.client.query(insert);
      else tx.sqlite.exec(insert);
      await audit.writeAuditLog({ action: 'rsch108.change' }, { tx });
    });
  } catch (err) {
    failed = String(err.message) + ' ' + String(err.cause && err.cause.message);
  }
  return {
    listed,
    other,
    failed,
    changes: await run('SELECT id FROM rsch108_change'),
    kept: await run('SELECT id, created_at FROM audit_logs_before_core'),
  };
`;

function assertConverted(out: ConvertedResult): void {
  assert.deepEqual(out.listed, [OLD_ROW]);
  assert.deepEqual(out.other, []);
  assert.deepEqual(out.kept, [{ id: OLD_ROW.id, created_at: OLD_ROW.createdAt }]);
  assert.match(out.failed, /audit refused/);
  assert.deepEqual(out.changes, []);
}

test('rsch-108: SQLite audit rows move to core\'s table, the old table is kept', async () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'old-'));
  fs.mkdirSync(path.join(dir, 'data'));
  const db = new Database(path.join(dir, 'data', 'db.sqlite'));
  db.exec(`${OLD_AUDIT_TABLE} ${OLD_INSERT};`);
  db.close();
  const env = { DATA_DIR: dir, DB_BACKEND: 'sqlite' };
  assertConverted(
    await inProcess(
      env,
      convertedBody("CREATE TRIGGER refuse BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'audit refused'); END"),
    ),
  );
});

test(
  'rsch-108: PostgreSQL audit rows move to core\'s table, a refused one fails its transaction',
  { skip: !process.env.TEST_POSTGRES_URL },
  async () => {
    const name = `rsch108_${crypto.randomBytes(4).toString('hex')}`;
    const admin = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(process.env.TEST_POSTGRES_URL!);
    url.pathname = `/${name}`;
    try {
      const old = new Client({ connectionString: url.href });
      await old.connect();
      await old.query(`${OLD_AUDIT_TABLE} ${OLD_INSERT};`);
      await old.end();
      const env = {
        DATA_DIR: fs.mkdtempSync(path.join(tmpDir, 'pg-')),
        DB_BACKEND: 'postgres',
        DATABASE_URL: url.href,
        DB_SSL: 'disable',
      };
      assertConverted(
        await inProcess(
          env,
          convertedBody(`
            CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit refused'; END $$;
            CREATE TRIGGER refuse BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION refuse();`),
        ),
      );
    } finally {
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    }
  },
);

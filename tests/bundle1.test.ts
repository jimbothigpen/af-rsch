import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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

import { closeDbConnections, getSqliteDb } from '../src/lib/db/client';
import { runMigrations } from '../src/lib/db/migrate';
import { eq } from 'drizzle-orm';
import { apiKeys, users } from '../src/lib/db/schema.sqlite';

let migrations: Promise<void> | null = null;
async function ensureDb(): Promise<void> {
  if (!migrations) migrations = runMigrations();
  await migrations;
}

after(async () => {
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
  const boundUser = userRows.find((u: any) => u.id === 'bundle1-user');
  if (!boundUser) {
    await getSqliteDb().insert(users).values({
      id: 'bundle1-user',
      oidcSub: 'bundle1-user',
      issuer: 'local',
      username: 'bundle1',
      email: 'bundle1@example.com',
      groups: ['ops'],
      role: 'user',
      preferences: {},
      personalization: {},
      createdAt: new Date().toISOString(),
      lastLoginAt: new Date().toISOString(),
    } as any);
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
    scopes: ['rag:read', 'rag:write'],
    rateLimitRpm: 600,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date().toISOString(),
    tenantId: 'default',
  });

  const originalFetch = globalThis.fetch;
  const centralGroups = ['central-team'];
  globalThis.fetch = (async (input: any, init?: any) => {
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
      ['rag:write'],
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
    scopes: ['rag:read'],
    rateLimitRpm: 600,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date().toISOString(),
    tenantId: 'default',
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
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
      ['rag:read'],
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
    ['bundle1-mcp-writer', writerToken, ['rag:write']],
    ['bundle1-mcp-reader', readerToken, ['rag:read']],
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
      createdAt: new Date().toISOString(),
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
  const okBody: any = await okRes.json();
  const toolText = okBody.result?.content?.[0]?.text ?? '';
  const created = JSON.parse(toolText);
  assert.equal(created.name, 'bundle1-mcp-collection');
  assert.equal(created.visibility, 'group');
  assert.deepEqual(created.allowedGroups, ['research']);

  // Reader (no rag:write) is rejected at the scope gate.
  const deniedRes = await createCall(readerToken, { name: 'bundle1-denied' });
  assert.equal(deniedRes.status, 403);
  const deniedBody: any = await deniedRes.json();
  assert.match(String(deniedBody.error), /missing scope: rag:write/);

  // REST parity: the same per-collection ACL logic gates reads/writes.
  const { listAccessibleCollections } = await import('../src/lib/rag/service');
  const readerActor: any = {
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
  const groupActor: any = {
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
    ['bundle1-crawl-noscrape', ragWriteOnly, ['rag:write']],
    ['bundle1-crawl-scrape', withScrape, ['rag:write', 'scrape']],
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
      createdAt: new Date().toISOString(),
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
  const deniedJson: any = await denied.json();
  assert.match(deniedJson.error, /missing scope: scrape/);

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
  const deniedRecrawlJson: any = await deniedRecrawl.json();
  assert.match(deniedRecrawlJson.error, /missing scope: scrape/);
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
    scopes: ['rag:read'],
    rateLimitRpm: 600,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date().toISOString(),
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
    (r: any) => r.resourceType === 'mcp:rsch_rag_list_collections',
  );
  assert.ok(localRow, 'MCP audit row is recorded for the local key');
  assert.equal(localRow.authMethod, 'api_key');

  const centralToken = `af_live_audit_${crypto.randomBytes(8).toString('hex')}`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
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
      (r: any) =>
        r.resourceType === 'mcp:rsch_rag_list_collections' &&
        String(r.actor ?? '').endsWith('bundle1-audit-subject'),
    );
    assert.ok(centralRows.length > 0, 'MCP audit row for the af_live_* key is recorded');
    assert.equal(
      centralRows[centralRows.length - 1].authMethod,
      'af_keys',
      'af_live_* keys must be audited with authMethod "af_keys", not "api_key"',
    );
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AF_KEYS_URL;
    delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  }
});

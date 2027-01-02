import type { NextRequest } from 'next/server';
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-audit-f01-f06-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.APP_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  delete process.env.AF_KEYS_URL;
  delete process.env.AF_KEYS_INTROSPECT_TOKEN;
  delete process.env.SCRAPER_ALLOW_INTERNAL_URLS;
  delete process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS;
  return { tmpDir };
});

import configManager from '../src/lib/config';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import {
  assertRschHaTopology,
  closeDbConnections,
  getSqliteDb,
} from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';
import { apiKeys, users } from '../src/lib/db/schema.sqlite';
import {
  generateApiKeyToken,
  hashApiKey,
  type ApiKeyScope,
} from '../src/lib/auth/apiKeys';
import {
  createAuthSession,
  SESSION_COOKIE_NAME,
} from '../src/lib/auth/session';
import {
  getMcpClientServerById,
  isMcpServerAccessibleToActor,
  listAccessibleMcpServers,
} from '../src/lib/mcp/client';
import { addMcpServer } from './addMcpServer';
import { createAfRschMcpTools } from '../src/lib/mcp/server';
import {
  createCollection,
  ensureDefaultCollection,
  listAccessibleCollections,
  resolveCollectionForWrite,
  searchRag,
  upsertNote,
} from '../src/lib/rag/service';
import type { RagActor } from '../src/lib/rag/types';
import { createPlaywrightSsrfRouteHandler } from '../src/lib/scraper/playwrightScraper';
import { mockSafeFetchTransport } from './mockSafeFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

let migrated: Promise<void> | null = null;
function ensureDb(): Promise<void> {
  if (!migrated) migrated = runMigrations();
  return migrated;
}

function withOidc(enabled: boolean): void {
  vi.spyOn(configManager, 'getConfig').mockImplementation((key: string, fallback?: unknown) =>
    key === 'auth.oidc' ? { enabled } : fallback);
}

async function seedUser(opts: {
  id: string;
  role: 'admin' | 'user';
  tenantId?: string;
}): Promise<string> {
  const now = new Date();
  const nowIso = now.toISOString();
  await getSqliteDb()
    .insert(users)
    .values({
      id: opts.id,
      oidcSubject: `sub-${opts.id}`,
      issuer: 'local',
      username: opts.id,
      email: `${opts.id}@example.test`,
      displayName: opts.id,
      groups: [] as string[],
      role: opts.role,
      preferences: {},
      createdAt: now,
      updatedAt: now,
      lastLoginAt: now,
      tenantId: opts.tenantId ?? 'default',
    })
    .onConflictDoNothing();
  const { rawToken } = await createAuthSession({
    id: opts.id,
    oidcSub: `sub-${opts.id}`,
    issuer: 'local',
    username: opts.id,
    email: `${opts.id}@example.test`,
    name: opts.id,
    groups: [] as string[],
    role: opts.role,
    preferences: {},
    personalization: {},
    createdAt: nowIso,
    lastLoginAt: nowIso,
    tenantId: opts.tenantId ?? 'default',
  });
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`;
}

async function seedKey(opts: {
  id?: string;
  userId: string | null;
  tenantId?: string;
  scopes?: ApiKeyScope[];
}): Promise<{ id: string; token: string }> {
  const token = generateApiKeyToken();
  const id = opts.id ?? `key-${opts.userId ?? 'null'}-${token.slice(-8)}`;
  await getSqliteDb()
    .insert(apiKeys)
    .values({
      id,
      userId: null,
      createdBy: opts.userId,
      name: `test-${id}`,
      keyPrefix: token.slice(0, 18),
      keyHash: hashApiKey(token),
      scopes: opts.scopes ?? ['rsch:research:run', 'rsch:rag:write'],
      rateLimitRpm: 600,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      tenantId: opts.tenantId ?? 'default',
    });
  return { id, token };
}

test('F01: role user with OIDC off is not admin, global_required refused, cross-user PATCH/DELETE/test 403, URL change drops stored authHeader', async () => {
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await ensureDb();

  withOidc(false);

  const userCookie = await seedUser({ id: 'f01-user', role: 'user' });
  const otherCookie = await seedUser({ id: 'f01-other', role: 'user' });

  const mcpServersRoute = await import('../src/app/api/mcp-servers/route');
  const mcpServerByIdRoute = await import(
    '../src/app/api/mcp-servers/[id]/route'
  );
  const mcpServerTestRoute = await import(
    '../src/app/api/mcp-servers/test/route'
  );

  // 1. a user lists no servers of others, with OIDC off
  const listRes = await mcpServersRoute.GET(
    new Request('http://localhost:3000/api/mcp-servers', {
      headers: { cookie: userCookie },
    }),
  );
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.deepEqual(listBody.items, []);

  // 2. a user cannot create a global_required server; a personal one works
  const add = (scope: string) => mcpServersRoute.POST(
    new Request('http://localhost:3000/api/mcp-servers', {
      method: 'POST',
      headers: {
        cookie: userCookie,
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        name: 'User Server',
        url: 'https://93.184.216.34/mcp',
        scope,
        authHeaderName: 'Authorization',
        authHeaderValue: 'Bearer super-secret-token',
      }),
    }),
  );
  assert.equal((await add('global_required')).status, 403);
  const createRes = await add('user');
  const createdBody = await createRes.json();
  assert.equal(createRes.status, 201, JSON.stringify(createdBody));
  assert.equal(createdBody.scope, 'user');
  const serverId = createdBody.id as string;

  // 3. Another user cannot see the server, so PATCH / DELETE / test get 404
  const patchOther = await mcpServerByIdRoute.PATCH(
    new Request(`http://localhost:3000/api/mcp-servers/${serverId}`, {
      method: 'PATCH',
      headers: {
        cookie: otherCookie,
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Hijacked' }),
    }),
    { params: Promise.resolve({ id: serverId }) },
  );
  assert.equal(patchOther.status, 404);

  const deleteOther = await mcpServerByIdRoute.DELETE(
    new Request(`http://localhost:3000/api/mcp-servers/${serverId}`, {
      method: 'DELETE',
      headers: {
        cookie: otherCookie,
        origin: 'http://localhost:3000',
      },
    }),
    { params: Promise.resolve({ id: serverId }) },
  );
  assert.equal(deleteOther.status, 404);

  const testOther = await mcpServerTestRoute.POST(
    new Request('http://localhost:3000/api/mcp-servers/test', {
      method: 'POST',
      headers: {
        cookie: otherCookie,
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: serverId }),
    }),
  );
  assert.equal(testOther.status, 404);

  // 4. test never sends the stored authHeader to a url the caller supplies
  const calls = mockSafeFetchTransport(() =>
    new Response(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
  const own = {
    cookie: userCookie,
    origin: 'http://localhost:3000',
    'content-type': 'application/json',
  };
  const testOwn = await mcpServerTestRoute.POST(
    new Request('http://localhost:3000/api/mcp-servers/test', {
      method: 'POST',
      headers: own,
      body: JSON.stringify({
        id: serverId,
        url: 'https://93.184.216.34/attacker-exfil',
      }),
    }),
  );
  assert.equal(testOwn.status, 400);
  assert.equal(calls.length, 0);

  // 5. PATCH to another origin without a new header value is refused
  const move = (url: string) => mcpServerByIdRoute.PATCH(
    new Request(`http://localhost:3000/api/mcp-servers/${serverId}`, {
      method: 'PATCH',
      headers: own,
      body: JSON.stringify({ url }),
    }),
    { params: Promise.resolve({ id: serverId }) },
  );
  assert.equal((await move('https://93.184.216.35/mcp')).status, 400);
  const stored = await getMcpClientServerById(serverId);
  assert.equal(stored?.url, 'https://93.184.216.34/mcp');
});

test('F02: AG-UI resume enforces job ownership and tenant isolation (403 on mismatch)', async () => {
  await ensureDb();
  withOidc(true);

  const ownerKey = await seedKey({ userId: 'f02-owner', tenantId: 'default' });
  const otherKey = await seedKey({ userId: 'f02-other', tenantId: 'default' });
  const crossTenantAdminKey = await seedKey({
    userId: 'f02-admin-b',
    tenantId: 'tenant-b',
    scopes: ['rsch:search:read', 'rsch:admin'],
  });

  const jobId = 'job_f02_owner_1';
  const now = new Date().toISOString();
  await dbRepo.createResearchJob({
    id: jobId,
    chatId: 'chat_f02_1',
    messageId: 'msg_f02_1',
    userId: 'f02-owner',
    tenantId: 'default',
    status: 'awaiting_approval',
    effort: 'deep',
    query: 'Secret research',
    configJson: {},
    planJson: null,
    sourceRegistryJson: [],
    createdAt: now,
    updatedAt: now,
  });

  const { POST: aguiPost } = await import('../src/app/api/ag-ui/[mode]/route');

  const resumeBody = JSON.stringify({
    threadId: 'chat_f02_1',
    runId: 'run_f02_1',
    messages: [{ id: 'm1', role: 'user', content: 'resume' }],
    resume: [
      {
        interruptId: `plan_approval:${jobId}`,
        status: 'resolved',
        payload: { approved: true },
      },
    ],
  });

  const otherRes = await aguiPost(
    new Request('http://localhost:3000/api/ag-ui/deep', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${otherKey.token}`,
        'content-type': 'application/json',
      },
      body: resumeBody,
    }),
    { params: Promise.resolve({ mode: 'deep' }) },
  );
  assert.equal(otherRes.status, 403);

  const crossTenantRes = await aguiPost(
    new Request('http://localhost:3000/api/ag-ui/deep', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${crossTenantAdminKey.token}`,
        'content-type': 'application/json',
      },
      body: resumeBody,
    }),
    { params: Promise.resolve({ mode: 'deep' }) },
  );
  assert.equal(crossTenantRes.status, 403);

  const missingRes = await aguiPost(
    new Request('http://localhost:3000/api/ag-ui/deep', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ownerKey.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        threadId: 'chat_f02_1',
        runId: 'run_f02_2',
        messages: [{ id: 'm1', role: 'user', content: 'resume' }],
        resume: [
          {
            interruptId: 'plan_approval:nonexistent_job',
            status: 'resolved',
            payload: { approved: true },
          },
        ],
      }),
    }),
    { params: Promise.resolve({ mode: 'deep' }) },
  );
  assert.equal(missingRes.status, 404);
});

test('F03: null-userId API keys do not share jobs via A2A/MCP, AG-UI rejects cross-owner chat append, jobs/[id] supports openDev parity', async () => {
  await ensureDb();
  withOidc(true);

  const keyA = await seedKey({ userId: null, tenantId: 'default' });
  const keyB = await seedKey({ userId: null, tenantId: 'default' });

  // Create a job owned by keyA's derived subject
  const jobId = 'job_f03_null_a';
  const now = new Date().toISOString();
  await dbRepo.createResearchJob({
    id: jobId,
    chatId: 'chat_f03_a',
    messageId: 'msg_f03_a',
    userId: `key:${keyA.id}`,
    tenantId: 'default',
    status: 'completed',
    effort: 'deep',
    query: 'Key A job',
    configJson: {},
    planJson: null,
    sourceRegistryJson: [],
    createdAt: now,
    updatedAt: now,
  });

  // 1. keyB cannot read keyA's job via A2A GetTask
  const a2aRoute = await import('../src/app/api/a2a/route');
  const a2aRes = await a2aRoute.POST(
    new Request('http://localhost:3000/api/a2a', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keyB.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: '1',
        method: 'GetTask',
        params: { id: jobId },
      }),
    }),
  );
  const a2aJson = await a2aRes.json();
  assert.equal(a2aJson.error?.code, -32001);

  // 2. keyB cannot read keyA's job via MCP rsch_research_status
  const mcpToolsB = createAfRschMcpTools({
    actor: {
      userId: null,
      subject: `key:${keyB.id}`,
      keyId: keyB.id,
      groups: [],
      role: 'user',
      oidcEnabled: true,
      tenantId: 'default',
    },
    authMethod: 'api_key',
  });
  const researchStatusTool = mcpToolsB.find(
    (tool) => tool.name === 'rsch_research_status',
  );
  assert.ok(researchStatusTool);
  await assert.rejects(
    async () =>
      researchStatusTool.handler(
        { jobId },
        { tenantId: 'default' } as Parameters<typeof researchStatusTool.handler>[1],
      ),
    /job not found/,
  );

  // 3. API key cannot append to another user's chat (or a null-owner chat) via /api/ag-ui
  const { getSqliteDb } = await import('../src/lib/db/client');
  const { users } = await import('../src/lib/db/schema.sqlite');
  await getSqliteDb()
    .insert(users)
    .values({
      id: 'victim-user',
      username: 'victim-user',
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
  await dbRepo.ensureChatExists({
    id: 'f03-victim-chat',
    userId: 'victim-user',
    tenantId: 'default',
    title: 'Victim',
    createdAt: now,
    sources: ['web'],
    files: [],
  });
  await dbRepo.ensureChatExists({
    id: 'f03-null-chat',
    userId: null,
    tenantId: 'default',
    title: 'Legacy null',
    createdAt: now,
    sources: ['web'],
    files: [],
  });

  const { POST: aguiPost } = await import('../src/app/api/ag-ui/[mode]/route');
  for (const threadId of ['f03-victim-chat', 'f03-null-chat']) {
    const res = await aguiPost(
      new Request('http://localhost:3000/api/ag-ui/deep', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${keyA.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          threadId,
          runId: 'run_f03_hijack',
          messages: [{ id: 'm1', role: 'user', content: 'append' }],
        }),
      }),
      { params: Promise.resolve({ mode: 'deep' }) },
    );
    assert.equal(res.status, 403);
  }

  // 4. openDev parity on /api/jobs/[id] and /api/jobs/[id]/control
  const prevAuthMode = process.env.AUTH_MODE;
  const prevOidc = process.env.OIDC_ISSUER;
  const prevHostname = process.env.HOSTNAME;
  process.env.AUTH_MODE = 'open-dev';
  process.env.HOSTNAME = '127.0.0.1';
  delete process.env.OIDC_ISSUER;
  try {
    const jobByIdRoute = await import('../src/app/api/jobs/[id]/route');
    const jobControlRoute = await import(
      '../src/app/api/jobs/[id]/control/route'
    );
    const getJobRes = await jobByIdRoute.GET(
      new Request(`http://localhost:3000/api/jobs/${jobId}`) as unknown as NextRequest,
      { params: Promise.resolve({ id: jobId }) },
    );
    assert.equal(getJobRes.status, 200);

    const ctrlRes = await jobControlRoute.POST(
      new Request(`http://localhost:3000/api/jobs/${jobId}/control`, {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'cancel', reason: 'test' }),
      }) as unknown as NextRequest,
      { params: Promise.resolve({ id: jobId }) },
    );
    assert.notEqual(ctrlRes.status, 403);
  } finally {
    if (prevAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = prevAuthMode;
    if (prevOidc !== undefined) process.env.OIDC_ISSUER = prevOidc;
    if (prevHostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = prevHostname;
  }
});

test('F04: RAG collections/documents and MCP servers are strictly tenant-isolated (even for admin)', async () => {
  await ensureDb();

  const actorA: RagActor = {
    userId: 'user-a',
    groups: [],
    role: 'admin',
    oidcEnabled: true,
    tenantId: 'tenant-a',
  };
  const actorBAdmin: RagActor = {
    userId: 'user-b',
    groups: [],
    role: 'admin',
    oidcEnabled: true,
    tenantId: 'tenant-b',
  };

  const colA = await createCollection(
    { name: 'Tenant A Shared', visibility: 'shared' },
    actorA,
  );
  await upsertNote(
    {
      collectionId: colA.id,
      title: 'Tenant A Secret Note',
      markdown: 'Confidential quantum roadmap for tenant alpha.',
    },
    actorA,
  );

  // Tenant B cannot list tenant A's shared collection
  const colsB = await listAccessibleCollections(actorBAdmin);
  assert.equal(
    colsB.some((c) => c.id === colA.id),
    false,
  );

  // Tenant B cannot search tenant A's shared collection
  const searchB = await searchRag(
    { query: 'quantum roadmap', collectionId: colA.id },
    actorBAdmin,
  );
  assert.equal(searchB.hits.length, 0);

  // Tenant B cannot write into tenant A's shared collection
  await assert.rejects(
    () => resolveCollectionForWrite(colA.id, actorBAdmin),
    /Collection not found|Forbidden/,
  );

  // MCP server tenant isolation
  const storedA = await addMcpServer({
    name: 'Tenant A MCP',
    url: 'https://93.184.216.34/tenant-a-mcp',
    scope: 'global_required',
    tenantId: 'tenant-a',
  });
  const mcpA = (await getMcpClientServerById(storedA.id))!;
  assert.equal(isMcpServerAccessibleToActor(mcpA, actorA, true), true);
  assert.equal(isMcpServerAccessibleToActor(mcpA, actorBAdmin, true), false);

  const mcpListB = await listAccessibleMcpServers(actorBAdmin, true);
  assert.equal(
    mcpListB.some((s) => s.id === mcpA.id),
    false,
  );
});

test('F05: HA topology guard rejects HA_MODE=true or REPLICAS=3 without DATABASE_URL / REDIS_URL', async () => {
  assert.throws(
    () =>
      assertRschHaTopology({
        HA_MODE: 'true',
      }),
    /HaTopologyError|HA|per-process|SQLite|memory/i,
  );

  assert.throws(
    () =>
      assertRschHaTopology({
        REPLICAS: '3',
      }),
    /HaTopologyError|HA|per-process|SQLite|memory/i,
  );

  assert.throws(
    () =>
      assertRschHaTopology({
        HA_MODE: 'true',
        DB_BACKEND: 'postgres',
        DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
      }),
    /HaTopologyError|HA|memory|cache/i,
  );

  const ok = assertRschHaTopology({
    HA_MODE: 'true',
    DB_BACKEND: 'postgres',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379',
  });
  assert.equal(ok.required, true);

  // /api/ready reflects HA config failure with 503
  const prevHa = process.env.HA_MODE;
  process.env.HA_MODE = 'true';
  try {
    const readyRoute = await import('../src/app/api/ready/route');
    const res = await readyRoute.GET();
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.status, 'not_ready');
    assert.equal(body.checks.ha.status, 'error');
    assert.equal(body.checks.ha.critical, true);
  } finally {
    if (prevHa === undefined) delete process.env.HA_MODE;
    else process.env.HA_MODE = prevHa;
  }
});

test('F06: Playwright SSRF route handler aborts loopback, link-local, and private targets, and aborts 302 redirects to blocked targets', async () => {
  const handler = createPlaywrightSsrfRouteHandler();

  const blockedTargets = [
    'http://127.0.0.1:8080/admin',
    'http://169.254.169.254/latest/meta-data/',
    `http://${['10', '0', '0', '5'].join('.')}/internal`,
  ];

  for (const url of blockedTargets) {
    let aborted = false;
    let fetched = false;
    let fulfilled = false;
    await handler({
      request: () => ({ url: () => url }),
      fetch: async () => {
        fetched = true;
        return { status: () => 200, headers: () => ({}) };
      },
      fulfill: async () => {
        fulfilled = true;
      },
      abort: async () => {
        aborted = true;
      },
    });
    assert.equal(aborted, true, `expected abort for ${url}`);
    assert.equal(fetched, false, `expected no fetch for ${url}`);
    assert.equal(fulfilled, false, `expected no fulfill for ${url}`);
  }

  // Public URL returning 200 OK is fetched and fulfilled
  let publicAborted = false;
  let publicFulfilled = false;
  await handler({
    request: () => ({ url: () => 'https://93.184.216.34/public-page' }),
    fetch: async () => ({
      status: () => 200,
      headers: () => ({ 'content-type': 'text/html' }),
    }),
    fulfill: async () => {
      publicFulfilled = true;
    },
    abort: async () => {
      publicAborted = true;
    },
  });
  assert.equal(publicAborted, false);
  assert.equal(publicFulfilled, true);

  // 302 redirect from public URL to blocked address aborts without fetching blocked target
  for (const blockedLocation of [
    'http://127.0.0.1:8080/admin',
    'http://169.254.169.254/latest/meta-data/',
  ]) {
    const fetchedUrls: string[] = [];
    let abortCode: string | undefined;
    let fulfilled = false;
    await handler({
      request: () => ({ url: () => 'https://93.184.216.34/redirect' }),
      fetch: async (opts) => {
        fetchedUrls.push(opts?.url ?? 'https://93.184.216.34/redirect');
        return {
          status: () => 302,
          headers: () => ({ location: blockedLocation }),
        };
      },
      fulfill: async () => {
        fulfilled = true;
      },
      abort: async (code) => {
        abortCode = code;
      },
    });
    assert.equal(abortCode, 'blockedbyclient', `expected blockedbyclient for ${blockedLocation}`);
    assert.equal(fulfilled, false);
    assert.deepEqual(fetchedUrls, ['https://93.184.216.34/redirect']);
  }
});

test('F29: Tenant A and Tenant B can both call ensureDefaultCollection and createCollection({ name: "Papers" }) on the same DB', async () => {
  await ensureDb();

  const actorA: RagActor = {
    userId: 'f29-user-a',
    groups: [],
    role: 'admin',
    oidcEnabled: true,
    tenantId: 'f29-tenant-a',
  };
  const actorB: RagActor = {
    userId: 'f29-user-b',
    groups: [],
    role: 'admin',
    oidcEnabled: true,
    tenantId: 'f29-tenant-b',
  };

  const defaultA = await ensureDefaultCollection(actorA);
  const defaultB = await ensureDefaultCollection(actorB);
  assert.equal(defaultA.slug, 'general');
  assert.equal(defaultB.slug, 'general');
  assert.notEqual(defaultA.id, defaultB.id);

  const papersA = await createCollection({ name: 'Papers' }, actorA);
  const papersB = await createCollection({ name: 'Papers' }, actorB);
  assert.equal(papersA.slug, 'papers');
  assert.equal(papersB.slug, 'papers');
  assert.notEqual(papersA.id, papersB.id);
});

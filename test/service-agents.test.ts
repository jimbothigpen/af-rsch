import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, test, vi } from 'vitest';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-service-agents-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.AUTH_MODE = 'local';
  process.env.OIDC_ENABLED = 'false';
  process.env.HOSTNAME = '127.0.0.1';
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-service-agents-0123456789';
  process.env.APP_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.PUBLIC_URL = 'http://localhost:3000';
  return { tmpDir };
});

import configManager from '../src/lib/config';
import { createApiKey } from '../src/lib/auth/apiKeys';
import { getLocalUserStore } from '../src/lib/auth/local';
import { getSessionManager, SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import {
  createCollection,
  getAccessibleDocument,
  SYSTEM_ADMIN_ACTOR,
  upsertNote,
} from '../src/lib/rag/service';

const BASE = 'http://localhost:3000';

type ScriptedCall = {
  toolName: string;
  args: Record<string, unknown>;
};

let nextScriptedToolCall: ScriptedCall | null = null;

const modelServer = http.createServer((req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-test', object: 'model' }] }));
    return;
  }
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const parsed = JSON.parse(body) as {
      messages: Array<{ role: string; content?: string }>;
    };
    const hasToolResult = parsed.messages.some((m) => m.role === 'tool');
    const lastToolResult = parsed.messages
      .filter((m) => m.role === 'tool')
      .map((m) => m.content ?? '')
      .pop();

    const choice =
      !hasToolResult && nextScriptedToolCall
        ? {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_scripted_1',
                  type: 'function',
                  function: {
                    name: nextScriptedToolCall.toolName,
                    arguments: JSON.stringify(nextScriptedToolCall.args),
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          }
        : {
            index: 0,
            message: {
              role: 'assistant',
              content: hasToolResult
                ? `TOOL_RESULT:${lastToolResult ?? ''}`
                : 'Hello from assistant',
            },
            finish_reason: 'stop',
          };

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'gpt-test',
        choices: [choice],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    );
  });
});

let userACookie = '';
let userBCookie = '';
let tenantCAdminCookie = '';
let userAId = '';
let dataReadKey = '';
let researchRunOnlyKey = '';

async function createSessionCookie(
  username: string,
  role: 'admin' | 'user',
  tenantId: string,
): Promise<{ userId: string; cookie: string }> {
  const store = await getLocalUserStore();
  assert.ok(store);
  const user = await store.createUser({
    username,
    passwordHash: 'unused-hash',
    role,
    tenantId,
  });
  const { token } = await getSessionManager(process.env, 3600).create({
    sub: user.id,
    role,
    roles: [role],
    tenantId,
    authMethod: 'local',
  });
  return {
    userId: user.id,
    cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
  };
}

function sessionReq(
  url: string,
  cookie: string,
  body?: unknown,
  method = 'POST',
): NextRequest {
  return new NextRequest(`${BASE}${url}`, {
    method,
    headers: {
      'content-type': 'application/json',
      cookie,
      origin: BASE,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function bearerReq(
  url: string,
  token: string,
  body?: unknown,
  method = 'GET',
): NextRequest {
  return new NextRequest(`${BASE}${url}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeAll(async () => {
  await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  const { port } = modelServer.address() as AddressInfo;

  await runMigrations();
  await configManager.hydrateFromDatabase(true);

  const admin = await createSessionCookie('sa-admin', 'admin', 'default');
  const userA = await createSessionCookie('sa-user-a', 'user', 'default');
  const userB = await createSessionCookie('sa-user-b', 'user', 'default');
  const tenantCAdmin = await createSessionCookie('sa-tenant-c-admin', 'admin', 'other-tenant');
  userAId = userA.userId;
  userACookie = userA.cookie;
  userBCookie = userB.cookie;
  tenantCAdminCookie = tenantCAdmin.cookie;

  const { POST: createProvider } = await import('../src/app/api/providers/route');
  const { PUT: putRoles } = await import('../src/app/api/model-roles/route');
  const provRes = await createProvider(
    sessionReq(
      '/api/providers',
      admin.cookie,
      {
        type: 'openai',
        name: 'Test OpenAI',
        config: { apiKey: 'sk-test', baseURL: `http://127.0.0.1:${port}/v1` },
      },
      'POST',
    ),
  );
  assert.equal(provRes.status, 201);
  const provBody = (await provRes.json()) as { id?: string; provider?: { id: string } };
  const providerId = provBody.provider?.id ?? provBody.id;
  assert.ok(providerId);

  const roleRes = await putRoles(
    sessionReq(
      '/api/model-roles',
      admin.cookie,
      {
        roles: {
          agent: {
            enabled: true,
            failOpen: true,
            targets: [{ providerId, modelKey: 'gpt-test' }],
          },
        },
      },
      'PUT',
    ),
  );
  assert.equal(roleRes.status, 200);

  dataReadKey = (
    await createApiKey(
      { name: 'data-read', scopes: ['rsch:data:read' as never], rateLimitRpm: 1000 },
      SYSTEM_ADMIN_ACTOR,
    )
  ).token;

  researchRunOnlyKey = (
    await createApiKey(
      { name: 'research-run-only', scopes: ['rsch:research:run'], rateLimitRpm: 1000 },
      SYSTEM_ADMIN_ACTOR,
    )
  ).token;
});

afterAll(async () => {
  modelServer.close();
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('API_KEY_SCOPES and capabilities publish rsch:data:read, write, and delete', async () => {
  const { API_KEY_SCOPES } = await import('../src/lib/auth/apiKeys');
  const { buildRschCapabilities } = await import('../src/lib/capabilities');
  const scopes = [...API_KEY_SCOPES];
  assert.ok(scopes.includes('rsch:data:read' as never));
  assert.ok(scopes.includes('rsch:data:write' as never));
  assert.ok(scopes.includes('rsch:data:delete' as never));

  const caps = buildRschCapabilities();
  assert.ok(caps.scopes.includes('rsch:data:read'));
  assert.ok(caps.scopes.includes('rsch:data:write'));
  assert.ok(caps.scopes.includes('rsch:data:delete'));
});

test('a user cannot read or delete another user or tenant data through a data agent tool', async () => {
  const userAActor = {
    userId: userAId,
    subject: userAId,
    role: 'user' as const,
    tenantId: 'default',
    groups: [],
    oidcEnabled: false,
  };
  const col = await createCollection(
    { name: 'User A Private', slug: 'user-a-private', visibility: 'private' },
    userAActor,
  );
  const { document } = await upsertNote(
    {
      collectionId: col.id,
      title: 'Secret Note',
      markdown: 'Top secret content owned by User A',
    },
    userAActor,
  );

  const { POST: assistantChat } = await import('../src/app/api/assistant/chat/route');

  // 1. User A CAN read their own document through rsch_rag_get_document
  nextScriptedToolCall = {
    toolName: 'rsch_rag_get_document',
    args: { id: document.id },
  };
  const resA = await assistantChat(
    sessionReq('/api/assistant/chat', userACookie, { input: 'read my note' }),
  );
  assert.equal(resA.status, 200, await resA.clone().text());
  const streamA = await resA.text();
  assert.match(streamA, /Top secret content owned by User A/);

  // 2. User B (same tenant, different user) CANNOT read User A's private document
  nextScriptedToolCall = {
    toolName: 'rsch_rag_get_document',
    args: { id: document.id },
  };
  const resBRead = await assistantChat(
    sessionReq('/api/assistant/chat', userBCookie, { input: 'read that note' }),
  );
  assert.equal(resBRead.status, 200);
  const streamBRead = await resBRead.text();
  assert.doesNotMatch(streamBRead, /Top secret content owned by User A/);

  // 3. User B CANNOT delete User A's private document (even if confirmed)
  nextScriptedToolCall = {
    toolName: 'rsch_rag_delete_document',
    args: { id: document.id },
  };
  const resBDel = await assistantChat(
    sessionReq('/api/assistant/chat', userBCookie, { input: 'delete that note' }),
  );
  assert.equal(resBDel.status, 200);
  const streamBDel = await resBDel.text();
  const actionMatchB = /event: action_required\ndata: (.*)/.exec(streamBDel);
  if (actionMatchB) {
    const actionId = (JSON.parse(actionMatchB[1]) as { id: string }).id;
    const { POST: confirmAction } = await import(
      '../src/app/api/assistant/actions/[id]/confirm/route'
    );
    await confirmAction(
      sessionReq(`/api/assistant/actions/${actionId}/confirm`, userBCookie, {}),
    );
  }
  assert.ok(
    await getAccessibleDocument(document.id, userAActor),
    'User A document must still exist after User B delete attempt',
  );

  // 4. Tenant C admin (different tenant) CANNOT read or delete User A's document
  nextScriptedToolCall = {
    toolName: 'rsch_rag_get_document',
    args: { id: document.id },
  };
  const resCRead = await assistantChat(
    sessionReq('/api/assistant/chat', tenantCAdminCookie, { input: 'read note' }),
  );
  assert.equal(resCRead.status, 200);
  const streamCRead = await resCRead.text();
  assert.doesNotMatch(streamCRead, /Top secret content owned by User A/);

  nextScriptedToolCall = {
    toolName: 'rsch_rag_delete_document',
    args: { id: document.id },
  };
  const resCDel = await assistantChat(
    sessionReq('/api/assistant/chat', tenantCAdminCookie, { input: 'delete note' }),
  );
  assert.equal(resCDel.status, 200);
  const streamCDel = await resCDel.text();
  const actionMatchC = /event: action_required\ndata: (.*)/.exec(streamCDel);
  if (actionMatchC) {
    const actionId = (JSON.parse(actionMatchC[1]) as { id: string }).id;
    const { POST: confirmAction } = await import(
      '../src/app/api/assistant/actions/[id]/confirm/route'
    );
    await confirmAction(
      sessionReq(`/api/assistant/actions/${actionId}/confirm`, tenantCAdminCookie, {}),
    );
  }
  assert.ok(
    await getAccessibleDocument(document.id, userAActor),
    'User A document must still exist after cross-tenant admin delete attempt',
  );

  // 5. User A CAN delete their own document after confirming the pending action
  nextScriptedToolCall = {
    toolName: 'rsch_rag_delete_document',
    args: { id: document.id },
  };
  const resADel = await assistantChat(
    sessionReq('/api/assistant/chat', userACookie, { input: 'delete my note' }),
  );
  assert.equal(resADel.status, 200);
  const streamADel = await resADel.text();
  const actionMatchA = /event: action_required\ndata: (.*)/.exec(streamADel);
  assert.ok(actionMatchA, `expected action_required in stream: ${streamADel}`);
  // Still exists before confirm!
  assert.ok(await getAccessibleDocument(document.id, userAActor));
  const actionIdA = (JSON.parse(actionMatchA[1]) as { id: string }).id;
  const { POST: confirmAction } = await import(
    '../src/app/api/assistant/actions/[id]/confirm/route'
  );
  const confirmRes = await confirmAction(
    sessionReq(`/api/assistant/actions/${actionIdA}/confirm`, userACookie, {}),
  );
  assert.equal(confirmRes.status, 200, await confirmRes.clone().text());
  assert.equal(await getAccessibleDocument(document.id, userAActor), null);
});

test('protocol, A2A, and agent card routes are served by createServiceAgents with rsch:data:read and preserved A2A skills/methods', async () => {
  const { GET: getModels } = await import('../src/app/api/v1/models/route');
  const { POST: postCompletions } = await import('../src/app/api/v1/chat/completions/route');
  const { GET: getAgui, POST: postAgui } = await import('../src/app/api/ag-ui/route');
  const { GET: getCard } = await import('../src/app/.well-known/agent-card.json/route');
  const { POST: postA2a } = await import('../src/app/api/a2a/route');

  // rsch:data:read key can list rsch-assistant model
  const modelsOk = await getModels(bearerReq('/api/v1/models', dataReadKey));
  assert.equal(modelsOk.status, 200);
  const modelsBody = (await modelsOk.json()) as { data: Array<{ id: string }> };
  assert.ok(modelsBody.data.some((m) => m.id === 'rsch-assistant'));

  // rsch:research:run-only key loses access to protocol routes
  assert.equal((await getModels(bearerReq('/api/v1/models', researchRunOnlyKey))).status, 403);
  assert.equal(
    (
      await postCompletions(
        bearerReq(
          '/api/v1/chat/completions',
          researchRunOnlyKey,
          { model: 'rsch-assistant', messages: [{ role: 'user', content: 'hi' }] },
          'POST',
        ),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await postAgui(
        bearerReq(
          '/api/ag-ui',
          researchRunOnlyKey,
          { threadId: 't1', runId: 'r1', messages: [{ id: '1', role: 'user', content: 'hi' }] },
          'POST',
        ),
      )
    ).status,
    403,
  );

  // GET /api/ag-ui discovery is public
  assert.equal((await getAgui(new Request(`${BASE}/api/ag-ui`, { method: 'GET' }))).status, 200);

  // Agent card lists assistant and existing A2A skills
  const cardRes = await getCard(new Request(`${BASE}/.well-known/agent-card.json`));
  assert.equal(cardRes.status, 200);
  const card = (await cardRes.json()) as { skills?: Array<{ id: string }> };
  const skillIds = new Set((card.skills ?? []).map((s) => s.id));
  assert.ok(skillIds.has('assistant'));
  assert.ok(skillIds.has('web_research'));
  assert.ok(skillIds.has('deep_research'));
  assert.ok(skillIds.has('knowledge_synthesis'));
  assert.ok(skillIds.has('url_scrape'));

  // A2A GetTask still works with rsch:research:run
  const a2aRes = await postA2a(
    bearerReq(
      '/api/a2a',
      researchRunOnlyKey,
      { jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'nonexistent-job' } },
      'POST',
    ),
  );
  assert.equal(a2aRes.status, 200);
  const a2aBody = (await a2aRes.json()) as { error?: { code: number } };
  assert.ok(a2aBody.error, 'expected JSON-RPC task not found error');
});

test('OpenAPI documents data agent action routes and rsch:data:read on assistant chat', async () => {
  const { openapiDocument } = await import('../src/lib/openapi');
  const doc = openapiDocument();
  assert.ok(doc.paths['/api/assistant/actions/{id}/confirm']?.post);
  assert.ok(doc.paths['/api/assistant/actions/{id}/reject']?.post);
  assert.ok(doc.paths['/api/agents/{key}']?.get);
  assert.deepEqual(doc.paths['/api/assistant/chat']?.post?.security, [
    { bearerAuth: ['rsch:data:read'] },
    { cookieAuth: [] },
  ]);
});

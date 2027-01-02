import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, test, vi } from 'vitest';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-research-rights-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  delete process.env.DATABASE_URL;
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.AUTH_MODE = 'local';
  process.env.OIDC_ENABLED = 'false';
  process.env.HOSTNAME = '127.0.0.1';
  process.env.AUTH_SESSION_SECRET = 'test-session-secret-research-rights-0123456789';
  process.env.APP_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.PUBLIC_URL = 'http://localhost:3000';
  return { tmpDir };
});

const runs = vi.hoisted(() => ({ search: vi.fn(), start: vi.fn() }));

vi.mock('../src/lib/search/executeSearch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/search/executeSearch')>()),
  executeSearch: runs.search,
}));
vi.mock('../src/lib/agents/deep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/agents/deep')>()),
  startAsyncResearchJob: runs.start,
}));

import configManager from '../src/lib/config';
import { createApiKey, type ApiKeyScope } from '../src/lib/auth/apiKeys';
import { getLocalUserStore } from '../src/lib/auth/local';
import { getSessionManager, SESSION_COOKIE_NAME } from '../src/lib/auth/session';
import { closeDbConnections } from '../src/lib/db/client';
import { runMigrations } from '../src/lib/db/migrate';
import { SYSTEM_ADMIN_ACTOR } from '../src/lib/rag/service';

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

let userCookie = '';
let readKey = '';
let readRunKey = '';
let writeKey = '';
let writeRunKey = '';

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

  const admin = await createSessionCookie('rr-admin', 'admin', 'default');
  userCookie = (await createSessionCookie('rr-user', 'user', 'default')).cookie;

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

  const key = async (name: string, scopes: ApiKeyScope[]) =>
    (await createApiKey({ name, scopes, rateLimitRpm: 1000 }, SYSTEM_ADMIN_ACTOR)).token;
  readKey = await key('read', ['rsch:data:read']);
  readRunKey = await key('read-run', ['rsch:data:read', 'rsch:research:run']);
  writeKey = await key('write', ['rsch:data:read', 'rsch:data:write']);
  writeRunKey = await key('write-run', [
    'rsch:data:read',
    'rsch:data:write',
    'rsch:research:run',
  ]);
});

beforeEach(() => {
  runs.search.mockReset().mockResolvedValue({ answer: 'SEARCH_RAN' });
  runs.start.mockReset().mockResolvedValue({ jobId: 'job_test', status: 'queued' });
});

afterAll(async () => {
  modelServer.close();
  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

type Caller = { key: string } | { cookie: string };

function post(url: string, caller: Caller, body: unknown): NextRequest {
  return 'key' in caller
    ? bearerReq(url, caller.key, body, 'POST')
    : sessionReq(url, caller.cookie, body);
}

const ADDRESSES: Record<string, (caller: Caller) => Promise<Response>> = {
  assistant: async (caller) => {
    const { POST } = await import('../src/app/api/assistant/chat/route');
    return POST(post('/api/assistant/chat', caller, { input: 'research this' }));
  },
  'chat completions': async (caller) => {
    const { POST } = await import('../src/app/api/v1/chat/completions/route');
    return POST(
      post('/api/v1/chat/completions', caller, {
        model: 'rsch-assistant',
        messages: [{ role: 'user', content: 'research this' }],
      }),
    );
  },
  'AG-UI': async (caller) => {
    const { POST } = await import('../src/app/api/ag-ui/route');
    return POST(
      post('/api/ag-ui', caller, {
        threadId: 't1',
        runId: 'r1',
        messages: [{ id: '1', role: 'user', content: 'research this' }],
      }),
    );
  },
  A2A: async (caller) => {
    const { POST } = await import('../src/app/api/a2a/route');
    return POST(
      post('/api/a2a', caller, {
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: {
          message: {
            messageId: 'm1',
            role: 'ROLE_USER',
            parts: [{ text: 'research this' }],
          },
          metadata: { skillId: 'assistant' },
        },
      }),
    );
  },
};

for (const [address, send] of Object.entries(ADDRESSES)) {
  test(`${address}: rsch_research_search needs rsch:research:run from an API key`, async () => {
    nextScriptedToolCall = { toolName: 'rsch_research_search', args: { query: 'q' } };

    const refused = await send({ key: readKey });
    const refusedText = await refused.text();
    assert.equal(refused.status, 200, refusedText);
    assert.equal(runs.search.mock.calls.length, 0, 'data:read alone ran research');
    // AG-UI streams only the answer text, which here echoes the tool result.
    assert.match(refusedText, /rsch:research:run/);

    for (const caller of [{ key: readRunKey }, { cookie: userCookie }]) {
      runs.search.mockClear();
      const allowed = await send(caller);
      const allowedText = await allowed.text();
      assert.equal(allowed.status, 200, allowedText);
      assert.equal(runs.search.mock.calls.length, 1, allowedText);
    }
  });
}

for (const [address, send] of Object.entries(ADDRESSES)) {
  test(`${address}: rsch_research_start needs rsch:research:run from an API key`, async () => {
    nextScriptedToolCall = { toolName: 'rsch_research_start', args: { query: 'q' } };

    const refused = await send({ key: writeKey });
    const refusedText = await refused.text();
    assert.equal(refused.status, 200, refusedText);
    assert.equal(runs.start.mock.calls.length, 0, 'started without rsch:research:run');
    assert.match(refusedText, /rsch:research:run/);

    for (const caller of [{ key: writeRunKey }, { cookie: userCookie }]) {
      runs.start.mockClear();
      const allowed = await send(caller);
      const allowedText = await allowed.text();
      assert.equal(allowed.status, 200, allowedText);
      assert.equal(runs.start.mock.calls.length, 1, allowedText);
    }
  });
}

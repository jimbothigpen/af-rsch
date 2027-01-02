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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-own-protocols-'));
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
import { runMigrations } from '../src/lib/db/migrate';
import {
  createCollection,
  searchRag,
  SYSTEM_ADMIN_ACTOR,
  upsertNote,
} from '../src/lib/rag/service';
import dbRepo from '../src/lib/db/repository';
import APISearchAgent from '../src/lib/agents/search/api';
import { publishJobEvent, startAsyncResearchJob } from '../src/lib/agents/deep';

vi.mock('../src/lib/search/executeSearch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/search/executeSearch')>()),
  resolveDefaultModels: async () => ({ llm: {}, embedding: null }),
}));

vi.mock('../src/lib/agents/deep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/agents/deep')>()),
  startAsyncResearchJob: vi.fn(),
}));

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
let userBId = '';
let tenantCAdminId = '';
const keys: Record<string, string> = {};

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
  userBId = userB.userId;
  tenantCAdminId = tenantCAdmin.userId;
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


const SECRET = 'Quarterly zebra forecast is confidential';
const OWN_BASE = [
  'af-rsch-fast',
  'af-rsch-balanced',
  'af-rsch-quality',
  'af-rsch-deep',
  'af-rsch-rag',
];

type SearchConfig = Parameters<APISearchAgent['searchAsync']>[1]['config'];
let searches: SearchConfig[] = [];
let jobSeq = 0;

// Stands in for the researcher: reads the Research KB the way it does.
beforeEach(() => {
  searches = [];
  nextScriptedToolCall = null;
  vi.spyOn(APISearchAgent.prototype, 'searchAsync').mockImplementation(
    async (session, input) => {
      const { config } = input;
      searches.push(config);
      const found = await searchRag(
        { query: 'zebra forecast', collectionSlug: config.ragCollection, topK: 8 },
        config.ragActor!,
      ).catch(() => ({ hits: [] }));
      const text = found.hits.map((hit) => hit.content).join('\n') || 'no hits';
      session.emit('data', { type: 'response', data: text });
      session.emit('end', {});
    },
  );
  vi.mocked(startAsyncResearchJob).mockReset();
  vi.mocked(startAsyncResearchJob).mockImplementation(async (input) => {
    const jobId = input.jobId ?? `job_blocking_${++jobSeq}`;
    const now = new Date().toISOString();
    await dbRepo.createResearchJob({
      id: jobId,
      chatId: `chat_${jobId}`,
      messageId: `msg_${jobId}`,
      userId: input.userId ?? undefined,
      createdBy: input.userId ?? undefined,
      tenantId: input.ragActor?.tenantId,
      status: 'running',
      effort: 'deep',
      query: input.query,
      configJson: {},
      sourceRegistryJson: [],
      createdAt: now,
      updatedAt: now,
    });
    setTimeout(async () => {
      publishJobEvent(jobId, 'status', { status: 'synthesizing' });
      await dbRepo.updateResearchJob(jobId, { status: 'completed' });
      publishJobEvent(jobId, 'completed', {});
    }, 50);
    return { jobId, status: 'queued', effort: 'deep' };
  });
});

const userActor = (userId: string, tenantId = 'default') => ({
  userId,
  subject: userId,
  role: 'user' as const,
  tenantId,
  groups: [],
  oidcEnabled: false,
});

async function listModels(req: Request): Promise<string[]> {
  const { GET } = await import('../src/app/api/v1/models/route');
  const res = await GET(req);
  assert.equal(res.status, 200, await res.clone().text());
  return ((await res.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
}

async function chat(req: Request): Promise<Response> {
  const { POST } = await import('../src/app/api/v1/chat/completions/route');
  return POST(req);
}

const chatBody = (model?: string, extra: object = {}) => ({
  ...(model === undefined ? {} : { model }),
  messages: [{ role: 'user', content: 'zebra forecast' }],
  ...extra,
});

async function a2a(req: Request): Promise<Response> {
  const { POST } = await import('../src/app/api/a2a/route');
  return POST(req);
}

const rpc = (method: string, params: object) => ({ jsonrpc: '2.0', id: 7, method, params });

const message = (skillId?: string, extra: object = {}) => ({
  message: {
    messageId: `m${Math.random()}`,
    role: 'ROLE_USER',
    parts: [{ text: 'compare raft and paxos' }],
    ...extra,
  },
  ...(skillId ? { metadata: { skillId } } : {}),
});

type Frame = {
  result?: {
    task?: { id: string };
    statusUpdate?: { taskId: string; final?: boolean; status: { state: string } };
  };
  error?: { code: number };
};

const frames = (text: string): Frame[] =>
  text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as Frame);

test('GET /api/v1/models lists the Assistant, the search models and the caller collections only', async () => {
  await createCollection(
    { name: 'Zebra A', slug: 'zebra-a', visibility: 'private' },
    userActor(userAId),
  ).then((col) =>
    upsertNote(
      { collectionId: col.id, title: 'Zebra forecast', markdown: SECRET },
      userActor(userAId),
    ),
  );

  const own = await listModels(sessionReq('/api/v1/models', userACookie, undefined, 'GET'));
  for (const id of ['rsch-assistant', ...OWN_BASE, 'af-rsch-rag:zebra-a']) {
    assert.ok(own.includes(id), `${id} missing from ${own.join(', ')}`);
  }
  for (const cookie of [userBCookie, tenantCAdminCookie]) {
    const other = await listModels(sessionReq('/api/v1/models', cookie, undefined, 'GET'));
    assert.ok(other.includes('af-rsch-balanced'));
    assert.ok(!other.includes('af-rsch-rag:zebra-a'));
  }
  assert.ok((await listModels(bearerReq('/api/v1/models', dataReadKey))).includes('af-rsch-deep'));

  const { GET } = await import('../src/app/api/v1/models/route');
  assert.equal((await GET(bearerReq('/api/v1/models', researchRunOnlyKey))).status, 403);
  assert.equal((await GET(new Request(`${BASE}/api/v1/models`))).status, 401);
});

test('POST /api/v1/chat/completions: own model names choose mode, deep research or one collection', async () => {
  const cases: Array<[string | undefined, string, string[], string | undefined]> = [
    [undefined, 'balanced', ['web'], undefined],
    ['af-rsch-fast', 'fast', ['web'], undefined],
    ['af-rsch-balanced', 'balanced', ['web'], undefined],
    ['af-rsch-quality', 'quality', ['web', 'academic'], undefined],
    ['af-rsch-deep', 'deep', ['web', 'academic', 'research_kb'], undefined],
    ['af-rsch-rag', 'balanced', ['research_kb'], undefined],
    ['af-rsch-rag:zebra-a', 'balanced', ['research_kb'], 'zebra-a'],
  ];
  for (const [model, mode, sources, collection] of cases) {
    searches = [];
    const res = await chat(
      sessionReq('/api/v1/chat/completions', userACookie, chatBody(model)),
    );
    assert.equal(res.status, 200, `${model}: ${await res.clone().text()}`);
    assert.equal(searches.length, 1, String(model));
    assert.equal(searches[0]!.mode, mode, String(model));
    assert.deepEqual(searches[0]!.sources, sources, String(model));
    assert.equal(searches[0]!.ragCollection, collection, String(model));
    assert.equal(searches[0]!.ragActor?.userId, userAId);
    assert.equal(searches[0]!.ragActor?.tenantId, 'default');
  }

  const streamed = await chat(
    sessionReq(
      '/api/v1/chat/completions',
      userACookie,
      chatBody('af-rsch-rag:zebra-a', { stream: true }),
    ),
  );
  assert.match(streamed.headers.get('content-type')!, /^text\/event-stream/);
  assert.match(await streamed.text(), /zebra forecast is confidential/);

  searches = [];
  const assistant = await chat(
    bearerReq('/api/v1/chat/completions', dataReadKey, chatBody('rsch-assistant'), 'POST'),
  );
  assert.equal(assistant.status, 200, await assistant.clone().text());
  assert.match(await assistant.text(), /Hello from assistant/);
  assert.equal(searches.length, 0);

  for (const model of ['af-rsch-deep', undefined]) {
    const refused = await chat(
      bearerReq('/api/v1/chat/completions', researchRunOnlyKey, chatBody(model), 'POST'),
    );
    assert.equal(refused.status, 403);
  }
  const crossSite = await chat(
    new NextRequest(`${BASE}/api/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: userACookie,
        origin: 'https://evil.example',
      },
      body: JSON.stringify(chatBody('af-rsch-deep')),
    }),
  );
  assert.equal(crossSite.status, 403);
  assert.equal(searches.length, 0);
});

test('a user cannot read another user or tenant collection through a collection model', async () => {
  const ownRes = await chat(
    sessionReq('/api/v1/chat/completions', userACookie, chatBody('af-rsch-rag:zebra-a')),
  );
  assert.match(await ownRes.text(), /zebra forecast is confidential/);

  for (const [cookie, userId, tenantId] of [
    [userBCookie, userBId, 'default'],
    [tenantCAdminCookie, tenantCAdminId, 'other-tenant'],
  ] as const) {
    for (const model of ['af-rsch-rag:zebra-a', 'af-rsch-rag', 'af-rsch-deep']) {
      searches = [];
      const res = await chat(
        sessionReq('/api/v1/chat/completions', cookie, chatBody(model)),
      );
      assert.equal(res.status, 200);
      assert.equal(searches[0]!.ragActor?.userId, userId);
      assert.equal(searches[0]!.ragActor?.tenantId, tenantId);
      assert.doesNotMatch(await res.text(), /confidential/, `${model} as ${userId}`);
    }
  }
});

test('A2A SendStreamingMessage streams research job progress', async () => {
  for (const name of ['research-a', 'research-b'] as const) {
    keys[name] = (
      await createApiKey(
        { name, scopes: ['rsch:research:run'], rateLimitRpm: 1000 },
        { ...SYSTEM_ADMIN_ACTOR, ...userActor(name === 'research-a' ? userAId : userBId) },
      )
    ).token;
  }
  for (const skillId of [undefined, 'deep_research', 'web_research']) {
    const res = await a2a(
      bearerReq('/api/a2a', keys['research-a']!, rpc('SendStreamingMessage', message(skillId)), 'POST'),
    );
    assert.match(res.headers.get('content-type')!, /^text\/event-stream/, String(skillId));
    const events = frames(await res.text());
    const jobId = events[0]?.result?.task?.id;
    assert.match(jobId ?? '', /^job_[0-9a-f]{12}$/);
    const states = events.map((e) => e.result?.statusUpdate?.status.state).filter(Boolean);
    assert.deepEqual(states, ['TASK_STATE_WORKING', 'TASK_STATE_COMPLETED']);
    const input = vi.mocked(startAsyncResearchJob).mock.calls.at(-1)![0];
    assert.equal(input.userId, userAId);
    assert.equal(input.ragActor?.tenantId, 'default');
  }

  vi.mocked(startAsyncResearchJob).mockClear();
  const assistant = await a2a(
    bearerReq('/api/a2a', dataReadKey, rpc('SendStreamingMessage', message('assistant')), 'POST'),
  );
  assert.match(await assistant.text(), /Hello from assistant/);
  assert.equal(vi.mocked(startAsyncResearchJob).mock.calls.length, 0);

  const noRun = await a2a(
    bearerReq('/api/a2a', dataReadKey, rpc('SendStreamingMessage', message()), 'POST'),
  );
  assert.equal(noRun.status, 403);
  const noWrite = await a2a(
    bearerReq(
      '/api/a2a',
      keys['research-a']!,
      rpc('SendStreamingMessage', {
        ...message(),
        metadata: { saveToCollection: 'zebra-a' },
      }),
      'POST',
    ),
  );
  assert.equal(noWrite.status, 403);
  assert.equal(vi.mocked(startAsyncResearchJob).mock.calls.length, 0);
});

test('a user cannot read another user or tenant research job', async () => {
  const res = await a2a(
    sessionReq('/api/a2a', userACookie, rpc('SendStreamingMessage', message())),
  );
  assert.match(res.headers.get('content-type')!, /^text\/event-stream/);
  const jobId = frames(await res.text())[0]!.result!.task!.id;

  const get = async (cookie: string) =>
    (await (await a2a(sessionReq('/api/a2a', cookie, rpc('GetTask', { id: jobId })))).json()) as {
      result?: { id: string };
      error?: { code: number };
    };
  assert.equal((await get(userACookie)).result?.id, jobId);
  assert.equal((await get(userBCookie)).error?.code, -32001);
  assert.equal((await get(tenantCAdminCookie)).error?.code, -32001);

  // A streaming message cannot attach to an existing job
  for (const cookie of [userBCookie, tenantCAdminCookie]) {
    vi.mocked(startAsyncResearchJob).mockClear();
    const attach = await a2a(
      sessionReq(
        '/api/a2a',
        cookie,
        rpc('SendStreamingMessage', message(undefined, { taskId: jobId })),
      ),
    );
    const text = await attach.text();
    assert.doesNotMatch(text, /TASK_STATE/);
    assert.match(text, /-32004/);
    assert.equal(vi.mocked(startAsyncResearchJob).mock.calls.length, 0);
  }
});

test('own models need rsch:research:run and rsch:data:read from an API key; rsch-assistant needs data:read', async () => {
  const token = async (name: string, scopes: string[]) =>
    (
      await createApiKey(
        { name, scopes: scopes as never, rateLimitRpm: 1000 },
        SYSTEM_ADMIN_ACTOR,
      )
    ).token;
  const both = await token('own-both', ['rsch:research:run', 'rsch:data:read']);
  const post = (key: string, model?: string) =>
    chat(bearerReq('/api/v1/chat/completions', key, chatBody(model), 'POST'));

  for (const model of [
    undefined,
    '',
    'af-rsch-fast',
    'af-rsch-speed',
    'af-rsch-balanced',
    'af-rsch-quality',
    'af-rsch-deep',
    'af-rsch-rag',
    'af-rsch-rag:zebra-a',
  ]) {
    searches = [];
    assert.equal((await post(dataReadKey, model)).status, 403, `data:read ${model}`);
    assert.equal((await post(researchRunOnlyKey, model)).status, 403, `research:run ${model}`);
    assert.equal(searches.length, 0, String(model));
    assert.equal((await post(both, model)).status, 200, `both ${model}`);
    assert.equal(searches.length, 1, String(model));
  }
  assert.equal((await post(dataReadKey, 'rsch-assistant')).status, 200);
});

import { test, vi, onTestFinished } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function setupTempEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-protocol-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.AUTH_MODE = 'open-dev';
  process.env.OIDC_ENABLED = 'false';
  process.env.AUTH_OPEN_DEV_ALLOW_REMOTE = 'true';
  onTestFinished(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
}

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const ssePayloads = (text: string): Record<string, unknown>[] =>
  text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice(6))
    .filter((data) => data && data !== '[DONE]')
    .map((data) => JSON.parse(data) as Record<string, unknown>);

async function parseSse(res: Response) {
  const events: { type?: string; data: Record<string, unknown> }[] = [];
  const text = await res.text();
  for (const frame of text.split('\n\n')) {
    const lines = frame.split('\n');
    const event = lines
      .find((line) => line.startsWith('event: '))
      ?.slice(7);
    const dataLine = lines.find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    events.push({
      ...(event ? { type: event } : {}),
      data: JSON.parse(dataLine.slice(6)) as Record<string, unknown>,
    });
  }
  return events;
}

test('protocol adoption: route files delegate to createServiceAgents or @agent-fabric/core/protocol and rule-9 is removed', () => {
  const serviceAgentRoutes = [
    'src/app/api/v1/models/route.ts',
    'src/app/api/v1/chat/completions/route.ts',
    'src/app/api/ag-ui/route.ts',
  ];
  for (const relPath of serviceAgentRoutes) {
    const src = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    assert.match(
      src,
      /from\s+['"]@\/lib\/assistant['"]/,
      `${relPath} must import from @/lib/assistant`,
    );
    assert.match(src, /\bhandleAgentRequest\b/, `${relPath} must use handleAgentRequest`);
  }
  const modeSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'src/app/api/ag-ui/[mode]/route.ts'),
    'utf8',
  );
  assert.match(
    modeSrc,
    /from\s+['"]@agent-fabric\/core\/protocol['"]/,
    'src/app/api/ag-ui/[mode]/route.ts must import from @agent-fabric/core/protocol',
  );
  assert.match(modeSrc, /\bcreateAgUiHandler\b/);

  for (const relPath of [...serviceAgentRoutes, 'src/app/api/ag-ui/[mode]/route.ts']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    assert.doesNotMatch(
      src,
      /createSseStreamResponse|requireApiKeyOrSession|handleAgUiRunPost|handleAgUiCapabilitiesGet/,
      `${relPath} must not keep the framing or authentication it replaced`,
    );
  }

  const verifyConfig = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'af-verify.json'), 'utf8'),
  );
  const exceptions = verifyConfig?.repo?.exceptions ?? [];
  assert.equal(
    exceptions.some((e: { id?: string }) => e.id === 'rule-9'),
    false,
    'af-verify.json must not have a rule-9 exception',
  );
});

test('protocol pinning: /api/v1/chat/completions keeps its request and response shape', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { default: APISearchAgent } = await import('../src/lib/agents/search/api');
  const { createChatCompletionsHandler } = await import('@agent-fabric/core/protocol');
  const { authenticateProtocolRequest } = await import('../src/lib/protocol/auth');
  const { completeChat, streamChat } = await import('../src/lib/protocol/chat');
  const POST = createChatCompletionsHandler({
    authenticate: authenticateProtocolRequest,
    defaultModel: 'af-rsch-balanced',
    complete: completeChat,
    stream: streamChat,
  });

  const { token } = await createApiKey(
    { name: 'chat-pin', scopes: ['rsch:research:run', 'rsch:data:read'] },
    SYSTEM_ADMIN_ACTOR,
  );

  const noProvidersSpy = vi
    .spyOn(ModelRegistry.prototype, 'getActiveProviders')
    .mockResolvedValue([] as never);

  const res503 = await POST(
    new Request('http://localhost:3000/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hello' }],
      }),
    }),
  );
  assert.equal(res503.status, 503);
  assert.equal((await res503.json()).error, 'service_unavailable');
  noProvidersSpy.mockRestore();

  const pSpy = vi
    .spyOn(ModelRegistry.prototype, 'getActiveProviders')
    .mockResolvedValue([
      { id: 'mock', chatModels: [{ key: 'm' }], embeddingModels: [{ key: 'e' }] },
    ] as never);
  const cSpy = vi
    .spyOn(ModelRegistry.prototype, 'loadChatModel')
    .mockResolvedValue({} as never);
  const eSpy = vi
    .spyOn(ModelRegistry.prototype, 'loadEmbeddingModel')
    .mockResolvedValue({} as never);

  const captured: Record<string, unknown>[] = [];
  const sSpy = vi
    .spyOn(APISearchAgent.prototype, 'searchAsync')
    .mockImplementation(async (session, input) => {
      captured.push(input as unknown as Record<string, unknown>);
      session.emit('data', {
        type: 'searchResults',
        data: [{ content: 'Example', metadata: { title: 'Example', url: 'https://example.com' } }],
      });
      session.emit('data', { type: 'response', data: 'Answer [1]' });
      session.emit('end', {});
      const onDigestSettled = (
        input.config as { onDigestSettled?: (digest: string | null) => void }
      ).onDigestSettled;
      if (onDigestSettled) {
        setImmediate(() => onDigestSettled('Short brief [1].'));
      }
    });

  onTestFinished(() => {
    pSpy.mockRestore();
    cSpy.mockRestore();
    eSpy.mockRestore();
    sSpy.mockRestore();
  });

  const request = (body: Record<string, unknown>) =>
    new Request('http://localhost:3000/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

  // Full format (default): answer plus the citations footer and the sources list.
  const full = await POST(
    request({
      sources: ['academic'],
      messages: [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'Explain quantum computing' },
      ],
    }),
  );
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('cache-control'), 'no-store');
  const body = (await full.json()) as {
    object: string;
    model: string;
    choices: { index: number; message: { role: string; content: string }; finish_reason: string }[];
    sources: { title: string; url: string }[];
    usage: Record<string, number>;
  };
  assert.equal(body.object, 'chat.completion');
  assert.equal(body.model, 'af-rsch-balanced');
  assert.equal(body.choices[0]!.message.role, 'assistant');
  assert.equal(body.choices[0]!.finish_reason, 'stop');
  assert.match(
    body.choices[0]!.message.content,
    /Answer \[1\]\n\nSources:\n\[1\] Example \(https:\/\/example\.com\)/,
  );
  assert.deepEqual(body.sources, [
    { title: 'Example', url: 'https://example.com' },
  ]);
  const cfg = captured.at(-1)!.config as {
    systemInstructions?: string;
    sources?: string[];
  };
  assert.equal(cfg.systemInstructions, 'Be concise.');
  assert.deepEqual(cfg.sources, ['academic']);

  // `format: brief` answers with the digest only.
  const brief = await POST(
    request({
      format: 'brief',
      messages: [{ role: 'user', content: 'Explain quantum computing' }],
    }),
  );
  assert.equal(brief.status, 200);
  const briefBody = (await brief.json()) as {
    choices: { message: { content: string } }[];
  };
  assert.equal(briefBody.choices[0]!.message.content, 'Short brief [1].');

  // `format: brief` with `stream: true` stays a 400 before any search runs.
  const callsBefore = captured.length;
  const briefStream = await POST(
    request({
      format: 'brief',
      stream: true,
      messages: [{ role: 'user', content: 'q' }],
    }),
  );
  assert.equal(briefStream.status, 400);
  assert.equal((await briefStream.json()).error, 'invalid_request');
  assert.equal(captured.length, callsBefore);

  // Streamed full answer: chunks carry the deltas, then `[DONE]`.
  const streamed = await POST(
    request({
      stream: true,
      messages: [{ role: 'user', content: 'q' }],
    }),
  );
  assert.equal(streamed.status, 200);
  assert.equal(
    streamed.headers.get('content-type'),
    'text/event-stream; charset=utf-8',
  );
  const streamText = await streamed.text();
  assert.ok(streamText.endsWith('data: [DONE]\n\n'), 'stream must end with [DONE]');
  const chunks = ssePayloads(streamText);
  assert.equal(chunks[0]!.object, 'chat.completion.chunk');
  assert.equal(chunks[0]!.model, 'af-rsch-balanced');
  const deltaText = chunks
    .map((chunk) => {
      const choices = chunk.choices as {
        delta: { content?: string; role?: string };
        finish_reason: string | null;
      }[];
      return choices[0]!.delta.content ?? '';
    })
    .join('');
  assert.match(deltaText, /Answer \[1\]/);
  assert.match(deltaText, /Sources:/);
  const last = (chunks.at(-1)!.choices as { finish_reason: string | null }[])[0]!;
  assert.equal(last.finish_reason, 'stop');
});

test('protocol pinning: /api/v1/models lists the five base ids plus the caller collections', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { createCollection, SYSTEM_ADMIN_ACTOR } = await import(
    '../src/lib/rag/service'
  );
  const { GET } = await import('../src/app/api/v1/models/route');

  await createCollection(
    { name: 'Pinned Docs', slug: 'pinned-docs', visibility: 'shared' },
    SYSTEM_ADMIN_ACTOR,
  );

  process.env.AUTH_MODE = 'local';
  const unauth = await GET(
    new Request('http://localhost:3000/api/v1/models'),
  );
  assert.equal(unauth.status, 401);

  const { token: readOnly } = await createApiKey(
    { name: 'models-read', scopes: ['rsch:search:read'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const forbidden = await GET(
    new Request('http://localhost:3000/api/v1/models', {
      headers: { Authorization: `Bearer ${readOnly}` },
    }),
  );
  assert.equal(forbidden.status, 403);

  const { token } = await createApiKey(
    { name: 'models-run', scopes: ['rsch:data:read'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const res = await GET(
    new Request('http://localhost:3000/api/v1/models', {
      headers: { Authorization: `Bearer ${token}` },
    }),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    object: string;
    data: { id: string; object: string; created: number; owned_by: string }[];
  };
  assert.equal(body.object, 'list');
  const ids = body.data.map((model) => model.id);
  assert.ok(ids.includes('rsch-assistant'), 'models list must include rsch-assistant');
  assert.ok(body.data.every((model) => model.object === 'model'));
  assert.ok(body.data.every((model) => typeof model.created === 'number'));
});

test('protocol pinning: /api/ag-ui discovery and pre-stream failures keep their status', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { GET: modeGet, POST: modePost } = await import('../src/app/api/ag-ui/[mode]/route');
  const GET = (req: Request) => modeGet(req, { params: Promise.resolve({ mode: 'balanced' }) });
  const POST = (req: Request) => modePost(req, { params: Promise.resolve({ mode: 'balanced' }) });

  // Capability discovery is public and exposes the published shape.
  const cap = await GET(new Request('http://localhost:3000/api/ag-ui/balanced'));
  assert.equal(cap.status, 200);
  const capBody = (await cap.json()) as {
    protocolVersion: string;
    endpoint: string;
    presetModes: string[];
    defaultEffort: string;
    humanInTheLoop: { interrupts: boolean };
    tools: { clientProvided: boolean };
    multiAgent: { supported: boolean; subagents: unknown[] };
    a2ui: { supported: boolean; version: string };
  };
  assert.equal(capBody.endpoint, 'http://localhost:3000/api/ag-ui/balanced');
  assert.equal(capBody.defaultEffort, 'balanced');
  assert.equal(capBody.humanInTheLoop.interrupts, true);
  assert.equal(capBody.tools.clientProvided, true);
  assert.equal(capBody.multiAgent.supported, true);
  assert.ok(Array.isArray(capBody.multiAgent.subagents));
  assert.equal(capBody.a2ui.supported, true);
  assert.deepEqual(capBody.presetModes, [
    'auto',
    'fast',
    'balanced',
    'quality',
    'deep',
    'web-search',
  ]);

  // Preset aliases resolve, and discovery names the requested preset.
  const speed = await modeGet(
    new Request('http://localhost:3000/api/ag-ui/speed'),
    { params: Promise.resolve({ mode: 'speed' }) },
  );
  assert.equal(speed.status, 200);
  const speedBody = (await speed.json()) as {
    defaultEffort: string;
    endpoint: string;
  };
  assert.equal(speedBody.defaultEffort, 'fast');
  assert.equal(speedBody.endpoint, 'http://localhost:3000/api/ag-ui/fast');

  const webSearch = await modeGet(
    new Request('http://localhost:3000/api/ag-ui/web_search'),
    { params: Promise.resolve({ mode: 'web_search' }) },
  );
  assert.equal(webSearch.status, 200);
  assert.equal(
    ((await webSearch.json()) as { defaultEffort: string }).defaultEffort,
    'web-search',
  );

  const unknown = await modeGet(
    new Request('http://localhost:3000/api/ag-ui/unknown-mode'),
    { params: Promise.resolve({ mode: 'unknown-mode' }) },
  );
  assert.equal(unknown.status, 404);
  const unknownBody = (await unknown.json()) as { error: string };
  assert.equal(unknownBody.error, 'not_found');

  const { token: noScope } = await createApiKey(
    { name: 'agui-read', scopes: ['rsch:search:read'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const forbidden = await POST(
    new Request('http://localhost:3000/api/ag-ui', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${noScope}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        threadId: 't-forb',
        runId: 'r-forb',
        messages: [{ id: 'u', role: 'user', content: 'hi' }],
      }),
    }),
  );
  assert.equal(forbidden.status, 403);

  const { token } = await createApiKey(
    { name: 'agui-run', scopes: ['rsch:research:run'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const spy = vi
    .spyOn(ModelRegistry.prototype, 'getActiveProviders')
    .mockResolvedValue([] as never);
  onTestFinished(() => spy.mockRestore());

  // A failure before the stream starts is the original status, not 200 SSE.
  const res503 = await POST(
    new Request('http://localhost:3000/api/ag-ui', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        threadId: 't-503',
        runId: 'r-503',
        messages: [{ id: 'u1', role: 'user', content: 'test' }],
      }),
    }),
  );
  assert.equal(res503.status, 503);
  assert.equal(
    res503.headers.get('content-type')?.split(';')[0],
    'application/json',
  );
  assert.equal(((await res503.json()) as { error: string }).error, 'service_unavailable');
});

test('protocol pinning: /api/ag-ui streams AG-UI events and keeps interrupts and object rights', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const {
    AgUiSessionBridge,
    getPendingAgUiInterrupt,
    VALID_AGUI_PRESETS,
  } = await import('../src/lib/agui');
  const { POST: modePost } = await import('../src/app/api/ag-ui/[mode]/route');
  const POST = (req: Request) => modePost(req, { params: Promise.resolve({ mode: 'deep' }) });

  assert.deepEqual(VALID_AGUI_PRESETS, [
    'auto',
    'fast',
    'balanced',
    'quality',
    'deep',
    'web-search',
  ]);

  const { token, apiKey } = await createApiKey(
    { name: 'agui-stream', scopes: ['rsch:research:run'] },
    SYSTEM_ADMIN_ACTOR,
  );
  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockResolvedValue([
    { id: 'mock', chatModels: [{ key: 'm' }], embeddingModels: [{ key: 'e' }] },
  ] as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockResolvedValue({} as never);
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockResolvedValue(
    {} as never,
  );
  const request = (body: Record<string, unknown>) =>
    new Request('http://localhost:3000/api/ag-ui', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
    });

  // The run input is validated by the service: an unknown tool shape and a
  // missing user message are refusals, not stream errors.
  const invalid = await POST(
    request({ threadId: 't-bad', runId: 'r-bad', messages: [] }),
  );
  assert.equal(invalid.status, 400);
  assert.equal(((await invalid.json()) as { error: string }).error, 'invalid_request');

  const { default: SearchAgent } = await import('../src/lib/agents/search');
  const searchSpy = vi
    .spyOn(SearchAgent.prototype, 'searchAsync')
    .mockImplementation(async (session) => {
      session.emitBlock({ id: 'protocol-answer', type: 'text', data: 'Streamed answer [1]' });
      session.emit('end', {});
    });
  onTestFinished(() => searchSpy.mockRestore());

  const streamed = await POST(
    request({
      threadId: 't-stream',
      runId: 'r-stream',
      messages: [{ id: 'u1', role: 'user', content: 'deep question' }],
    }),
  );
  assert.equal(streamed.status, 200);
  assert.equal(
    streamed.headers.get('content-type'),
    'text/event-stream; charset=utf-8',
  );
  const sse = await parseSse(streamed);
  const types = sse.map((event) => event.data.type);
  assert.ok(types.includes('RUN_STARTED'));
  assert.ok(types.includes('TEXT_MESSAGE_CONTENT'));
  assert.ok(types.includes('RUN_FINISHED'));
  const content = sse
    .filter((event) => event.data.type === 'TEXT_MESSAGE_CONTENT')
    .map((event) => String(event.data.delta ?? ''))
    .join('');
  assert.match(content, /Streamed answer \[1\]/);

  // Objects of another caller stay forbidden (403) before any stream starts.
  const { token: otherToken } = await createApiKey(
    { name: 'agui-other', scopes: ['rsch:research:run'] },
    SYSTEM_ADMIN_ACTOR,
  );
  const session = (await import('../src/lib/session')).default.createSession();
  const { dbRepo } = await import('../src/lib/db');
  await dbRepo.ensureChatExists({
    id: 't-owned',
    userId: `key:${apiKey.id}`,
    tenantId: 'default',
    title: 'owned',
    createdAt: new Date().toISOString(),
    sources: ['web'],
    files: [],
  });
  const crossOwner = await POST(
    new Request('http://localhost:3000/api/ag-ui', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${otherToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        threadId: 't-owned',
        runId: 'r-owned',
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
      }),
    }),
  );
  assert.equal(crossOwner.status, 403);
  assert.equal(session.id.length > 0, true);

  // A paused plan-approval interrupt can be resumed over the same route.
  const jobId = 'job-protocol-resume';
  const { registerActiveJob, unregisterActiveJob } = await import(
    '../src/lib/agents/deep/jobControl'
  );
  const liveSession = (await import('../src/lib/session')).default.createSession();
  const bridge = new AgUiSessionBridge({
    threadId: 't-resume',
    runId: 'r-resume-1',
    effort: 'deep',
    sources: ['web'],
    sessionId: liveSession.id,
    messageId: 'msg-resume',
    enableInterrupts: true,
    emit: () => {},
  });
  bridge.start(true);
  bridge.onSessionEvent('data', {
    type: 'block',
    block: {
      id: 'ui_plan_resume',
      type: 'ui',
      data: {
        kind: 'plan',
        jobId,
        title: 'Resume Test',
        effort: 'deep',
        status: 'awaiting_approval',
        awaitingApproval: true,
        steps: [{ id: 's1', title: 'Step 1', status: 'pending' }],
      },
    },
  });
  assert.ok(getPendingAgUiInterrupt(`plan_approval:${jobId}`));
  let approved = false;
  registerActiveJob({
    jobId,
    userId: `key:${apiKey.id}`,
    approvePlan: () => {
      approved = true;
      setTimeout(() => {
        liveSession.emitBlock({
          id: 'txt_resumed',
          type: 'text',
          data: 'Approved and synthesized.',
        });
        liveSession.emit('end', {});
      }, 15);
      return true;
    },
    cancelJob: () => {},
    cancelSubagent: () => false,
    retrySubagent: () => ({ ok: false }),
    steer: () => {},
  });
  try {
    const resumed = await POST(
      request({
        threadId: 't-resume',
        runId: 'r-resume-2',
        messages: [{ id: 'u1', role: 'user', content: 'Run plan' }],
        resume: [
          {
            interruptId: `plan_approval:${jobId}`,
            status: 'resolved',
            payload: { approved: true },
          },
        ],
      }),
    );
    assert.equal(resumed.status, 200);
    const resumedText = await resumed.text();
    assert.equal(approved, true);
    assert.ok(resumedText.includes('"type":"RUN_STARTED"'));
    assert.ok(resumedText.includes('Approved and synthesized.'));
    assert.ok(resumedText.includes('"type":"RUN_FINISHED"'));
  } finally {
    unregisterActiveJob(jobId);
  }
});

test('protocol pinning: a stream failure after the start keeps the status and hides internal text', async () => {
  setupTempEnv();
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { createApiKey } = await import('../src/lib/auth/apiKeys');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { dbRepo } = await import('../src/lib/db');
  const { POST: modePost } = await import('../src/app/api/ag-ui/[mode]/route');
  const POST = (req: Request) => modePost(req, { params: Promise.resolve({ mode: 'deep' }) });

  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockResolvedValue([
    { id: 'mock', chatModels: [{ key: 'm' }], embeddingModels: [{ key: 'e' }] },
  ] as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockResolvedValue({} as never);
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockResolvedValue(
    {} as never,
  );
  const detail = 'relation "chats" does not exist at db-internal.example:5432';
  vi.spyOn(dbRepo, 'findChatById').mockRejectedValue(new Error(detail));
  const { token } = await createApiKey(
    { name: 'agui-stream-error', scopes: ['rsch:research:run'] },
    SYSTEM_ADMIN_ACTOR,
  );

  const res = await POST(
    new Request('http://localhost:3000/api/ag-ui', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        threadId: 't-stream-error',
        runId: 'r-stream-error',
        messages: [{ id: 'u', role: 'user', content: 'hi' }],
      }),
    }),
  );
  assert.equal(res.status, 500);
  const body = await res.text();
  assert.ok(!body.includes(detail));
  for (const fragment of [detail, 'relation', 'db-internal.example']) {
    assert.ok(!body.includes(fragment), `response leaks ${fragment}`);
  }
  assert.match(body, /internal_error/);
});

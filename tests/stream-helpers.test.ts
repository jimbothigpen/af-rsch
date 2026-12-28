import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import SessionManager from '../src/lib/session';

const ROUTE_FILES = [
  'src/app/api/chat/route.ts',
  'src/app/api/a2a/route.ts',
  'src/app/api/search/route.ts',
  'src/app/api/reconnect/[id]/route.ts',
];

function setupTempEnv(): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-stream-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_PATH = path.join(tmpDir, 'db.sqlite');
  process.env.APP_ENCRYPTION_KEY = 'a'.repeat(64);
  process.env.AUTH_SESSION_SECRET = 'b'.repeat(64);
  process.env.REDIS_BACKEND = 'memory';
}

test('stream helpers: route files use shared core/app stream helpers instead of custom stream writers', () => {
  for (const rel of ROUTE_FILES) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    assert.equal(
      /new\s+ReadableStream|new\s+TransformStream|new\s+TextEncoder/.test(src),
      false,
      `${rel} should not construct custom ReadableStream/TransformStream/TextEncoder`,
    );
  }
});

test('createNdjsonResponse & createSseStreamResponse: emit frames, keepalive, error, and clean up on abort/cancel', async (t) => {
  const { createNdjsonResponse, createSseStreamResponse } = await import(
    '../src/lib/utils/stream'
  );
  const decoder = new TextDecoder();

  await t.test('createNdjsonResponse emits keepalive, payloads, and cleans up on abort', async (st) => {
    const ticks: (() => void)[] = [];
    const origSetInterval = globalThis.setInterval;
    st.mock.method(globalThis, 'setInterval', (cb: () => void, ms: number) => {
      assert.equal(ms, 15_000);
      ticks.push(cb);
      return origSetInterval(cb, ms);
    });

    const abort = new AbortController();
    let cleaned = 0;
    const res = createNdjsonResponse(
      (stream) => {
        stream.send({ type: 'init', data: 'ok' });
        return () => {
          cleaned += 1;
        };
      },
      { signal: abort.signal, keepaliveMs: 15_000 },
    );

    assert.equal(res.headers.get('content-type'), 'application/x-ndjson');
    assert.equal(res.headers.get('cache-control'), 'no-cache, no-transform');
    const reader = res.body!.getReader();
    assert.equal(
      decoder.decode((await reader.read()).value),
      '{"type":"init","data":"ok"}\n',
    );
    assert.equal(ticks.length, 1);
    const keepaliveRead = reader.read();
    assert.ok(ticks[0]);
    ticks[0]();
    const keepaliveChunk = JSON.parse(
      decoder.decode((await keepaliveRead).value),
    );
    assert.equal(keepaliveChunk.type, 'keepalive');
    assert.equal(typeof keepaliveChunk.ts, 'number');

    abort.abort();
    assert.equal((await reader.read()).done, true);
    assert.equal(cleaned, 1);
  });

  await t.test('createNdjsonResponse pre-abort skips setup', async () => {
    const abort = new AbortController();
    abort.abort();
    let setupCalled = false;
    const res = createNdjsonResponse(
      () => {
        setupCalled = true;
      },
      { signal: abort.signal, keepaliveMs: 15_000 },
    );
    assert.equal(setupCalled, false);
    assert.equal(await res.text(), '');
  });

  await t.test('createNdjsonResponse send() does not throw after controller close and runs cleanup', async (st) => {
    let cleaned = 0;
    let sendFn!: (payload: Record<string, unknown>) => void;
    let closedGetter!: () => boolean;
    const res = createNdjsonResponse((stream) => {
      sendFn = stream.send;
      closedGetter = () => stream.closed;
      return () => {
        cleaned += 1;
      };
    });

    st.mock.method(
      ReadableStreamDefaultController.prototype,
      'enqueue',
      () => {
        throw new TypeError('Invalid state: Controller is already closed');
      },
    );

    assert.doesNotThrow(() => {
      sendFn({ type: 'late' });
    });
    assert.equal(closedGetter(), true);
    assert.equal(cleaned, 1);
    await res.body!.cancel();
  });

  await t.test('createSseStreamResponse streams events and cleans up on cancel', async () => {
    let cleaned = 0;
    let pushFn: ((ev: { event?: string; data: string }) => void) | undefined;
    const res = createSseStreamResponse(
      (stream) => {
        pushFn = stream.send;
        stream.send({ event: 'start', data: '{"ok":true}' });
        return () => {
          cleaned += 1;
        };
      },
      { headers: { 'Content-Type': 'text/event-stream' } },
    );

    assert.match(res.headers.get('content-type') || '', /^text\/event-stream/);
    const reader = res.body!.getReader();
    assert.equal(
      decoder.decode((await reader.read()).value),
      'event: start\ndata: {"ok":true}\n\n',
    );
    pushFn!({ data: '{"step":1}' });
    assert.equal(
      decoder.decode((await reader.read()).value),
      'data: {"step":1}\n\n',
    );
    await reader.cancel();
    assert.equal(cleaned, 1);
  });
});

test('POST /api/chat: keepalive and error-handling parity with shared NDJSON helper', async (t) => {
  setupTempEnv();
  const authMode = process.env.AUTH_MODE;
  const hostname = process.env.HOSTNAME;
  process.env.HOSTNAME = '127.0.0.1';
  process.env.AUTH_MODE = 'open-dev';
  t.after(() => {
    if (hostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = hostname;
    if (authMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = authMode;
  });

  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { default: SearchAgent } = await import('../src/lib/agents/search');
  const { POST } = await import('../src/app/api/chat/route');

  t.mock.method(ModelRegistry.prototype, 'loadChatModel', async () => ({}));
  t.mock.method(ModelRegistry.prototype, 'loadEmbeddingModel', async () => ({}));

  let capturedSession: SessionManager | undefined;
  t.mock.method(
    SearchAgent.prototype,
    'searchAsync',
    async (session: SessionManager) => {
      capturedSession = session;
    },
  );

  const ticks: (() => void)[] = [];
  const origSetInterval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (cb: () => void, ms: number) => {
    assert.equal(ms, 15_000);
    ticks.push(cb);
    return origSetInterval(cb, ms);
  });

  const abort = new AbortController();
  const res = await POST(
    new Request('http://localhost/api/chat', {
      method: 'POST',
      signal: abort.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          messageId: 'chat-parity-1',
          chatId: 'chat-parity-1',
          content: 'hello',
        },
        optimizationMode: 'balanced',
        chatModel: { providerId: 'mock', key: 'm' },
        embeddingModel: { providerId: 'mock', key: 'e' },
      }),
    }),
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/x-ndjson');
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();

  try {
    assert.equal(ticks.length, 1);
    const keepaliveRead = reader.read();
    assert.ok(ticks[0]);
    ticks[0]();
    const keepalive = JSON.parse(decoder.decode((await keepaliveRead).value));
    assert.equal(keepalive.type, 'keepalive');

    capturedSession!.emit('error', { data: 'search failed' });
    const errPayload = JSON.parse(decoder.decode((await reader.read()).value));
    assert.deepEqual(errPayload, { type: 'error', data: 'search failed' });
    assert.equal((await reader.read()).done, true);
    for (const ev of ['data', 'end', 'error']) {
      assert.equal((capturedSession as any).emitter.listenerCount(ev), 0);
    }
  } finally {
    abort.abort();
    await reader.cancel();
  }
});

test('POST /api/search & POST /api/reconnect/[id]: clean up session listeners on abort and error', async (t) => {
  setupTempEnv();
  const authMode = process.env.AUTH_MODE;
  const hostname = process.env.HOSTNAME;
  process.env.HOSTNAME = '127.0.0.1';
  process.env.AUTH_MODE = 'open-dev';
  t.after(() => {
    if (hostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = hostname;
    if (authMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = authMode;
  });

  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { default: APISearchAgent } = await import(
    '../src/lib/agents/search/api'
  );
  const { POST: searchPost } = await import('../src/app/api/search/route');
  const { POST: reconnectPost } = await import(
    '../src/app/api/reconnect/[id]/route'
  );

  t.mock.method(ModelRegistry.prototype, 'getActiveProviders', async () => [
    {
      id: 'mock',
      name: 'mock',
      chatModels: [{ key: 'm' }],
      embeddingModels: [{ key: 'e' }],
    },
  ]);
  t.mock.method(ModelRegistry.prototype, 'loadChatModel', async () => ({}));
  t.mock.method(ModelRegistry.prototype, 'loadEmbeddingModel', async () => ({}));

  let searchSession: SessionManager | undefined;
  t.mock.method(
    APISearchAgent.prototype,
    'searchAsync',
    async (session: SessionManager) => {
      searchSession = session;
    },
  );

  const searchAbort = new AbortController();
  const searchRes = await searchPost(
    new Request('http://localhost:3000/api/search', {
      method: 'POST',
      signal: searchAbort.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'stream abort test',
        stream: true,
        chatModel: { providerId: 'mock', key: 'm' },
        embeddingModel: { providerId: 'mock', key: 'e' },
      }),
    }),
  );
  assert.equal(searchRes.status, 200);
  const searchReader = searchRes.body!.getReader();
  const decoder = new TextDecoder();
  assert.deepEqual(
    JSON.parse(decoder.decode((await searchReader.read()).value)),
    { type: 'init', data: 'Stream connected' },
  );
  assert.equal((searchSession as any).emitter.listenerCount('data'), 1);
  searchAbort.abort();
  const bounded = async <T>(p: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('stream did not close on abort')), 500);
        }),
      ]);
    } finally {
      clearTimeout(timer!);
    }
  };
  assert.equal((await bounded(searchReader.read())).done, true);
  for (const ev of ['data', 'end', 'error']) {
    assert.equal((searchSession as any).emitter.listenerCount(ev), 0);
  }

  // Reconnect route: emits blocks and detaches on abort without throwing
  const reconnectSession = SessionManager.createSession({
    userId: null,
    tenantId: 'default',
  });
  const reconnectAbort = new AbortController();
  const reconnectRes = await reconnectPost(
    new Request(`http://localhost:3000/api/reconnect/${reconnectSession.id}`, {
      method: 'POST',
      signal: reconnectAbort.signal,
    }),
    { params: Promise.resolve({ id: reconnectSession.id }) },
  );
  assert.equal(reconnectRes.status, 200);
  const reconnectReader = reconnectRes.body!.getReader();
  reconnectSession.emit('data', { type: 'researchComplete' });
  assert.deepEqual(
    JSON.parse(decoder.decode((await reconnectReader.read()).value)),
    { type: 'researchComplete' },
  );
  assert.equal((reconnectSession as any).emitter.listenerCount('data'), 1);
  reconnectAbort.abort();
  assert.equal((await bounded(reconnectReader.read())).done, true);
  for (const ev of ['data', 'end', 'error']) {
    assert.equal((reconnectSession as any).emitter.listenerCount(ev), 0);
  }
});

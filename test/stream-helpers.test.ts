import { afterEach, beforeAll, describe, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import SessionManager from '../src/lib/session';

afterEach(() => {
  vi.restoreAllMocks();
});

const ROUTE_FILES = [
  'src/app/api/chat-messages/route.ts',
  'src/app/api/a2a/route.ts',
  'src/app/api/searches/route.ts',
  'src/app/api/streams/[id]/connections/route.ts',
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

describe('createNdjsonResponse & createSseStreamResponse: emit frames, keepalive, error, and clean up on abort/cancel', () => {
  let createNdjsonResponse: typeof import('../src/lib/utils/stream').createNdjsonResponse;
  let createSseStreamResponse: typeof import('../src/lib/utils/stream').createSseStreamResponse;
  const decoder = new TextDecoder();

  beforeAll(async () => {
    ({ createNdjsonResponse, createSseStreamResponse } = await import('../src/lib/utils/stream'));
  });

  test('createNdjsonResponse emits keepalive, payloads, and cleans up on abort', async () => {
    const ticks: (() => void)[] = [];
    const origSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((cb: () => void, ms: number) => {
      assert.equal(ms, 15_000);
      ticks.push(cb);
      return origSetInterval(cb, ms);
    }) as never);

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

  test('createNdjsonResponse pre-abort skips setup', async () => {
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

  test('createNdjsonResponse send() does not throw after controller close and runs cleanup', async () => {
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

    vi.spyOn(ReadableStreamDefaultController.prototype, 'enqueue').mockImplementation(() => {
        throw new TypeError('Invalid state: Controller is already closed');
      });

    assert.doesNotThrow(() => {
      sendFn({ type: 'late' });
    });
    assert.equal(closedGetter(), true);
    assert.equal(cleaned, 1);
    await res.body!.cancel();
  });

  test('createSseStreamResponse streams events and cleans up on cancel', async () => {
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

test('POST /api/chat-messages: keepalive and error-handling parity with shared NDJSON helper', async () => {
  setupTempEnv();
  const authMode = process.env.AUTH_MODE;
  const hostname = process.env.HOSTNAME;
  process.env.HOSTNAME = '127.0.0.1';
  process.env.AUTH_MODE = 'open-dev';
  onTestFinished(() => {
    if (hostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = hostname;
    if (authMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = authMode;
  });

  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { default: SearchAgent } = await import('../src/lib/agents/search');
  const { POST } = await import('../src/app/api/chat-messages/route');

  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation((async () => ({})) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation((async () => ({})) as never);

  let capturedSession: SessionManager | undefined;
  vi.spyOn(SearchAgent.prototype, 'searchAsync').mockImplementation(async (session: SessionManager) => {
      capturedSession = session;
    });

  const ticks: (() => void)[] = [];
  const origSetInterval = globalThis.setInterval;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((cb: () => void, ms: number) => {
    assert.equal(ms, 15_000);
    ticks.push(cb);
    return origSetInterval(cb, ms);
  }) as never);

  const abort = new AbortController();
  const res = await POST(
    new Request('http://localhost/api/chat-messages', {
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
      assert.equal((capturedSession as unknown as { emitter: import("node:events").EventEmitter }).emitter.listenerCount(ev), 0);
    }
  } finally {
    abort.abort();
    await reader.cancel();
  }
});

test('POST /api/searches & POST /api/streams/[id]/connections: clean up session listeners on abort and error', async () => {
  setupTempEnv();
  const authMode = process.env.AUTH_MODE;
  const hostname = process.env.HOSTNAME;
  process.env.HOSTNAME = '127.0.0.1';
  process.env.AUTH_MODE = 'open-dev';
  onTestFinished(() => {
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
  const { POST: searchPost } = await import('../src/app/api/searches/route');
  const { POST: reconnectPost } = await import(
    '../src/app/api/streams/[id]/connections/route'
  );

  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation((async () => [
    {
      id: 'mock',
      name: 'mock',
      chatModels: [{ key: 'm' }],
      embeddingModels: [{ key: 'e' }],
    },
  ]) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation((async () => ({})) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation((async () => ({})) as never);

  let searchSession: SessionManager | undefined;
  vi.spyOn(APISearchAgent.prototype, 'searchAsync').mockImplementation(async (session: SessionManager) => {
      searchSession = session;
    });

  const searchAbort = new AbortController();
  const searchRes = await searchPost(
    new Request('http://localhost:3000/api/searches', {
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
  assert.equal((searchSession as unknown as { emitter: import("node:events").EventEmitter }).emitter.listenerCount('data'), 1);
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
    assert.equal((searchSession as unknown as { emitter: import("node:events").EventEmitter }).emitter.listenerCount(ev), 0);
  }

  // Reconnect route: emits blocks and detaches on abort without throwing
  const reconnectSession = SessionManager.createSession({
    userId: null,
    tenantId: 'default',
  });
  const reconnectAbort = new AbortController();
  const reconnectRes = await reconnectPost(
    new Request(`http://localhost:3000/api/streams/${reconnectSession.id}/connections`, {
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
  assert.equal((reconnectSession as unknown as { emitter: import("node:events").EventEmitter }).emitter.listenerCount('data'), 1);
  reconnectAbort.abort();
  assert.equal((await bounded(reconnectReader.read())).done, true);
  for (const ev of ['data', 'end', 'error']) {
    assert.equal((reconnectSession as unknown as { emitter: import("node:events").EventEmitter }).emitter.listenerCount(ev), 0);
  }
});

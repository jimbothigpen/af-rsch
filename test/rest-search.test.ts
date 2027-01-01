import type { StreamTextOutput } from '../src/lib/models/types';
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { tmpDir } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-rest-search-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  process.env.REDIS_ENABLED = 'false';
  process.env.S3_ENABLED = 'false';
  process.env.AUTH_MODE = 'open-dev';
  process.env.HOSTNAME = '127.0.0.1';
  return { tmpDir };
});

import BaseLLM from '../src/lib/models/base/llm';
import BaseEmbedding from '../src/lib/models/base/embedding';
import ModelRegistry from '../src/lib/models/registry';
import { closeDbConnections } from '../src/lib/db/client';
import { runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';
import { fallbackAgenticDigest } from '../src/lib/agents/search/digest';

afterEach(() => {
  vi.restoreAllMocks();
});

const HUMAN_ANSWER = 'Human answer [1]';
const RAW_SOURCES = [
  {
    content: 'Evidence body',
    metadata: { title: 'Doc', url: 'https://example.com/a' },
  },
];

class RestMockLLM extends BaseLLM<Record<string, unknown>> {
  constructor() {
    super({});
  }
  async generateObject<T>(): Promise<T> {
    throw new Error('not used');
  }
  async *streamText(): AsyncGenerator<StreamTextOutput> {
    throw new Error('not used');
  }
  async generateText(): Promise<never> {
    throw new Error('not used');
  }
  async *streamObject<T>(): AsyncGenerator<Partial<T>> {
    throw new Error('not used');
  }
}

class MockEmbedding extends BaseEmbedding<Record<string, unknown>> {
  async embedText(): Promise<number[][]> {
    return [[0.1]];
  }
  async embedChunks(): Promise<number[][]> {
    return [[0.1]];
  }
}

function searchRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost:3000/api/searches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function deferredSearch(
  session: import('../src/lib/session').default,
  input: import('../src/lib/agents/search/types').SearchAgentInput,
  digest: string | null,
) {
  return (async () => {
    await new Promise((resolve) => setImmediate(resolve));
    session.emit('data', { type: 'response', data: HUMAN_ANSWER });
    session.emit('data', { type: 'searchResults', data: RAW_SOURCES });
    session.emit('end', {});
    if (input.config.onDigestSettled) {
      setImmediate(() => input.config.onDigestSettled?.(digest));
    }
  })();
}

test('POST /api/searches preserves default full, honors brief success/failure, and rejects brief streaming', async () => {
  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation((async () => [
    {
      id: 'mock',
      name: 'mock',
      chatModels: [{ key: 'm' }],
      embeddingModels: [{ key: 'e' }],
    },
  ]) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation(async () => new RestMockLLM());
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation(async () => new MockEmbedding({}));

  const { default: APISearchAgent } =
    await import('../src/lib/agents/search/api');
  const { POST } = await import('../src/app/api/searches/route');

  await runMigrations();

  let nextDigest: string | null = 'Terse digest [1]';
  let lastConfig = {} as import('../src/lib/agents/search/types').SearchAgentConfig;
  const searchSpy = vi.spyOn(APISearchAgent.prototype, 'searchAsync').mockImplementation(async (
      session: import('../src/lib/session').default,
      input: import('../src/lib/agents/search/types').SearchAgentInput,
    ) => {
      lastConfig = input.config;
      return deferredSearch(session, input, nextDigest);
    });

  const defaultFull = await POST(
    searchRequest({
      query: 'q',
      chatModel: { providerId: 'mock', key: 'm' },
      embeddingModel: { providerId: 'mock', key: 'e' },
    }),
  );
  assert.equal(defaultFull.status, 200);
  const defaultBody = await defaultFull.json();
  assert.equal(defaultBody.message, HUMAN_ANSWER);
  assert.deepEqual(defaultBody.sources, RAW_SOURCES);
  assert.equal(defaultBody.citations, undefined);
  assert.equal(lastConfig?.onDigestSettled, undefined);

  const briefOk = await POST(
    searchRequest({
      query: 'q',
      format: 'brief',
      chatModel: { providerId: 'mock', key: 'm' },
      embeddingModel: { providerId: 'mock', key: 'e' },
    }),
  );
  assert.equal(briefOk.status, 200);
  const briefOkBody = await briefOk.json();
  assert.equal(briefOkBody.message, 'Terse digest [1]');
  assert.deepEqual(briefOkBody.citations, [
    { title: 'Doc', url: 'https://example.com/a' },
  ]);
  assert.equal(briefOkBody.digestFallback, undefined);
  assert.equal(briefOkBody.sources, undefined);
  assert.equal(typeof lastConfig?.onDigestSettled, 'function');

  nextDigest = null;
  const briefFail = await POST(
    searchRequest({
      query: 'q',
      format: 'brief',
      chatModel: { providerId: 'mock', key: 'm' },
      embeddingModel: { providerId: 'mock', key: 'e' },
    }),
  );
  assert.equal(briefFail.status, 200);
  const briefFailBody = await briefFail.json();
  assert.equal(briefFailBody.message, fallbackAgenticDigest(HUMAN_ANSWER));
  assert.equal(briefFailBody.digestFallback, true);
  assert.deepEqual(briefFailBody.citations, [
    { title: 'Doc', url: 'https://example.com/a' },
  ]);

  const callsBeforeInvalid = searchSpy.mock.calls.length;
  const invalidFormat = await POST(
    searchRequest({ query: 'q', format: 'terse' }),
  );
  assert.equal(invalidFormat.status, 400);
  assert.equal(searchSpy.mock.calls.length, callsBeforeInvalid);

  const briefStream = await POST(
    searchRequest({
      query: 'q',
      format: 'brief',
      stream: true,
      chatModel: { providerId: 'mock', key: 'm' },
      embeddingModel: { providerId: 'mock', key: 'e' },
    }),
  );
  assert.equal(briefStream.status, 400);
  const briefStreamBody = await briefStream.json();
  assert.equal(briefStreamBody.error, 'invalid_request');
  assert.match(briefStreamBody.message, /not supported with stream/);
  assert.equal(searchSpy.mock.calls.length, callsBeforeInvalid);

  const fullStream = await POST(
    searchRequest({
      query: 'q',
      format: 'full',
      stream: true,
      chatModel: { providerId: 'mock', key: 'm' },
      embeddingModel: { providerId: 'mock', key: 'e' },
    }),
  );
  assert.equal(fullStream.status, 200);
  assert.match(
    fullStream.headers.get('content-type') || '',
    /text\/event-stream/,
  );
  const streamText = await fullStream.text();
  assert.match(streamText, /"type":"response"/);
  assert.match(streamText, /Human answer/);
  assert.match(streamText, /"type":"done"/);
  assert.equal(lastConfig?.onDigestSettled, undefined);
});

test('POST /api/v1/chat/completions supports brief and rejects brief streaming', async () => {
  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation((async () => [
    {
      id: 'mock',
      name: 'mock',
      chatModels: [{ key: 'm' }],
      embeddingModels: [{ key: 'e' }],
    },
  ]) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation(async () => new RestMockLLM());
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation(async () => new MockEmbedding({}));

  const { default: APISearchAgent } =
    await import('../src/lib/agents/search/api');
  const { POST } = await import('../src/app/api/v1/chat/completions/route');

  let nextDigest: string | null = 'Terse digest [1]';
  vi.spyOn(APISearchAgent.prototype, 'searchAsync').mockImplementation(async (
      session: import('../src/lib/session').default,
      input: import('../src/lib/agents/search/types').SearchAgentInput,
    ) => deferredSearch(session, input, nextDigest));

  const v1Request = (body: Record<string, unknown>) =>
    new Request('http://localhost:3000/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'af-rsch-balanced',
        messages: [{ role: 'user', content: 'q' }],
        ...body,
      }),
    });

  const full = await POST(v1Request({}));
  assert.equal(full.status, 200);
  const fullBody = await full.json();
  assert.match(fullBody.choices[0].message.content, /Human answer \[1\]/);
  assert.match(fullBody.choices[0].message.content, /Sources:/);

  const briefOk = await POST(v1Request({ format: 'brief' }));
  assert.equal(briefOk.status, 200);
  const briefOkBody = await briefOk.json();
  assert.equal(briefOkBody.choices[0].message.content, 'Terse digest [1]');

  nextDigest = null;
  const briefFail = await POST(v1Request({ format: 'brief' }));
  assert.equal(briefFail.status, 200);
  const briefFailBody = await briefFail.json();
  assert.equal(
    briefFailBody.choices[0].message.content,
    fallbackAgenticDigest(HUMAN_ANSWER),
  );

  const briefStream = await POST(v1Request({ format: 'brief', stream: true }));
  assert.equal(briefStream.status, 400);
  const briefStreamBody = await briefStream.json();
  assert.equal(briefStreamBody.error, 'invalid_request');
  assert.match(briefStreamBody.message, /not supported with stream/);

  const invalid = await POST(v1Request({ format: 'terse' }));
  assert.equal(invalid.status, 400);
});

test('GET /api/chats/[id] exposes nullable agenticDigest on messages', async () => {
  const { GET } = await import('../src/app/api/chats/[id]/route');
  const { getSqliteDb } = await import('../src/lib/db/client');
  const { users } = await import('../src/lib/db/schema.sqlite');
  await getSqliteDb()
    .insert(users)
    .values({
      id: 'rest-user',
      username: 'rest-user',
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .onConflictDoNothing();

  await dbRepo.ensureChatExists({
    id: 'chat-rest',
    userId: 'rest-user',
    title: 'rest',
    createdAt: new Date().toISOString(),
    sources: ['web'],
    files: [],
  });
  await dbRepo.upsertMessageAnswering({
    chatId: 'chat-rest',
    messageId: 'msg-with',
    backendId: 'b1',
    query: 'q1',
  });
  await dbRepo.updateMessageResult({
    chatId: 'chat-rest',
    messageId: 'msg-with',
    status: 'completed',
    responseBlocks: [{ id: 't1', type: 'text', data: HUMAN_ANSWER }],
  });
  await dbRepo.updateMessageAgenticDigest(
    'chat-rest',
    'msg-with',
    'Stored digest [1]',
  );
  await dbRepo.upsertMessageAnswering({
    chatId: 'chat-rest',
    messageId: 'msg-without',
    backendId: 'b2',
    query: 'q2',
  });
  await dbRepo.updateMessageResult({
    chatId: 'chat-rest',
    messageId: 'msg-without',
    status: 'completed',
    responseBlocks: [{ id: 't2', type: 'text', data: 'Other answer' }],
  });

  const req = new Request('http://localhost:3000/api/chats/chat-rest');
  const res = await GET(req, { params: Promise.resolve({ id: 'chat-rest' }) });
  assert.equal(res.status, 200);
  const body: { chat: { id: string }; messages: { messageId: string; agenticDigest: string | null }[] } = await res.json();
  assert.equal(body.chat.id, 'chat-rest');
  const byId = new Map(body.messages.map((m) => [m.messageId, m]));
  assert.equal(
    byId.get('msg-with')!.agenticDigest,
    'Stored digest [1]',
  );
  assert.equal(byId.get('msg-without')!.agenticDigest, null);

  await closeDbConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

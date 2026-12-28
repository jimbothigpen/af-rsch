import test from 'node:test';
import assert from 'node:assert/strict';

process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

import BaseLLM from '../src/lib/models/base/llm';
import BaseEmbedding from '../src/lib/models/base/embedding';
import SessionManager from '../src/lib/session';
import { dbRepo } from '../src/lib/db/repository';

class DummyLLM extends BaseLLM<any> {
  constructor() {
    super({});
  }
  async generateObject(): Promise<any> {
    throw new Error('not expected');
  }
  async *streamObject(): AsyncGenerator<any> {
    yield {};
  }
  async *streamText(): AsyncGenerator<any> {
    yield { contentChunk: '', done: true };
  }
  async generateText(): Promise<any> {
    return { text: '' };
  }
}

class DummyEmbedding extends BaseEmbedding<any> {
  constructor() {
    super({});
  }
  async embedText(): Promise<number[][]> {
    return [[0]];
  }
  async embedChunks(): Promise<number[][]> {
    return [[0]];
  }
}

test('SearchAgent.searchAsync emits safe generic error + code and logs full Error details', async (t) => {
  const { default: SearchAgent } = await import('../src/lib/agents/search');
  const secretMessage = 'db-secret-connection-string: ECONNREFUSED 203.0.113.42:5432';
  const thrownError = new Error(secretMessage);

  t.mock.method(dbRepo, 'upsertMessageAnswering', async () => {
    throw thrownError;
  });
  t.mock.method(dbRepo, 'updateMessageResult', async () => undefined);

  const loggedCalls: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    loggedCalls.push(args);
  });

  const session = SessionManager.createSession();
  const emitted: Array<{ event: string; data: any }> = [];
  session.subscribe((event, data) => {
    emitted.push({ event, data });
  });

  const agent = new SearchAgent();
  await agent.searchAsync(session, {
    chatHistory: [],
    followUp: 'test query',
    chatId: 'chat-err-1',
    messageId: 'msg-err-1',
    config: {
      llm: new DummyLLM(),
      embedding: new DummyEmbedding(),
      sources: ['web'],
      mode: 'speed',
      fileIds: [],
      systemInstructions: '',
    },
  });

  const errorEvents = emitted.filter((e) => e.event === 'error');
  assert.equal(errorEvents.length, 1);
  const payload = errorEvents[0].data;
  assert.equal(typeof payload.data, 'string');
  assert.ok(payload.data.length > 0);
  assert.ok(!payload.data.includes(secretMessage));
  assert.ok(!payload.data.includes('203.0.113.42'));
  assert.equal(payload.code, 'internal_error');

  const endEvents = emitted.filter((e) => e.event === 'end');
  assert.equal(endEvents.length, 1);

  assert.ok(
    loggedCalls.some(
      (args) =>
        args.includes(thrownError) ||
        args.some((a) => String(a).includes(secretMessage)),
    ),
    'expected full error details to be preserved in server logs',
  );
});

test('SearchAgent.searchAsync emits safe generic error + code for non-Error throws', async (t) => {
  const { default: SearchAgent } = await import('../src/lib/agents/search');
  const secretString = 'raw-secret-string-token-leak';

  t.mock.method(dbRepo, 'upsertMessageAnswering', async () => {
    throw secretString;
  });
  t.mock.method(dbRepo, 'updateMessageResult', async () => undefined);

  const loggedCalls: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    loggedCalls.push(args);
  });

  const session = SessionManager.createSession();
  const emitted: Array<{ event: string; data: any }> = [];
  session.subscribe((event, data) => {
    emitted.push({ event, data });
  });

  const agent = new SearchAgent();
  await agent.searchAsync(session, {
    chatHistory: [],
    followUp: 'test query',
    chatId: 'chat-err-2',
    messageId: 'msg-err-2',
    config: {
      llm: new DummyLLM(),
      embedding: new DummyEmbedding(),
      sources: ['web'],
      mode: 'speed',
      fileIds: [],
      systemInstructions: '',
    },
  });

  const errorEvents = emitted.filter((e) => e.event === 'error');
  assert.equal(errorEvents.length, 1);
  const payload = errorEvents[0].data;
  assert.equal(typeof payload.data, 'string');
  assert.ok(!payload.data.includes(secretString));
  assert.equal(payload.code, 'internal_error');

  assert.ok(
    loggedCalls.some((args) => args.includes(secretString)),
    'expected full thrown value to be preserved in server logs',
  );
});

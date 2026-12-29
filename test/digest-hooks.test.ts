import type { GenerateTextInput } from '../src/lib/models/types';
import type { ClassifierOutput } from '../src/lib/agents/search/types';
import type { StreamTextOutput } from '../src/lib/models/types';
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

import BaseLLM from '../src/lib/models/base/llm';
import BaseEmbedding from '../src/lib/models/base/embedding';
import ModelRegistry from '../src/lib/models/registry';
import SessionManager from '../src/lib/session';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';

afterEach(() => {
  vi.restoreAllMocks();
});

class PipelineMockLLM extends BaseLLM<Record<string, unknown>> {
  calls = { object: 0, stream: 0, text: 0 };
  lastDigestInput = '';
  constructor(
    private readonly opts: {
      classification?: ClassifierOutput;
      answer?: string;
      digest?: string;
      failDigest?: boolean;
    } = {},
  ) {
    super({});
  }
  async generateObject<T>(): Promise<T> {
    this.calls.object += 1;
    return (
      this.opts.classification ?? {
        classification: {
          skipSearch: true,
          personalSearch: false,
          academicSearch: false,
          discussionSearch: false,
          showCalculationWidget: false,
        },
        standaloneFollowUp: 'q',
      }
    ) as T;
  }
  async *streamText(): AsyncGenerator<StreamTextOutput> {
    this.calls.stream += 1;
    const answer = this.opts.answer ?? 'Answer [1]';
    for (const chunk of answer.split(' ')) {
      yield { contentChunk: `${chunk} `, toolCallChunk: [], done: false };
    }
    yield { contentChunk: '', toolCallChunk: [], done: true };
  }
  async generateText(input: GenerateTextInput) {
    this.calls.text += 1;
    this.lastDigestInput = (input.messages?.[1]?.content as string) ?? '';
    if (this.opts.failDigest) throw new Error('digest llm down');
    return { content: this.opts.digest ?? 'Summary [1]', toolCalls: [], additionalInfo: {} };
  }
  async *streamObject<T>(): AsyncGenerator<Partial<T>> {
    throw new Error('not used');
  }
}

class MockEmbedding extends BaseEmbedding<Record<string, unknown>> {
  async embedText(): Promise<number[][]> {
    return [[0.1, 0.2, 0.3]];
  }
  async embedChunks(): Promise<number[][]> {
    return [[0.1, 0.2, 0.3]];
  }
}

function baseConfig(llm: BaseLLM<Record<string, unknown>>) {
  return {
    sources: ['web' as const],
    fileIds: [] as string[],
    llm,
    embedding: {} as BaseEmbedding<Record<string, unknown>>,
    mode: 'fast' as const,
    systemInstructions: '',
  };
}

test('APISearchAgent ephemeral digest is non-blocking and fail-open without DB persistence', async () => {
  const { default: APISearchAgent } = await import(
    '../src/lib/agents/search/api'
  );
  const updateSpy = vi.spyOn(dbRepo, 'updateMessageAgenticDigest');
  const session = SessionManager.createSession();
  const llm = new PipelineMockLLM({ digest: 'Ephemeral digest [1]' });
  const delivered: string[] = [];
  const settled: (string | null)[] = [];
  const agent = new APISearchAgent();
  const sessionText: string[] = [];
  session.subscribe((event, data) => {
    if (event === 'data' && data.type === 'response') sessionText.push(data.data);
  });

  await agent.searchAsync(session, {
    chatHistory: [],
    followUp: 'q',
    config: {
      ...baseConfig(llm),
      onDigest: (digest) => {
        delivered.push(digest);
      },
      onDigestSettled: (digest) => {
        settled.push(digest);
      },
    },
    chatId: 'chat-x',
    messageId: 'msg-x',
  });

  assert.equal(delivered.length, 0);
  assert.deepEqual(settled, []);
  assert.equal(updateSpy.mock.calls.length, 0);
  assert.equal(sessionText.join('').trim(), 'Answer [1]');
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(delivered, ['Ephemeral digest [1]']);
  assert.deepEqual(settled, ['Ephemeral digest [1]']);
  assert.equal(llm.calls.text, 1);
  assert.match(llm.lastDigestInput, /Answer \[1\]/);
  assert.equal(updateSpy.mock.calls.length, 0);
  updateSpy.mockRestore();
});

test('APISearchAgent digest failure never rejects or blocks the human turn', async () => {
  const { default: APISearchAgent } = await import(
    '../src/lib/agents/search/api'
  );
  const session = SessionManager.createSession();
  const llm = new PipelineMockLLM({ failDigest: true });
  const delivered: string[] = [];
  const settled: (string | null)[] = [];
  const agent = new APISearchAgent();

  await agent.searchAsync(session, {
    chatHistory: [],
    followUp: 'q',
    config: {
      ...baseConfig(llm),
      onDigest: (digest) => {
        delivered.push(digest);
      },
      onDigestSettled: (digest) => {
        settled.push(digest);
      },
    },
    chatId: 'chat-y',
    messageId: 'msg-y',
  });

  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(delivered, []);
  assert.deepEqual(settled, [null]);
  assert.equal(llm.calls.text, 1);
});

test('APISearchAgent generates no digest when no ephemeral consumer is attached', async () => {
  const { default: APISearchAgent } = await import(
    '../src/lib/agents/search/api'
  );
  const session = SessionManager.createSession();
  const llm = new PipelineMockLLM();
  const agent = new APISearchAgent();

  await agent.searchAsync(session, {
    chatHistory: [],
    followUp: 'q',
    config: baseConfig(llm),
    chatId: 'chat-z',
    messageId: 'msg-z',
  });

  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(llm.calls.text, 0);
});

test('SearchAgent persists the digest from the exact saved text and session backend id, fail-open', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-digest-hook-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await runMigrations();

  try {
  const { default: SearchAgent } = await import('../src/lib/agents/search');
  await dbRepo.ensureChatExists({
    id: 'chat-hook',
    title: 'c',
    createdAt: new Date().toISOString(),
    sources: ['web'],
    files: [],
  });

  const llm = new PipelineMockLLM({
    answer: 'Persisted answer [1]',
    digest: 'Persisted digest [1]',
  });
  const session = SessionManager.createSession();
  const agent = new SearchAgent();

  await agent.searchAsync(session, {
    chatHistory: [],
    followUp: 'q',
    config: baseConfig(llm),
    chatId: 'chat-hook',
    messageId: 'msg-hook',
  });

  let record = await dbRepo.findMessageById('chat-hook', 'msg-hook');
  assert.equal(record?.status, 'completed');
  assert.equal(record?.agenticDigest, null);

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !record?.agenticDigest) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    record = await dbRepo.findMessageById('chat-hook', 'msg-hook');
  }
  assert.equal(record?.agenticDigest, 'Persisted digest [1]');
  assert.equal(record?.backendId, session.id);

  const failing = new PipelineMockLLM({
    answer: 'Second answer [1]',
    failDigest: true,
  });
  await agent.searchAsync(SessionManager.createSession(), {
    chatHistory: [],
    followUp: 'q2',
    config: baseConfig(failing),
    chatId: 'chat-hook',
    messageId: 'msg-hook-2',
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 40));
  const failed = await dbRepo.findMessageById('chat-hook', 'msg-hook-2');
  assert.equal(failed?.status, 'completed');
  assert.equal(failed?.agenticDigest, null);
  assert.equal(failed?.backendId !== session.id, true);
  } finally {
  await closeDbConnections();
  if (prevDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDataDir;
  delete process.env.DB_BACKEND;
  getBootstrapConfig(true);
  resetMigrationsState();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


class JobRunnerMockLLM extends PipelineMockLLM {
  override async *streamText(): AsyncGenerator<StreamTextOutput> {
    this.calls.stream += 1;
    yield { contentChunk: '<think>scratch</think>Job report [1]', toolCallChunk: [], done: true };
  }
}

test('deep jobRunner persists the digest on the completed job only, with no message row', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-digest-job-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();
  await runMigrations();

  const llm = new JobRunnerMockLLM({ digest: 'Job digest [1]' });
  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation(async () => [
    { id: 'mock', name: 'mock', chatModels: [{ key: 'm' }], embeddingModels: [{ key: 'e' }] },
  ] as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation(async () => llm);
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation(async () => new MockEmbedding({}));

  try {
    const { startAsyncResearchJob, getResearchJobSnapshot } = await import(
      '../src/lib/agents/deep/jobRunner'
    );
    const updateSpy = vi.spyOn(dbRepo, 'updateMessageAgenticDigest');
    const started = await startAsyncResearchJob({
      query: 'background q',
      mode: 'fast',
      sources: ['web'],
    });

    const deadline = Date.now() + 5000;
    let snapshot = await getResearchJobSnapshot(started.jobId);
    while (Date.now() < deadline && snapshot?.status !== 'completed') {
      await new Promise((resolve) => setTimeout(resolve, 20));
      snapshot = await getResearchJobSnapshot(started.jobId);
    }
    assert.equal(snapshot?.status, 'completed');
    assert.equal(snapshot?.report, 'Job report [1]');

    let job = await dbRepo.getResearchJob(started.jobId);
    while (Date.now() < deadline && !job?.agenticDigest) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      job = await dbRepo.getResearchJob(started.jobId);
    }
    assert.equal(job?.agenticDigest, 'Job digest [1]');
    assert.equal(job?.chatId, null);
    assert.equal(job?.messageId, null);
    assert.equal(updateSpy.mock.calls.length, 0);
    assert.equal(llm.calls.text, 1);
  } finally {
    await closeDbConnections();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    delete process.env.DB_BACKEND;
    getBootstrapConfig(true);
    resetMigrationsState();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

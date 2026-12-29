import type { GenerateTextInput } from '../src/lib/models/types';
import type { StreamTextOutput } from '../src/lib/models/types';
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import BaseLLM from '../src/lib/models/base/llm';
import type { Chunk } from '../src/lib/types';
import { getBootstrapConfig } from '../src/lib/config/bootstrap';
import { closeDbConnections } from '../src/lib/db/client';
import { resetMigrationsState, runMigrations } from '../src/lib/db/migrate';
import { dbRepo } from '../src/lib/db/repository';
import {
  generateAgenticDigest,
  stripAgenticDigestMarkup,
  triggerAgenticDigestAsync,
} from '../src/lib/agents/search/digest';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

class MockLLM extends BaseLLM<Record<string, unknown>> {
  calls: GenerateTextInput[] = [];
  constructor(
    protected responder: (input: GenerateTextInput) => Promise<{ content: string }>,
  ) {
    super({});
  }
  async generateText(input: GenerateTextInput) {
    this.calls.push(input);
    const { content } = await this.responder(input);
    return { content, toolCalls: [], additionalInfo: {} };
  }
  async *streamText(): AsyncGenerator<StreamTextOutput> {
    throw new Error('not used');
  }
  async generateObject<T>(): Promise<T> {
    throw new Error('not used');
  }
  async *streamObject<T>(): AsyncGenerator<Partial<T>> {
    throw new Error('not used');
  }
}

const sources: Chunk[] = [
  { content: 'chunk', metadata: { title: 'Official docs', url: 'https://example.com/a' } },
];

test('stripAgenticDigestMarkup removes closed/orphan/unclosed think, uiblock, and af-ui fences', () => {
  assert.equal(
    stripAgenticDigestMarkup('A<think>secret</think>B'),
    'AB',
  );
  assert.equal(stripAgenticDigestMarkup('<uiblock>x</uiblock>C'), 'C');
  assert.equal(stripAgenticDigestMarkup('prefix</think>answer'), 'answer');
  assert.equal(stripAgenticDigestMarkup('leak<think>unclosed tail'), 'leak');
  assert.equal(stripAgenticDigestMarkup('visible<uiblock>tail'), 'visible');
  assert.equal(
    stripAgenticDigestMarkup('keep\n```af-ui\n{"kind":"chart"}\n```\nend'),
    'keep\n\nend',
  );
  assert.equal(
    stripAgenticDigestMarkup('keep ```af-ui\n{"kind":"chart"}'),
    'keep',
  );
});

test('generateAgenticDigest strips markup, feeds query/report/sources, preserves numbers and citations', async () => {
  const llm = new MockLLM(async () => ({
    content: '<think>plan</think>Summary: 3.14 [1]\nKey Findings:\n- Version 1.2.3 released 2026-01-02 [1]',
  }));
  const digest = await generateAgenticDigest({
    query: 'What is pi <think>ignore</think>?',
    humanAnswer: '<think>scratch</think>The value is 3.14 per [1].<uiblock>x</uiblock>',
    sources,
    llm,
  });
  assert.equal(
    digest,
    'Summary: 3.14 [1]\nKey Findings:\n- Version 1.2.3 released 2026-01-02 [1]',
  );
  assert.equal(llm.calls.length, 1);
  const system = llm.calls[0]!.messages[0]!.content as string;
  const user = JSON.parse(llm.calls[0]!.messages[1]!.content as string);
  assert.match(system, /\[N\] citations/);
  assert.match(system, /numbers/i);
  assert.doesNotMatch(JSON.stringify(user.report), /think|uiblock/);
  assert.equal(user.query, 'What is pi ?');
  assert.match(user.sources, /https:\/\/example\.com\/a/);
  assert.equal(llm.calls[0]!.options?.maxTokens, 600);
});

test('generateAgenticDigest rejects an empty human answer and empty model output (fail-open source)', async () => {
  const llm = new MockLLM(async () => ({ content: '   <think>only</think>' }));
  await assert.rejects(
    generateAgenticDigest({ query: 'q', humanAnswer: '   ', sources, llm }),
    /nonempty human answer/,
  );
  await assert.rejects(
    generateAgenticDigest({ query: 'q', humanAnswer: 'real', sources, llm }),
    /empty response/,
  );
  assert.equal(llm.calls.length, 1);
});

test('generation bounds input/output and clears its timeout', async () => {
  const { getTokenCount } = await import('@agent-fabric/core/ai');
  const clear = vi.spyOn(globalThis, 'clearTimeout');
  const llm = new MockLLM(async () => ({ content: 'fact '.repeat(2000) }));
  const digest = await generateAgenticDigest({
    query: 'query '.repeat(2000),
    humanAnswer: 'fact '.repeat(12000),
    sources,
    llm,
  });
  const user = JSON.parse(llm.calls[0]!.messages[1]!.content as string);
  assert.ok(getTokenCount(user.query) <= 512);
  assert.ok(getTokenCount(user.report) <= 8000);
  assert.ok(getTokenCount(user.sources) <= 3000);
  assert.ok(getTokenCount(digest) <= 600);
  assert.equal(clear.mock.calls.length, 1);
  clear.mockRestore();
});

test('timeout rejects promptly and observes a late model rejection', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let rejectModel!: (error: Error) => void;
  const llm = new MockLLM(() => new Promise((_, reject) => {
    rejectModel = reject;
  }));
  const promise = generateAgenticDigest({ query: 'q', humanAnswer: 'answer', sources, llm });
  const rejected = assert.rejects(promise, /timed out/);
  await Promise.resolve();
  vi.advanceTimersByTime(30_000);
  await rejected;
  rejectModel(new Error('late failure'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  vi.useRealTimers();
});

test('triggerAgenticDigestAsync is non-blocking and fail-open', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = new MockLLM(async () => {
    await gate;
    return { content: 'Summary [1]' };
  });
  let delivered: string | undefined;
  triggerAgenticDigestAsync({
    query: 'q',
    humanAnswer: 'answer',
    sources,
    llm: slow,
    onDigest: (d) => {
      delivered = d;
    },
  });
  assert.equal(delivered, undefined);
  assert.equal(slow.calls.length, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(slow.calls.length, 1);
  assert.equal(delivered, undefined);
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(delivered, 'Summary [1]');

  const boom = new MockLLM(async () => {
    throw new Error('llm down');
  });
  let failedDelivered = false;
  assert.doesNotThrow(() =>
    triggerAgenticDigestAsync({
      query: 'q',
      humanAnswer: 'answer',
      sources,
      llm: boom,
      onDigest: () => {
        failedDelivered = true;
      },
    }),
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(failedDelivered, false);
});

test('updateMessageAgenticDigest guard persists only when completed text matches input', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-digest-test-'));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;
  process.env.DB_BACKEND = 'sqlite';
  getBootstrapConfig(true);
  resetMigrationsState();
  await closeDbConnections();

  try {
    await runMigrations();
    await dbRepo.ensureChatExists({
      id: 'chat-1',
      title: 'c',
      createdAt: new Date().toISOString(),
      sources: ['web'],
      files: [],
    });
    await dbRepo.upsertMessageAnswering({
      chatId: 'chat-1',
      messageId: 'm1',
      backendId: 'b1',
      query: 'q',
    });
    await dbRepo.updateMessageResult({
      chatId: 'chat-1',
      messageId: 'm1',
      status: 'completed',
      responseBlocks: [{ id: 't1', type: 'text', data: 'final text' }],
    });

    await dbRepo.updateMessageAgenticDigest('chat-1', 'm1', 'D1', {
      humanAnswer: 'stale text',
    });
    assert.equal(
      (await dbRepo.findMessageById('chat-1', 'm1'))?.agenticDigest,
      null,
    );

    await dbRepo.updateMessageAgenticDigest('chat-1', 'm1', 'wrong-backend', {
      humanAnswer: 'final text', backendId: 'obsolete',
    });
    assert.equal((await dbRepo.findMessageById('chat-1', 'm1'))?.agenticDigest, null);

    await dbRepo.updateMessageAgenticDigest('chat-1', 'm1', 'D2', {
      humanAnswer: 'final text',
      backendId: 'b1',
    });
    assert.equal(
      (await dbRepo.findMessageById('chat-1', 'm1'))?.agenticDigest,
      'D2',
    );

    await dbRepo.createResearchJob({
      id: 'job-only', chatId: 'chat-1', messageId: 'no-message',
      status: 'completed', effort: 'deep', query: 'q', configJson: {},
      sourceRegistryJson: [], createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const llm = new MockLLM(async () => ({ content: 'Background digest [1]' }));
    await new Promise<void>((resolve) => {
      triggerAgenticDigestAsync({
        query: 'q', humanAnswer: 'final text', sources, llm,
        chatId: 'chat-1', messageId: 'm1', backendId: 'b1', jobId: 'job-only',
        onDigest: () => { resolve(); },
      });
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal((await dbRepo.findMessageById('chat-1', 'm1'))?.agenticDigest, 'Background digest [1]');
    assert.equal((await dbRepo.getResearchJob('job-only'))?.agenticDigest, 'Background digest [1]');
    await dbRepo.updateResearchJobAgenticDigest('job-only', 'reset');
    await new Promise<void>((resolve) => {
      triggerAgenticDigestAsync({
        query: 'q', humanAnswer: 'artifact only', sources, llm, jobId: 'job-only',
        onDigest: () => { resolve(); throw new Error('callback failed'); },
      });
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal((await dbRepo.getResearchJob('job-only'))?.agenticDigest, 'Background digest [1]');

    await dbRepo.upsertMessageAnswering({
      chatId: 'chat-1',
      messageId: 'm1',
      backendId: 'b1-rewrite',
      query: 'q',
    });
    await dbRepo.updateMessageAgenticDigest('chat-1', 'm1', 'while-answering', {
      humanAnswer: '',
    });
    assert.equal((await dbRepo.findMessageById('chat-1', 'm1'))?.agenticDigest, null);
    await dbRepo.updateMessageResult({
      chatId: 'chat-1',
      messageId: 'm1',
      status: 'completed',
      responseBlocks: [{ id: 't2', type: 'text', data: 'new text' }],
    });
    await dbRepo.updateMessageAgenticDigest('chat-1', 'm1', 'D3', {
      humanAnswer: 'final text',
      backendId: 'b1',
    });
    assert.equal(
      (await dbRepo.findMessageById('chat-1', 'm1'))?.agenticDigest,
      null,
    );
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

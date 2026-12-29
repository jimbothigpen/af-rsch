import type { StreamTextOutput } from '../src/lib/models/types';
import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

import BaseLLM from '../src/lib/models/base/llm';
import BaseEmbedding from '../src/lib/models/base/embedding';
import SessionManager from '../src/lib/session';
import { dbRepo } from '../src/lib/db/repository';

afterEach(() => {
  vi.restoreAllMocks();
});

const NAMED_FILES = [
  'src/lib/agents/deep/jobRunner.ts',
  'src/lib/agents/deep/orchestrator.ts',
  'src/lib/agents/deep/scratchpad.ts',
  'src/lib/agents/deep/subagentCoordinator.ts',
  'src/lib/agents/search/api.ts',
  'src/lib/agents/search/digest.ts',
  'src/lib/agents/search/index.ts',
  'src/lib/agents/search/researcher/actions/scrapeURL.ts',
  'src/lib/agents/search/researcher/actions/search/baseSearch.ts',
  'src/lib/agents/search/widgets/executor.ts',
];

class DummyLLM extends BaseLLM<Record<string, unknown>> {
  constructor() {
    super({});
  }
  async generateObject<T>(): Promise<T> {
    throw new Error('not expected');
  }
  async *streamObject<T>(): AsyncGenerator<Partial<T>> {
    yield {};
  }
  async *streamText(): AsyncGenerator<StreamTextOutput> {
    yield { contentChunk: '', done: true } as StreamTextOutput;
  }
  async generateText() {
    return { text: '' } as unknown as import('../src/lib/models/types').GenerateTextOutput;
  }
}

class DummyEmbedding extends BaseEmbedding<Record<string, unknown>> {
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

function captureLoggerLines(): {
  lines: string[];
  consoleCalls: string[];
} {
  const lines: string[] = [];
  const consoleCalls: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    for (const part of text.split('\n')) {
      if (part.trim().length > 0) lines.push(part);
    }
    return true;
  });
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleCalls.push(`${method}: ${args.map(String).join(' ')}`);
    });
  }
  return { lines, consoleCalls };
}

test('SearchAgent.searchAsync emits safe generic error + code and logs one JSON line without driver text or secrets', async () => {
  const { default: SearchAgent } = await import('../src/lib/agents/search');
  const secretMessage = 'db-secret-connection-string: ECONNREFUSED 203.0.113.42:5432';
  const thrownError = Object.assign(new Error(secretMessage), {
    code: 'ECONNREFUSED',
  });

  vi.spyOn(dbRepo, 'upsertMessageAnswering').mockImplementation(async () => {
    throw thrownError;
  });
  vi.spyOn(dbRepo, 'updateMessageResult').mockImplementation(async () => undefined);

  const { lines, consoleCalls } = captureLoggerLines();

  const session = SessionManager.createSession();
  const emitted: Array<{ event: string; data: import('../src/lib/session').SessionEventData }> = [];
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
  assert.ok(errorEvents[0]);
  const payload = errorEvents[0].data as { data: string; code: string };
  assert.equal(typeof payload.data, 'string');
  assert.ok(payload.data.length > 0);
  assert.ok(!payload.data.includes(secretMessage));
  assert.ok(!payload.data.includes('203.0.113.42'));
  assert.equal(payload.code, 'internal_error');

  const endEvents = emitted.filter((e) => e.event === 'end');
  assert.equal(endEvents.length, 1);

  assert.deepEqual(consoleCalls, [], 'expected no console.* calls');
  const parsed = lines
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((r): r is Record<string, unknown> => r !== null);
  const errLine = parsed.find((r) => r.level === 'error');
  assert.ok(errLine, 'expected one JSON error line on stdout');
  assert.equal(errLine.service, 'af-rsch');
  assert.equal(errLine.errorKind, 'Error');
  assert.equal(errLine.errorCode, 'ECONNREFUSED');
  assert.ok(!JSON.stringify(errLine).includes(secretMessage));
  assert.ok(!JSON.stringify(errLine).includes('203.0.113.42'));
});

test('SearchAgent.searchAsync emits safe generic error + code for non-Error throws and logs JSON without secret', async () => {
  const { default: SearchAgent } = await import('../src/lib/agents/search');
  const secretString = 'raw-secret-string-token-leak';

  vi.spyOn(dbRepo, 'upsertMessageAnswering').mockImplementation(async () => {
    throw secretString;
  });
  vi.spyOn(dbRepo, 'updateMessageResult').mockImplementation(async () => undefined);

  const { lines, consoleCalls } = captureLoggerLines();

  const session = SessionManager.createSession();
  const emitted: Array<{ event: string; data: import('../src/lib/session').SessionEventData }> = [];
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
  assert.ok(errorEvents[0]);
  const payload = errorEvents[0].data as { data: string; code: string };
  assert.equal(typeof payload.data, 'string');
  assert.ok(!payload.data.includes(secretString));
  assert.equal(payload.code, 'internal_error');

  assert.deepEqual(consoleCalls, [], 'expected no console.* calls');
  const parsed = lines
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((r): r is Record<string, unknown> => r !== null);
  const errLine = parsed.find((r) => r.level === 'error');
  assert.ok(errLine, 'expected one JSON error line on stdout');
  assert.equal(errLine.errorKind, 'string');
  assert.ok(!JSON.stringify(errLine).includes(secretString));
});

test('WidgetExecutor logs one JSON line without secret when a widget fails', async () => {
  const { default: WidgetExecutor } = await import(
    '../src/lib/agents/search/widgets/executor'
  );
  const secretToken = 'widget-driver-secret-token-12345';
  const widgetType = 'failing-test-widget';
  WidgetExecutor.register({
    type: widgetType,
    shouldExecute: () => true,
    execute: async () => {
      throw Object.assign(new TypeError(secretToken), { code: 'EWIDGET' });
    },
  });

  const { lines, consoleCalls } = captureLoggerLines();
  const results = await WidgetExecutor.executeAll({
    classification: {} as import('../src/lib/agents/search/types').ClassifierOutput,
    chatHistory: [],
    followUp: 'test',
    llm: new DummyLLM(),
  });
  WidgetExecutor.widgets.delete(widgetType);

  assert.deepEqual(results, []);
  assert.deepEqual(consoleCalls, [], 'expected no console.* calls');
  const parsed = lines
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((r): r is Record<string, unknown> => r !== null);
  const warnLine = parsed.find(
    (r) => r.level === 'warn' && r.widgetType === widgetType,
  );
  assert.ok(warnLine, 'expected one JSON warn line for failing widget');
  assert.equal(warnLine.errorKind, 'TypeError');
  assert.equal(warnLine.errorCode, 'EWIDGET');
  assert.ok(!JSON.stringify(warnLine).includes(secretToken));
});

test('named research files contain no console.* calls', () => {
  const repoRoot = path.resolve(__dirname, '..');
  for (const relPath of NAMED_FILES) {
    const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
    assert.equal(
      /\bconsole\.(log|warn|error|info|debug)\b/.test(content),
      false,
      `${relPath} should not contain console.* calls`,
    );
  }
});

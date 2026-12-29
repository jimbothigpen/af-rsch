import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import assert from 'node:assert/strict';

import BaseLLM from '../src/lib/models/base/llm';
import FallbackLLM from '../src/lib/models/fallbackLLM';
import { toChatModel, type BaseModelProvider } from '@agent-fabric/models';
import type { GenerateTextInput } from '../src/lib/models/types';
import {
  getModelRolesConfig,
  ROLE_DEFINITIONS,
  parseRoleTargetsEnv,
  resetCircuitBreakers,
} from '../src/lib/models/roles';
import { rerankItems } from '../src/lib/models/reranker';
import { scrubPii } from '../src/lib/models/piiGuard';

class MockLLM extends BaseLLM<{ id: string; shouldFail?: boolean }> {
  async generateText() {
    if (this.config.shouldFail) throw new Error(`${this.config.id} down`);
    return {
      content: `ok:${this.config.id}`,
      toolCalls: [],
      additionalInfo: {},
    };
  }
  async *streamText() {
    if (this.config.shouldFail) throw new Error(`${this.config.id} down`);
    yield {
      contentChunk: `stream:${this.config.id}`,
      toolCallChunk: [],
      done: true,
      additionalInfo: {},
    };
  }
  async generateObject<T>() {
    if (this.config.shouldFail) throw new Error(`${this.config.id} down`);
    return { from: this.config.id } as unknown as T;
  }
  async *streamObject<T>() {
    if (this.config.shouldFail) throw new Error(`${this.config.id} down`);
    yield { from: this.config.id } as unknown as T;
  }
}

test('decision provider models survive save, reload and removal', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'af-model-kind-'));
  const run = (body: string) =>
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const config = require('./src/lib/config').default;
    await config.hydrateFromDatabase();
    ${body}
  `,
      ],
      {
        env: {
          HOME: process.env.HOME!,
          PATH: process.env.PATH!,
          NODE_ENV: 'test',
          DATA_DIR: dir,
          DB_BACKEND: 'sqlite',
          AUTH_MODE: 'open-dev',
        },
        timeout: 30000,
      },
    );
  try {
    run(`const store = config.getProviderStore();
      const saved = await store.saveProvider('openai', 'Test', {});
      await store.addProviderModel(saved.id, 'decision', { key: 'decision-test', name: 'Decision' });`);
    run(`const store = config.getProviderStore();
      const provider = store.loadProviders().find((p) => p.name === 'Test');
      assert.deepEqual(provider.models.decision, [{ key: 'decision-test', name: 'Decision' }]);
      assert.deepEqual(provider.embeddingModels, []);
      await store.removeProviderModel(provider.id, 'decision', 'decision-test');`);
    run(`const provider = config.getProviderStore().loadProviders().find((p) => p.name === 'Test');
      assert.deepEqual(provider.models.decision, []);`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model roles use the nine standard keys without legacy names', () => {
  const keys = ROLE_DEFINITIONS.map((def) => def.key);
  for (const key of [
    'agent',
    'utility',
    'embedding',
    'reranker',
    'decision',
    'stt',
    'tts',
    'ocr',
    'pii_guard',
  ]) {
    assert.ok(keys.includes(key as (typeof keys)[number]), key);
  }
  assert.ok(!keys.includes('classifier' as (typeof keys)[number]));
  assert.ok(!keys.includes('piiGuard' as (typeof keys)[number]));
});

test('every role environment preserves the recorded ordered target chain', () => {
  const cases = [
    ['writerQuality', 'WRITER_QUALITY'],
    ['writerBalanced', 'WRITER_BALANCED'],
    ['writerSpeed', 'WRITER_SPEED'],
    ['researcher', 'RESEARCHER'],
    ['extractor', 'EXTRACTOR'],
    ['decision', 'DECISION'],
    ['utility', 'UTILITY'],
    ['deepPlanner', 'DEEP_PLANNER'],
    ['deepSubagent', 'DEEP_SUBAGENT'],
    ['deepVerifier', 'DEEP_VERIFIER'],
    ['embedding', 'EMBEDDING'],
    ['reranker', 'RERANKER'],
    ['ocr', 'OCR'],
    ['stt', 'STT'],
    ['audioUnderstanding', 'AUDIO_UNDERSTANDING'],
    ['tts', 'TTS'],
    ['pii_guard', 'PII_GUARD'],
    ['agent', 'AGENT'],
  ] as const;
  // Core's defaults for its standard roles; af-rsch's own roles fail open.
  const failClosed = new Set<string>([
    'agent',
    'utility',
    'embedding',
    'ocr',
    'stt',
    'tts',
    'pii_guard',
  ]);
  const before = { ...process.env };
  try {
    for (const [role, suffix] of cases) {
      for (const key of Object.keys(process.env)) {
        if (key.startsWith('AF_RSCH_ROLE_')) delete process.env[key];
      }
      process.env[`AF_RSCH_ROLE_${suffix}`] =
        'large-local, prov-1::medium-local, fallback-group';
      const slot =
        getModelRolesConfig()[
          role as keyof ReturnType<typeof getModelRolesConfig>
        ];
      assert.deepEqual(
        slot,
        {
          enabled: true,
          targets: [
            { modelKey: 'large-local' },
            { providerId: 'prov-1', modelKey: 'medium-local' },
            { modelKey: 'fallback-group' },
          ],
          failOpen: !failClosed.has(role),
        },
        role,
      );
    }
  } finally {
    for (const key of Object.keys(process.env))
      if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
});

test('parseRoleTargetsEnv parses comma-separated fallback chains with optional provider prefix', () => {
  const targets = parseRoleTargetsEnv(
    'large-local, prov-1::medium-local, fallback-group',
  );
  assert.deepEqual(targets, [
    { modelKey: 'large-local' },
    { providerId: 'prov-1', modelKey: 'medium-local' },
    { modelKey: 'fallback-group' },
  ]);
});

test('FallbackLLM fails over across targets and falls back to defaultLlm when all targets fail', async () => {
  resetCircuitBreakers();

  const failingPrimary = new MockLLM({ id: 'primary', shouldFail: true });
  const healthySecondary = new MockLLM({ id: 'secondary' });
  const defaultFallback = new MockLLM({ id: 'default' });

  const router = new FallbackLLM({
    role: 'writerQuality',
    candidates: [
      { key: 'c1', modelKey: 'primary', load: async () => failingPrimary },
      { key: 'c2', modelKey: 'secondary', load: async () => healthySecondary },
    ],
    fallbackLlm: defaultFallback,
  });

  const res = await router.generateText({ messages: [] });
  assert.equal(res.content, 'ok:secondary');

  // When all candidates fail, falls back cleanly to defaultLlm
  const allFailRouter = new FallbackLLM({
    role: 'writerQuality',
    candidates: [
      { key: 'c3', modelKey: 'primary', load: async () => failingPrimary },
    ],
    fallbackLlm: defaultFallback,
  });
  const fallbackRes = await allFailRouter.generateText({ messages: [] });
  assert.equal(fallbackRes.content, 'ok:default');
});

test('rerankItems fails open cleanly when reranker is disabled or unreachable', async () => {
  delete process.env.AF_RSCH_ROLE_RERANKER;
  const items = [
    { id: 1, text: 'alpha' },
    { id: 2, text: 'beta' },
    { id: 3, text: 'gamma' },
    { id: 4, text: 'delta' },
  ];
  const res = await rerankItems('query', items, (i) => i.text, 2);
  assert.equal(res.reranked, false);
  assert.deepEqual(
    res.items.map((i) => i.id),
    [1, 2],
  );
});

test('scrubPii refuses by default when the pii_guard target is unreachable', async () => {
  resetCircuitBreakers();
  const prevRole = process.env.AF_RSCH_ROLE_PII_GUARD;
  const prevUrl = process.env.OPENAI_BASE_URL;
  process.env.AF_RSCH_ROLE_PII_GUARD = 'pii-tracer-local';
  process.env.OPENAI_BASE_URL = 'http://127.0.0.1:1'; // unreachable port

  try {
    const roles = getModelRolesConfig();
    assert.equal(roles.pii_guard.enabled, true);
    assert.equal(roles.pii_guard.failOpen, false);

    await assert.rejects(() => scrubPii('hello world'));
  } finally {
    if (prevRole === undefined) delete process.env.AF_RSCH_ROLE_PII_GUARD;
    else process.env.AF_RSCH_ROLE_PII_GUARD = prevRole;
    if (prevUrl === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevUrl;
    resetCircuitBreakers();
  }
});

test('FallbackLLM fails over when first target fails and second answers in streamText and generateText', async () => {
  const failingPrimary = new MockLLM({ id: 'primary', shouldFail: true });
  const healthySecondary = new MockLLM({ id: 'secondary' });

  const router = new FallbackLLM({
    role: 'writerQuality',
    candidates: [
      { key: 'p1:primary', modelKey: 'primary', load: async () => failingPrimary },
      { key: 'p2:secondary', modelKey: 'secondary', load: async () => healthySecondary },
    ],
  });

  const textRes = await router.generateText({
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(textRes.content, 'ok:secondary');
  assert.equal(router.getLastUsedLabel(), 'secondary @ p2');

  const chunks: string[] = [];
  for await (const chunk of router.streamText({
    messages: [{ role: 'user', content: 'hi' }],
  })) {
    if (chunk.contentChunk) chunks.push(chunk.contentChunk);
  }
  assert.deepEqual(chunks, ['stream:secondary']);
});

test('abort ends the FallbackLLM call without falling back to secondary', async () => {
  let secondaryCalled = false;
  class HangingLLM extends BaseLLM<{ id: string }> {
    async generateText() {
      return await new Promise<never>(() => {});
    }
    async *streamText() {
      yield { contentChunk: '', toolCallChunk: [] };
    }
    async generateObject<T>() {
      return {} as T;
    }
    async *streamObject<T>() {
      yield {} as T;
    }
  }
  class TrackingSecondaryLLM extends MockLLM {
    override async generateText() {
      secondaryCalled = true;
      return super.generateText();
    }
  }

  const router = new FallbackLLM({
    role: 'writerQuality',
    candidates: [
      { key: 'p1:hang', modelKey: 'hang', load: async () => new HangingLLM({ id: 'hang' }) },
      {
        key: 'p2:secondary',
        modelKey: 'secondary',
        load: async () => new TrackingSecondaryLLM({ id: 'secondary' }),
      },
    ],
  });

  const controller = new AbortController();
  setTimeout(() => controller.abort(new DOMException('Cancelled', 'AbortError')), 25);

  await assert.rejects(
    () =>
      Promise.race([
        router.generateText({
          messages: [{ role: 'user', content: 'hi' }],
          signal: controller.signal,
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('timed out waiting for abort')), 500),
        ),
      ]),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
  assert.equal(secondaryCalled, false);
});

test('stream of a tool call in several parts preserves incremental deltas', async () => {
  class MultiPartToolLLM extends BaseLLM<{ id: string }> {
    async generateText() {
      return { content: '', toolCalls: [], additionalInfo: {} };
    }
    async *streamText() {
      yield {
        contentChunk: '',
        toolCallChunk: [
          {
            index: 0,
            id: 'call_1',
            name: 'search_web',
            arguments: {},
            argumentsDelta: '{"query":',
          },
        ],
      };
      yield {
        contentChunk: '',
        toolCallChunk: [
          {
            index: 0,
            id: '',
            name: '',
            arguments: {},
            argumentsDelta: '"af-rsch"}',
          },
        ],
      };
      yield {
        contentChunk: '',
        toolCallChunk: [],
        done: true,
        additionalInfo: { finishReason: 'tool_calls' },
      };
    }
    async generateObject<T>() {
      return {} as T;
    }
    async *streamObject<T>() {
      yield {} as T;
    }
  }

  const llm = new MultiPartToolLLM({ id: 'tool-stream' });
  const chatModel = toChatModel(
    { loadChatModel: async () => llm } as unknown as BaseModelProvider<Record<string, unknown>>,
    'tool-stream',
  );
  const coreDeltas: Array<{ index: number; id?: string; name?: string; argumentsDelta?: string }> = [];
  for await (const chunk of chatModel.stream!({
    messages: [{ role: 'user', content: 'search' }],
  })) {
    if (chunk.toolCallDeltas) coreDeltas.push(...chunk.toolCallDeltas);
  }
  assert.deepEqual(coreDeltas, [
    { index: 0, id: 'call_1', name: 'search_web', argumentsDelta: '{"query":' },
    { index: 0, argumentsDelta: '"af-rsch"}' },
  ]);

  const router = new FallbackLLM({
    role: 'researcher',
    candidates: [{ key: 'p1:tool', modelKey: 'tool-stream', load: async () => llm }],
  });
  let rawArgs = '';
  let seenId = '';
  let seenName = '';
  for await (const chunk of router.streamText({
    messages: [{ role: 'user', content: 'search' }],
  })) {
    for (const tc of chunk.toolCallChunk) {
      if (tc.id) seenId = tc.id;
      if (tc.name) seenName = tc.name;
      if (tc.argumentsDelta) rawArgs += tc.argumentsDelta;
    }
  }
  assert.equal(seenId, 'call_1');
  assert.equal(seenName, 'search_web');
  assert.deepEqual(JSON.parse(rawArgs), { query: 'af-rsch' });
});

test('usage unknown stays unknown and toolChoice/responseFormat are passed on', async () => {
  const captured: GenerateTextInput[] = [];
  class InspectLLM extends BaseLLM<{ id: string }> {
    async generateText(input: GenerateTextInput) {
      captured.push(input);
      return { content: 'done', toolCalls: [], additionalInfo: {} };
    }
    async *streamText() {
      yield { contentChunk: 'done', toolCallChunk: [], done: true, additionalInfo: {} };
    }
    async generateObject<T>() {
      return {} as T;
    }
    async *streamObject<T>() {
      yield {} as T;
    }
  }

  const llm = new InspectLLM({ id: 'inspect' });
  const chatModel = toChatModel(
    { loadChatModel: async () => llm } as unknown as BaseModelProvider<Record<string, unknown>>,
    'inspect',
  );
  const coreRes = await chatModel.complete({
    messages: [{ role: 'user', content: 'hi' }],
    toolChoice: 'required',
    responseFormat: { type: 'json_object' },
  });
  assert.equal(coreRes.usage, undefined);
  assert.equal(captured[0]?.options?.toolChoice, 'required');
  assert.deepEqual(captured[0]?.options?.responseFormat, { type: 'json_object' });

  const router = new FallbackLLM({
    role: 'utility',
    candidates: [{ key: 'p1:inspect', modelKey: 'inspect', load: async () => llm }],
  });
  const routerRes = await router.generateText({
    messages: [{ role: 'user', content: 'hi' }],
    options: {
      toolChoice: 'auto',
      responseFormat: { type: 'text' },
    },
  });
  assert.equal(routerRes.additionalInfo?.usage, undefined);
  assert.equal(captured[1]?.options?.toolChoice, 'auto');
  assert.deepEqual(captured[1]?.options?.responseFormat, { type: 'text' });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import z from 'zod';
import BaseLLM from '../src/lib/models/base/llm';
import BaseEmbedding from '../src/lib/models/base/embedding';
import SessionManager from '../src/lib/session';
import type {
  GenerateObjectInput,
  GenerateTextInput,
  GenerateTextOutput,
  StreamTextOutput,
} from '../src/lib/models/types';
import type { AgentCheckpoint, AgentRunResult } from '@agent-fabric/core/agent';
import {
  JobScratchpad,
  SourceRegistry,
  SubagentCoordinator,
  runWithCheckpoints,
  toChatMessages,
  toChatModel,
} from '../src/lib/agents/deep';

class RecordingLLM extends BaseLLM<Record<string, never>> {
  public seen: GenerateTextInput[] = [];
  constructor(
    private readonly handler: (
      turn: number,
      input: GenerateTextInput,
    ) => Promise<GenerateTextOutput> | GenerateTextOutput,
  ) {
    super({});
  }
  async generateText(input: GenerateTextInput): Promise<GenerateTextOutput> {
    this.seen.push(input);
    return this.handler(this.seen.length - 1, input);
  }
  async *streamText(): AsyncGenerator<StreamTextOutput> {
    yield { contentChunk: '', toolCallChunk: [], done: true };
  }
  async generateObject<T>(_input: GenerateObjectInput): Promise<any> {
    return {} as T;
  }
  async *streamObject<T>(_input: GenerateObjectInput): AsyncGenerator<Partial<T>> {
    yield {};
  }
}

class DummyEmbedding extends BaseEmbedding<Record<string, never>> {
  constructor() {
    super({});
  }
  async embedText(texts: string[]): Promise<number[][]> {
    return texts.map(() => [0.1, 0.2, 0.3]);
  }
  async embedChunks(chunks: any[]): Promise<number[][]> {
    return chunks.map(() => [0.1, 0.2, 0.3]);
  }
}

const isZodSchema = (value: unknown) =>
  typeof (value as { safeParse?: unknown })?.safeParse === 'function';

test('deep agent runner: adapts service messages and tools to the core ChatModel contract', async () => {
  const llm = new RecordingLLM(() => ({
    content: '  final answer  ',
    toolCalls: [{ id: 'call_1', name: 'web_search', arguments: { query: 'redis' } }],
  }));
  const model = toChatModel(llm, 'deepSubagent');

  assert.equal(model.model, 'deepSubagent');

  const result = await model.complete({
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'question' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'call_0', name: 'web_search', arguments: '{"query":"a"}' }],
      },
      { role: 'tool', content: 'tool output', toolCallId: 'call_0', name: 'web_search' },
    ],
    tools: [
      {
        name: 'web_search',
        description: 'Search the web',
        parameters: { type: 'object', properties: { query: { type: 'string' } } },
      },
    ],
    temperature: 0.2,
  });

  const seen = llm.seen[0];
  assert.equal(seen.messages[2].role, 'assistant');
  assert.deepEqual(
    (seen.messages[2] as any).tool_calls,
    [{ id: 'call_0', name: 'web_search', arguments: { query: 'a' } }],
  );
  assert.deepEqual(seen.messages[3], {
    role: 'tool',
    id: 'call_0',
    name: 'web_search',
    content: 'tool output',
  });
  assert.equal(isZodSchema(seen.tools?.[0]?.schema), false);
  assert.deepEqual(seen.tools?.[0]?.schema, {
    type: 'object',
    properties: { query: { type: 'string' } },
  });
  assert.equal(seen.options?.temperature, 0.2);
  assert.equal(result.content, 'final answer');
  assert.deepEqual(result.toolCalls, [
    { id: 'call_1', name: 'web_search', arguments: '{"query":"redis"}' },
  ]);
});

test('deep agent runner: toChatMessages keeps tool call arguments as JSON strings', () => {
  const messages = toChatMessages([
    { role: 'assistant', content: '', tool_calls: [{ id: 'a', name: 'x', arguments: { q: 1 } }] },
    { role: 'tool', id: 'a', name: 'x', content: 'out' },
  ]);
  assert.deepEqual(messages[0], {
    role: 'assistant',
    content: null,
    toolCalls: [{ id: 'a', name: 'x', arguments: '{"q":1}' }],
  });
  assert.deepEqual(messages[1], { role: 'tool', content: 'out', toolCallId: 'a', name: 'x' });
});

test('deep agent runner: runWithCheckpoints resumes a paused run from its checkpoint', async () => {
  const checkpoint = {
    version: 1,
    tenantId: 'default',
    step: 2,
    messages: [],
    usedTokens: 0,
    usedMs: 1,
    toolCalls: 1,
    trace: [],
    text: '',
    answered: false,
  } satisfies AgentCheckpoint;
  const calls: string[] = [];
  const paused = {
    text: '',
    messages: [],
    steps: [],
    audit: { finishReason: 'stop', status: 'paused' },
    finishReason: 'stop',
    status: 'paused',
    checkpoint,
  } as unknown as AgentRunResult;
  const done = { ...paused, status: undefined, checkpoint: undefined } as AgentRunResult;
  const runner = {
    async run() {
      calls.push('run');
      return paused;
    },
    async resume(cp: AgentCheckpoint, extra: unknown[]) {
      calls.push(`resume:${cp.step}:${extra.length}`);
      return done;
    },
  };
  const onPause = (cp: AgentCheckpoint) => {
    calls.push(`pause:${cp.step}`);
    return [{ role: 'user' as const, content: 'steer' }];
  };

  const result = await runWithCheckpoints(runner as any, 'go', { onPause });

  assert.equal(result, done);
  assert.deepEqual(calls, ['run', 'pause:2', 'resume:2:1']);
});

test('deep agent runner: SubagentCoordinator leaf loop runs on core tools with JSON schema parameters', async () => {
  const session = SessionManager.createSession();
  const scratchpad = new JobScratchpad('job_runner_leaf', { persistToDb: false });
  const llm = new RecordingLLM((turn) => {
    if (turn === 0) {
      const tools = llm.seen[0].tools || [];
      assert.ok(tools.length > 0);
      assert.equal(isZodSchema(tools[0].schema), false);
      assert.equal(typeof (tools[0].schema as any).type, 'string');
      return {
        content: '',
        toolCalls: [
          {
            id: 'tc_note',
            name: 'write_note',
            arguments: { key: 'findings', content: 'Redis Sentinel fails over [1].' },
          },
        ],
      };
    }
    return {
      content: '',
      toolCalls: [{ id: 'tc_done', name: 'done', arguments: { summary: 'Redis answer [1]' } }],
    };
  });

  const coord = new SubagentCoordinator({
    jobId: 'job_runner_leaf',
    effort: 'deep',
    maxConcurrency: 1,
    maxSubagents: 2,
    defaultMaxSteps: 4,
    defaultTimeoutMs: 5000,
    session,
    sourceRegistry: new SourceRegistry(),
    scratchpad,
    subagentLlm: llm,
    verifierLlm: llm,
    embedding: new DummyEmbedding(),
    sources: ['web'],
    fileIds: [],
    classification: {
      classification: {
        skipSearch: false,
        personalSearch: false,
        academicSearch: false,
        discussionSearch: false,
        showCalculationWidget: false,
      },
      standaloneFollowUp: 'redis',
    },
    persistToDb: false,
  });

  const spawned = coord.spawn({ specialist: 'web_researcher', goal: 'Redis failover' });
  assert.ok(spawned.subagentId);
  const waited = await coord.wait({ mode: 'all', timeoutMs: 5000 });
  assert.equal(waited.timedOut, false);

  const state = coord.getAllStates()[0];
  assert.equal(state.status, 'completed');
  assert.equal(state.stepsUsed, 2);
  assert.equal(state.summary, 'Redis answer [1]');
  assert.equal(state.scratchpadKey, `${state.id}-findings`);
});

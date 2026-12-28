import { test } from 'vitest';
import assert from 'node:assert/strict';
import z from 'zod';

import { createAgentRunner } from '@agent-fabric/core/agent';

import BaseLLM from '../src/lib/models/base/llm';
import { toCoreChatModel } from '../src/lib/models/coreChatModel';
import type {
  GenerateTextInput,
  GenerateTextOutput,
  StreamTextOutput,
} from '../src/lib/models/types';

type Step = (input: GenerateTextInput) => Promise<GenerateTextOutput>;

class ScriptedLLM extends BaseLLM<{ model: string }> {
  readonly inputs: GenerateTextInput[] = [];

  constructor(private readonly steps: Step[]) {
    super({ model: 'scripted-model' });
  }

  async generateText(input: GenerateTextInput): Promise<GenerateTextOutput> {
    // The runner keeps appending to its message list, so keep a copy.
    this.inputs.push({ ...input, messages: structuredClone(input.messages) });
    const step = this.steps.shift();
    assert.ok(step, 'the model was called more often than scripted');
    return step(input);
  }

  async *streamText(): AsyncGenerator<StreamTextOutput> {
    throw new Error('not scripted');
  }

  async generateObject<T>(): Promise<T> {
    throw new Error('not scripted');
  }

  async *streamObject<T>(): AsyncGenerator<Partial<T>> {
    throw new Error('not scripted');
  }
}

test('createAgentRunner makes one tool call and gives the final text', async () => {
  const llm = new ScriptedLLM([
    async () => ({
      content: '',
      toolCalls: [{ id: 'call-1', name: 'add', arguments: { a: 2, b: 3 } }],
      additionalInfo: {
        finishReason: 'tool_calls',
        usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
      },
    }),
    async () => ({
      content: 'The sum is 5.',
      toolCalls: [],
      additionalInfo: {
        finishReason: 'stop',
        usage: { promptTokens: 20, completionTokens: 6, totalTokens: 26 },
      },
    }),
  ]);
  const seenArgs: unknown[] = [];
  const runner = createAgentRunner({
    modelRole: 'chat',
    resolveModel: () => toCoreChatModel(llm),
    tools: [
      {
        name: 'add',
        description: 'Adds two numbers.',
        inputSchema: z.object({ a: z.number(), b: z.number() }),
        execute: (args: { a: number; b: number }) => {
          seenArgs.push(args);
          return String(args.a + args.b);
        },
      },
    ],
  });

  const result = await runner.run('What is 2 + 3?');

  assert.equal(result.text, 'The sum is 5.');
  assert.equal(result.finishReason, 'stop');
  assert.deepEqual(seenArgs, [{ a: 2, b: 3 }]);
  assert.equal(result.audit.model, 'scripted-model');
  assert.equal(result.audit.toolCalls, 1);
  assert.equal(result.audit.promptTokens, 30);
  assert.equal(result.audit.completionTokens, 10);
  assert.equal(result.audit.totalTokens, 40);

  assert.ok(llm.inputs[0]);
  const [tool] = llm.inputs[0].tools ?? [];
  assert.ok(tool);
  assert.equal(tool.name, 'add');
  assert.equal(tool.description, 'Adds two numbers.');
  const schema = tool.schema as Record<string, unknown>;
  assert.equal(schema.type, 'object');
  assert.deepEqual(Object.keys(schema.properties as object), ['a', 'b']);

  assert.ok(llm.inputs[1]);
  assert.deepEqual(llm.inputs[1].messages.slice(-2), [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call-1', name: 'add', arguments: { a: 2, b: 3 } }],
    },
    { role: 'tool', id: 'call-1', name: 'add', content: '5' },
  ]);
});

test('a model error reaches the runner', async () => {
  const failure = new Error('model exploded');
  const llm = new ScriptedLLM([
    async () => {
      throw failure;
    },
  ]);
  const errors: unknown[] = [];
  const runner = createAgentRunner({
    modelRole: 'chat',
    resolveModel: () => toCoreChatModel(llm),
    onError: (error) => errors.push(error),
    logger: { error: () => {} } as never,
  });

  const result = await runner.run('hello');

  assert.equal(result.finishReason, 'error');
  assert.equal(result.audit.error, 'model exploded');
  assert.deepEqual(errors, [failure]);
});

test('an abort stops the runner and reaches the model', async () => {
  const controller = new AbortController();
  // Never settles and ignores the signal: the adapter has to end the call.
  const llm = new ScriptedLLM([
    () => {
      setImmediate(() => controller.abort());
      return new Promise<GenerateTextOutput>(() => {});
    },
  ]);
  const runner = createAgentRunner({
    modelRole: 'chat',
    resolveModel: () => toCoreChatModel(llm),
  });

  const result = await runner.run('hello', { signal: controller.signal });

  assert.equal(result.finishReason, 'aborted');
  assert.ok(llm.inputs[0]);
  assert.equal(llm.inputs[0].signal?.aborted, true);
});

test('an abort ends a direct call to a model that ignores the signal', async () => {
  const controller = new AbortController();
  const llm = new ScriptedLLM([() => new Promise<GenerateTextOutput>(() => {})]);
  const call = toCoreChatModel(llm).complete({
    messages: [{ role: 'user', content: 'hello' }],
    signal: controller.signal,
  });
  setImmediate(() => controller.abort());

  await assert.rejects(call, { name: 'AbortError' });
});

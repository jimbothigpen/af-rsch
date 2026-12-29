import z from 'zod';
import {
  createFallbackLLM,
  type ChatMessage,
  type ChatModel,
  type ChatRequest,
  type ChatStreamChunk,
  type ChatToolDefinition,
  type FallbackLLM as CoreFallbackLLM,
} from '@agent-fabric/core/ai';
import { toChatModel, type BaseModelProvider } from '@agent-fabric/models';
import { errorFields, logger } from '@/lib/logger';
import BaseLLM from './base/llm';
import type {
  GenerateObjectInput,
  GenerateOptions,
  GenerateTextInput,
  GenerateTextOutput,
  StreamTextOutput,
  Tool,
  ToolCall,
} from './types';

type ModelsMessage = GenerateTextInput['messages'][number];

export interface FallbackCandidate {
  key: string;
  modelKey: string;
  probeEndpoint?: {
    baseURL: string;
    modelKey: string;
    headers?: Record<string, string>;
  };
  load: () => Promise<BaseLLM<Record<string, unknown>>>;
}

export type FallbackLLMConfig = {
  role: string;
  candidates: FallbackCandidate[];
  fallbackLlm?: BaseLLM<Record<string, unknown>>;
};

const FALLBACK_DEFAULT_LABEL = '__fallback_default__';

function composeAbortSignal(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

function toCoreMessages(messages: ModelsMessage[]): ChatMessage[] {
  return messages.map((msg) => {
    if (msg.role === 'tool') {
      return { role: 'tool', toolCallId: msg.id, name: msg.name, content: msg.content };
    }
    if (msg.role === 'assistant') {
      const toolCalls = msg.tool_calls?.map((tc) => ({
        id: tc.id,
        name: tc.name,
        arguments:
          typeof tc.arguments === 'string'
            ? tc.arguments
            : JSON.stringify(tc.arguments ?? {}),
      }));
      return {
        role: 'assistant',
        content: msg.content,
        ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
      };
    }
    return { role: msg.role, content: msg.content };
  });
}

function toCoreTools(tools?: Tool[]): ChatToolDefinition[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters:
      tool.schema instanceof z.ZodType ||
      typeof (tool.schema as { safeParse?: unknown })?.safeParse === 'function'
        ? (z.toJSONSchema(tool.schema as z.ZodTypeAny) as Record<string, unknown>)
        : (tool.schema as Record<string, unknown>),
  }));
}

function parseToolArgs(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : { value: parsed };
  } catch {
    return { raw };
  }
}

class FallbackLLM extends BaseLLM<FallbackLLMConfig> {
  private readonly chain: CoreFallbackLLM;
  private readonly fallbackLlm?: BaseLLM<Record<string, unknown>>;
  private readonly role: string;
  private readonly candidateLabels = new Set<string>();
  private readonly pendingObjectInputs = new WeakMap<ChatRequest, GenerateObjectInput>();
  private readonly pendingStreamObjects = new WeakMap<ChatStreamChunk, unknown>();
  private lastUsedLabel: string | null = null;

  constructor(config: FallbackLLMConfig) {
    super(config);
    this.role = config.role;
    this.fallbackLlm = config.fallbackLlm;

    const targets = config.candidates.map((candidate) => {
      const label = this.formatCandidateLabel(candidate);
      this.candidateLabels.add(label);
      return {
        name: label,
        model: this.wrapTarget(candidate.load, candidate.modelKey),
      };
    });

    this.chain = createFallbackLLM({
      targets,
      fallbackLlm: config.fallbackLlm
        ? {
            ...this.wrapTarget(async () => config.fallbackLlm!, FALLBACK_DEFAULT_LABEL),
            model: FALLBACK_DEFAULT_LABEL,
          }
        : undefined,
      onFallback: (event) => {
        const cooldownSec = event.cooldown
          ? Math.round(event.cooldown.cooldownMs / 1000)
          : 0;
        logger.warn('model target failed; trying fallback', {
          role: this.role,
          target: event.target,
          cooldownSec,
          ...errorFields(event.error),
        });
      },
    });
  }

  private formatCandidateLabel(candidate: FallbackCandidate): string {
    const sepIdx = candidate.key.indexOf(':');
    const providerPart = sepIdx > 0 ? candidate.key.slice(0, sepIdx) : '';
    const shortProvider =
      providerPart && providerPart !== 'auto'
        ? providerPart.length > 20
          ? providerPart.slice(0, 8)
          : providerPart
        : '';
    return shortProvider
      ? `${candidate.modelKey} @ ${shortProvider}`
      : candidate.modelKey;
  }

  private wrapTarget(
    loadLlm: () => Promise<BaseLLM<Record<string, unknown>>>,
    modelKey: string,
  ): ChatModel {
    const chatModel = toChatModel(
      { loadChatModel: loadLlm } as unknown as BaseModelProvider<Record<string, unknown>>,
      modelKey,
    );
    return {
      model: modelKey,
      complete: async (request: ChatRequest) => {
        const objInput = this.pendingObjectInputs.get(request);
        if (objInput) {
          const llm = await loadLlm();
          const raw = await llm.generateObject(objInput);
          return {
            model: modelKey,
            content: null,
            toolCalls: [],
            finishReason: 'stop',
            raw,
          };
        }
        return chatModel.complete(request);
      },
      stream: async function* (this: FallbackLLM, request: ChatRequest) {
        const objInput = this.pendingObjectInputs.get(request);
        if (objInput) {
          const llm = await loadLlm();
          for await (const part of llm.streamObject(objInput)) {
            const chunk: ChatStreamChunk = {};
            this.pendingStreamObjects.set(chunk, part);
            yield chunk;
          }
          return;
        }
        yield* chatModel.stream!(request);
      }.bind(this),
    };
  }

  private toChatRequest(input: {
    messages: ModelsMessage[];
    tools?: Tool[];
    options?: GenerateOptions;
    signal?: AbortSignal;
  }): ChatRequest {
    const opts = input.options;
    const unsupported = (
      ['topP', 'stopSequences', 'frequencyPenalty', 'presencePenalty'] as const
    ).filter((k) => opts?.[k] !== undefined);
    if (unsupported.length > 0) {
      throw new Error(`Unsupported model option(s): ${unsupported.join(', ')}`);
    }
    const signal = composeAbortSignal(input.signal, opts?.signal);
    const tools = toCoreTools(input.tools);
    return {
      messages: toCoreMessages(input.messages),
      ...(tools ? { tools } : {}),
      ...(opts?.model !== undefined ? { model: opts.model } : {}),
      ...(opts?.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(opts?.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      ...(opts?.toolChoice !== undefined ? { toolChoice: opts.toolChoice } : {}),
      ...(opts?.responseFormat !== undefined
        ? { responseFormat: opts.responseFormat }
        : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(signal ? { signal } : {}),
    };
  }

  private recordServedBy(target?: string): void {
    if (target && this.candidateLabels.has(target)) {
      this.lastUsedLabel = target;
    }
  }

  getLastUsedLabel(): string | null {
    return this.lastUsedLabel;
  }

  getBaseFallback(): BaseLLM<Record<string, unknown>> | undefined {
    let cur = this.fallbackLlm;
    while (cur instanceof FallbackLLM) {
      cur = cur.fallbackLlm;
    }
    return cur;
  }

  async generateText(input: GenerateTextInput): Promise<GenerateTextOutput> {
    const res = await this.chain.complete(this.toChatRequest(input));
    this.recordServedBy(res.servedBy?.target);

    const rawInfo =
      res.raw && typeof res.raw === 'object' && 'additionalInfo' in res.raw
        ? (res.raw as { additionalInfo?: Record<string, unknown> }).additionalInfo
        : undefined;
    const additionalInfo: Record<string, unknown> = rawInfo ? { ...rawInfo } : {};
    if (res.usage !== undefined && additionalInfo.usage === undefined) {
      additionalInfo.usage = res.usage;
    }
    if (res.finishReason !== null && additionalInfo.finishReason === undefined) {
      additionalInfo.finishReason = res.finishReason;
    }

    const toolCalls: ToolCall[] = res.toolCalls.map((tc) => ({
      id: tc.id,
      name: tc.name,
      arguments: parseToolArgs(tc.arguments),
    }));

    return {
      content: res.content ?? '',
      toolCalls,
      additionalInfo,
    };
  }

  async *streamText(input: GenerateTextInput): AsyncGenerator<StreamTextOutput> {
    for await (const chunk of this.chain.stream(this.toChatRequest(input))) {
      if (chunk.servedBy) {
        this.recordServedBy(chunk.servedBy.target);
      }
      if (
        chunk.contentDelta === undefined &&
        chunk.toolCallDeltas === undefined &&
        chunk.finishReason === undefined &&
        chunk.usage === undefined
      ) {
        continue;
      }
      const toolCallChunk: ToolCall[] = (chunk.toolCallDeltas ?? []).map((delta) => ({
        id: delta.id ?? '',
        name: delta.name ?? '',
        arguments: {},
        index: delta.index,
        ...(delta.argumentsDelta !== undefined
          ? { argumentsDelta: delta.argumentsDelta }
          : {}),
      }));
      const additionalInfo =
        chunk.usage !== undefined || chunk.finishReason !== undefined
          ? {
              ...(chunk.usage !== undefined ? { usage: chunk.usage } : {}),
              ...(chunk.finishReason !== undefined
                ? { finishReason: chunk.finishReason }
                : {}),
            }
          : undefined;
      yield {
        contentChunk: chunk.contentDelta ?? '',
        toolCallChunk,
        ...(chunk.finishReason !== undefined ? { done: true } : {}),
        ...(additionalInfo ? { additionalInfo } : {}),
      };
    }
  }

  async generateObject<T>(input: GenerateObjectInput): Promise<T> {
    const req = this.toChatRequest(input);
    this.pendingObjectInputs.set(req, input);
    const res = await this.chain.complete(req);
    this.recordServedBy(res.servedBy?.target);
    return res.raw as T;
  }

  async *streamObject<T>(
    input: GenerateObjectInput,
  ): AsyncGenerator<Partial<T>> {
    const req = this.toChatRequest(input);
    this.pendingObjectInputs.set(req, input);
    for await (const chunk of this.chain.stream(req)) {
      if (chunk.servedBy) {
        this.recordServedBy(chunk.servedBy.target);
        continue;
      }
      if (this.pendingStreamObjects.has(chunk)) {
        yield this.pendingStreamObjects.get(chunk) as Partial<T>;
      }
    }
  }
}

export default FallbackLLM;

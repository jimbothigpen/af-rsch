import type {
  AgentCheckpoint,
  AgentControl,
  AgentRunResult,
  AgentTool,
  ChatMessage,
  ChatModel,
  ResumableAgentRunner,
} from '@agent-fabric/core/agent';
import type z from 'zod';
import type BaseLLM from '@/lib/models/base/llm';
import type { Message } from '@/lib/types';
import type { Tool } from '@/lib/models/types';
import { stripThinkingBlocks } from '@/lib/utils/formatHistory';

function parseArgumentString(raw: string): Record<string, any> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Converts the service's message shape to the core agent runner's shape. */
export function toChatMessages(messages: Message[]): ChatMessage[] {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return {
        role: 'tool',
        content: message.content,
        toolCallId: message.id,
        name: message.name,
      };
    }
    if (message.role === 'assistant') {
      const toolCalls = message.tool_calls?.map((call) => ({
        id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.arguments ?? {}),
      }));
      return {
        role: 'assistant',
        content: message.content || (toolCalls?.length ? null : ''),
        ...(toolCalls?.length ? { toolCalls } : {}),
      };
    }
    return { role: message.role, content: message.content };
  });
}

/** Converts core runner messages back to the service's message shape. */
export function fromChatMessages(messages: ChatMessage[]): Message[] {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return {
        role: 'tool',
        id: message.toolCallId,
        name: message.name ?? '',
        content: message.content,
      };
    }
    if (message.role === 'assistant') {
      return {
        role: 'assistant',
        content: message.content ?? '',
        ...(message.toolCalls?.length
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                name: call.name,
                arguments: parseArgumentString(call.arguments),
              })),
            }
          : {}),
      };
    }
    return { role: message.role, content: message.content };
  });
}

/** Adapts a service `BaseLLM` to the core `ChatModel` contract. */
export function toChatModel(llm: BaseLLM<any>, modelName: string): ChatModel {
  return {
    model: modelName,
    async complete(request) {
      const output = await llm.generateText({
        messages: fromChatMessages(request.messages),
        ...(request.tools && request.tools.length > 0
          ? {
              tools: request.tools.map((tool) => ({
                name: tool.name,
                description: tool.description ?? '',
                schema: tool.parameters,
              })),
            }
          : {}),
        ...(request.temperature !== undefined || request.maxTokens !== undefined
          ? {
              options: {
                ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
                ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
              },
            }
          : {}),
        signal: request.signal,
      });
      return {
        model: modelName,
        content: stripThinkingBlocks(output.content || '').trim(),
        toolCalls: (output.toolCalls || []).map((call, index) => ({
          id: call.id || `call_${index}`,
          name: call.name,
          arguments: JSON.stringify(call.arguments ?? {}),
        })),
        finishReason: null,
      };
    },
  };
}

/** Wraps a service tool plus its executor as a core agent tool. */
export function toAgentTool(tool: Tool, execute: AgentTool['execute']): AgentTool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.schema as z.ZodTypeAny,
    execute,
  };
}

export interface CheckpointedRunOptions {
  control?: AgentControl;
  signal?: AbortSignal;
  /** Answers a pause: return messages to resume with, or `null` to leave the run paused. */
  onPause: (
    checkpoint: AgentCheckpoint,
  ) => Promise<ChatMessage[] | null> | ChatMessage[] | null;
}

/** Runs a core agent and resumes it from its checkpoint whenever `control` pauses it. */
export async function runWithCheckpoints(
  runner: ResumableAgentRunner,
  input: string | { messages: ChatMessage[] },
  options: CheckpointedRunOptions,
): Promise<AgentRunResult> {
  let result = await runner.run(input, {
    control: options.control,
    signal: options.signal,
  });
  let pauses = 0;
  while (result.status === 'paused' && result.checkpoint && pauses < 5) {
    pauses += 1;
    const extraMessages = await options.onPause(result.checkpoint);
    if (extraMessages === null) return result;
    result = await runner.resume(result.checkpoint, extraMessages, {
      control: options.control,
      signal: options.signal,
    });
  }
  return result;
}

import type {
ChatCompletionResult,
ChatMessage,
ChatModel,
ChatRequest,
ChatStreamChunk,
ChatToolDefinition,
} from '@agent-fabric/core/ai';
import BaseLLM from './base/llm';
import { jsonSchemaToZodObject } from '../mcp/schemaToZod';
import type { Message } from '../types';
import type { Tool, ToolCall } from './types';

function toolDefinitionToZod(definition: ChatToolDefinition): Tool {
return {
name: definition.name,
description: definition.description ?? '',
schema: jsonSchemaToZodObject(definition.parameters),
};
}

function parseToolArguments(raw: string): Record<string, any> {
if (!raw) return {};
try {
return JSON.parse(raw);
} catch {
return {};
}
}

function toAfMessage(message: ChatMessage): Message {
switch (message.role) {
case 'system':
return { role: 'system', content: message.content };
case 'assistant': {
const toolCalls: ToolCall[] = (message.toolCalls ?? []).map((call) => ({
id: call.id,
name: call.name,
arguments: parseToolArguments(call.arguments),
}));
return {
role: 'assistant',
content: message.content ?? '',
...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
};
}
case 'tool':
return {
role: 'tool',
id: message.toolCallId,
name: message.name ?? '',
content: message.content,
};
default:
return { role: 'user', content: message.content };
}
}

function usageFrom(additionalInfo: unknown) {
const info = (additionalInfo ?? {}) as {
usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
promptTokens?: number;
completionTokens?: number;
totalTokens?: number;
};
const usage = info.usage ?? info;
return {
promptTokens: Number(usage.promptTokens ?? 0),
completionTokens: Number(usage.completionTokens ?? 0),
totalTokens: Number(
usage.totalTokens ??
Number(usage.promptTokens ?? 0) + Number(usage.completionTokens ?? 0),
),
};
}

function chunkToCore(part: {
contentChunk?: string;
toolCallChunk?: ToolCall[];
additionalInfo?: unknown;
done?: boolean;
}): ChatStreamChunk {
const toolCallDeltas: Array<{
index: number;
id?: string;
name?: string;
argumentsDelta?: string;
}> = (part.toolCallChunk ?? []).map((call, index) => ({
index,
id: call.id,
name: call.name,
argumentsDelta: JSON.stringify(call.arguments ?? {}),
}));
return {
...(part.contentChunk ? { contentDelta: part.contentChunk } : {}),
...(toolCallDeltas.length > 0 ? { toolCallDeltas } : {}),
...(part.done ? { finishReason: 'stop' } : {}),
...(part.additionalInfo ? { usage: usageFrom(part.additionalInfo) } : {}),
};
}

/**
* Adapts an af-rsch `BaseLLM` to the provider-agnostic `@agent-fabric/core`
* `ChatModel` contract so the shared `AgentRunner` can drive configured
* writer/assistant models without duplicating provider wiring.
*/
export function toChatModel(llm: BaseLLM<any>, model = 'af-rsch'): ChatModel {
return {
model,
async complete(request: ChatRequest): Promise<ChatCompletionResult> {
const tools: Tool[] | undefined = request.tools?.map(toolDefinitionToZod);
const result = await llm.generateText({
messages: request.messages.map(toAfMessage),
...(tools ? { tools } : {}),
...(request.temperature !== undefined || request.maxTokens !== undefined
? {
options: {
...(request.temperature !== undefined
? { temperature: request.temperature }
: {}),
...(request.maxTokens !== undefined
? { maxTokens: request.maxTokens }
: {}),
},
}
: {}),
});
return {
model,
content: result.content ?? '',
toolCalls: (result.toolCalls ?? []).map((call) => ({
id: call.id,
name: call.name,
arguments: JSON.stringify(call.arguments ?? {}),
})),
finishReason: (result.toolCalls ?? []).length > 0 ? 'tool_calls' : 'stop',
usage: usageFrom(result.additionalInfo),
raw: result,
};
},
async *stream(request: ChatRequest): AsyncIterable<ChatStreamChunk> {
const tools: Tool[] | undefined = request.tools?.map(toolDefinitionToZod);
for await (const part of llm.streamText({
messages: request.messages.map(toAfMessage),
...(tools ? { tools } : {}),
...(request.temperature !== undefined || request.maxTokens !== undefined
? {
options: {
...(request.temperature !== undefined
? { temperature: request.temperature }
: {}),
...(request.maxTokens !== undefined
? { maxTokens: request.maxTokens }
: {}),
},
}
: {}),
})) {
yield chunkToCore(part);
}
},
};
}

import type { ChatModel } from '@agent-fabric/core/ai';
import { toChatModel, type BaseModelProvider } from '@agent-fabric/models';

import type BaseLLM from './base/llm';

/** Lets core's agent runner use an af-rsch model. Streaming is not offered. */
export function toCoreChatModel(llm: BaseLLM<Record<string, unknown>>): ChatModel {
  const { model } = (llm as unknown as { config?: { model?: unknown } }).config ?? {};
  // The models adapter does the mapping; it only needs something to load `llm` from.
  const adapter = toChatModel(
    { loadChatModel: async () => llm } as unknown as BaseModelProvider<Record<string, unknown>>,
    typeof model === 'string' ? model : llm.constructor.name,
  );
  return { model: adapter.model, complete: (request) => adapter.complete(request) };
}

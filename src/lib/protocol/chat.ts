import crypto from 'node:crypto';
import { PublicError } from '@agent-fabric/core/ops';
import type {
  ChatCompletionInput,
  ChatCompletionResult,
  ProtocolContext,
} from '@agent-fabric/core/protocol';
import { resolveDefaultModels, resolveVirtualModel } from '@/lib/search/executeSearch';
import { fallbackAgenticDigest } from '@/lib/agents/search/digest';
import type { Chunk } from '@/lib/types';
import type { SearchSources } from '@/lib/agents/search/types';
import SessionManager from '@/lib/session';
import APISearchAgent from '@/lib/agents/search/api';
import { withTelemetrySpan } from '@/lib/telemetry/otel';
import type { ProtocolServiceActor } from './auth';

type ChatContext = ProtocolContext<ProtocolServiceActor>;

function formatCitationsFooter(sources: Chunk[]): string {
  const list = sources.filter((source) => source?.metadata?.url);
  if (!list.length) return '';
  return `\n\nSources:\n${list.map((source, index) =>
    `[${index + 1}] ${source.metadata.title || source.metadata.url} (${source.metadata.url})`,
  ).join('\n')}`;
}

async function prepareSearch(input: ChatCompletionInput, context: ChatContext) {
  const resolved = resolveVirtualModel(input.model);
  let models: Awaited<ReturnType<typeof resolveDefaultModels>>;
  try {
    models = await resolveDefaultModels();
  } catch {
    throw new PublicError(503, 'service_unavailable', 'No active models configured');
  }
  const session = SessionManager.createSession();
  const agent = new APISearchAgent();
  let sources: Chunk[] = [];
  let settleDigest: ((digest: string | null) => void) | undefined;
  const digest = input.format === 'brief'
    ? new Promise<string | null>((resolve) => { settleDigest = resolve; })
    : null;
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let failed = false;
  let started = false;
  let unsubscribe = () => {};
  const cleanup = () => {
    unsubscribe();
    context.signal.removeEventListener('abort', cancel);
  };
  const cancel = () => {
    ended = true;
    queue.length = 0;
    settleDigest?.(null);
    cleanup();
    wake?.();
  };
  const finish = (error = false) => {
    if (ended) return;
    failed = error;
    ended = true;
    if (error) settleDigest?.(null);
    cleanup();
    wake?.();
  };
  const start = () => {
    if (started || ended) return;
    started = true;
    unsubscribe = session.subscribe((event, data) => {
      if (ended) return;
      if (event === 'data') {
        if (data.type === 'response' && typeof data.data === 'string') {
          queue.push(data.data);
          wake?.();
        } else if (data.type === 'searchResults') {
          sources = Array.isArray(data.data) ? data.data : [];
        }
      } else if (event === 'end') {
        finish();
      } else if (event === 'error') {
        finish(true);
      }
    });
    if (ended) {
      cleanup();
      return;
    }
    try {
      void agent.searchAsync(session, {
        chatHistory: input.history,
        followUp: input.followUp,
        chatId: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
        config: {
          llm: models.llm,
          embedding: models.embedding,
          sources: (input.sources as SearchSources[] | undefined) ?? resolved.sources,
          mode: resolved.mode,
          fileIds: [],
          systemInstructions: input.systemInstructions,
          ragActor: context.actor,
          ragCollection: resolved.ragCollection,
          ...(digest ? { onDigestSettled: (value: string | null) => settleDigest?.(value) } : {}),
        },
      }).catch(() => finish(true));
    } catch {
      finish(true);
    }
  };
  context.signal.addEventListener('abort', cancel, { once: true });
  if (context.signal.aborted) cancel();
  const deltas: AsyncIterableIterator<string> = {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      start();
      while (!queue.length && !ended) {
        await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
      }
      if (queue.length) return { done: false, value: queue.shift()! };
      if (failed) throw new PublicError(500, 'internal_error', 'Search failed');
      return { done: true, value: undefined };
    },
    async return() {
      cancel();
      return { done: true, value: undefined };
    },
  };
  return { deltas, digest, getSources: () => sources, mode: resolved.mode };
}

export async function completeChat(
  input: ChatCompletionInput,
  context: ChatContext,
): Promise<ChatCompletionResult> {
  const search = await prepareSearch(input, context);
  return withTelemetrySpan(
    'openai.chat.completions',
    { 'af-rsch.model': input.model, 'af-rsch.mode': search.mode, stream: false },
    async () => {
      let content = '';
      for await (const delta of search.deltas) content += delta;
      const sources = search.getSources();
      const text = input.format === 'brief'
        ? (content.trim() ? await search.digest : null) || fallbackAgenticDigest(content)
        : content + formatCitationsFooter(sources);
      return {
        text,
        sources: sources.map((source) => ({
          title: source?.metadata?.title || source?.metadata?.url || '',
          url: source?.metadata?.url || '',
        })),
      };
    },
  );
}

export async function streamChat(input: ChatCompletionInput, context: ChatContext) {
  const search = await prepareSearch(input, context);
  let footerSent = false;
  return {
    [Symbol.asyncIterator]() { return this; },
    async next(): Promise<IteratorResult<string>> {
      const delta = await search.deltas.next();
      if (!delta.done) return delta;
      if (!footerSent && !context.signal.aborted) {
        footerSent = true;
        const footer = formatCitationsFooter(search.getSources());
        if (footer) return { done: false, value: footer };
      }
      return { done: true, value: undefined };
    },
    async return() {
      footerSent = true;
      return search.deltas.return!();
    },
  };
}

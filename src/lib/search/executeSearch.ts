import ModelRegistry from '@/lib/models/registry';
import { ModelWithProvider } from '@/lib/models/types';
import SessionManager from '@/lib/session';
import { ChatTurnMessage } from '@/lib/types';
import { SearchSources } from '@/lib/agents/search/types';
import APISearchAgent from '@/lib/agents/search/api';
import { fallbackAgenticDigest } from '@/lib/agents/search/digest';
import type { RerankReason } from '@/lib/models/reranker';
import type { RagActor } from '@/lib/rag/types';
import { ingestReport } from '@/lib/rag/service';

export type SearchResponseFormat = 'full' | 'metadata-only' | 'summary-only';

export type AgenticDigestFormat = 'brief' | 'full';

export function resolveVirtualModel(model: string): {
  mode: 'fast' | 'balanced' | 'quality' | 'deep';
  sources: SearchSources[];
  ragCollection?: string;
} {
  const m = (model || 'af-rsch-balanced').trim();
  if (m === 'af-rsch-fast' || m === 'af-rsch-speed') {
    return { mode: 'fast', sources: ['web'] };
  }
  if (m === 'af-rsch-quality') {
    return { mode: 'quality', sources: ['web', 'academic'] };
  }
  if (m === 'af-rsch-deep') {
    return { mode: 'deep', sources: ['web', 'academic', 'research_kb'] };
  }
  if (m === 'af-rsch-rag') {
    return { mode: 'balanced', sources: ['research_kb'] };
  }
  if (m.startsWith('af-rsch-rag:')) {
    return {
      mode: 'balanced',
      sources: ['research_kb'],
      ragCollection: m.slice('af-rsch-rag:'.length).trim() || undefined,
    };
  }
  return { mode: 'balanced', sources: ['web'] };
}

export type ExecuteSearchInput = {
  query: string;
  sources: SearchSources[];
  mode?: 'fast' | 'speed' | 'balanced' | 'quality' | 'deep';
  responseFormat?: SearchResponseFormat;
  format?: AgenticDigestFormat;
  chatModel?: ModelWithProvider;
  embeddingModel?: ModelWithProvider;
  history?: ChatTurnMessage[];
  systemInstructions?: string;
  ragActor?: RagActor;
  ragCollection?: string;
  saveToCollection?: string;
  disableTimeouts?: boolean;
  maxDurationSeconds?: number;
  /**
   * Domain allowlist/denylist applied to every SearXNG web search. Entries
   * prefixed with "-" are excluded (e.g. ["github.com", "-reddit.com"]).
   */
  domains?: string[];
};

export type FormattedSource = {
  title: string;
  url: string;
  snippet?: string;
  content?: string;
};

export type ExecuteSearchOutput = {
  message?: string;
  sources?: FormattedSource[];
  citations?: { title: string; url: string }[];
  savedDocumentId?: string;
  digestFallback?: boolean;
  /** Present (false) only when a rerank was wanted and did not happen. */
  reranked?: false;
  reason?: RerankReason;
};

type RawSearchSource = {
  metadata?: { title?: string; url?: string };
  content?: string;
};

export function formatSearchSources(
  rawSources: RawSearchSource[],
  format: SearchResponseFormat,
): FormattedSource[] {
  const list = Array.isArray(rawSources) ? rawSources : [];
  if (format === 'metadata-only') {
    return list.map((s) => ({
      title: String(s?.metadata?.title || s?.metadata?.url || 'Untitled'),
      url: String(s?.metadata?.url || ''),
      snippet: String(s?.content || '').slice(0, 240),
    }));
  }
  if (format === 'summary-only') {
    return list.map((s) => ({
      title: String(s?.metadata?.title || s?.metadata?.url || 'Untitled'),
      url: String(s?.metadata?.url || ''),
    }));
  }
  return list.map((s) => ({
    title: String(s?.metadata?.title || s?.metadata?.url || 'Untitled'),
    url: String(s?.metadata?.url || ''),
    content: String(s?.content || ''),
  }));
}

export async function resolveDefaultModels(
  chatModel?: ModelWithProvider,
  embeddingModel?: ModelWithProvider,
) {
  const registry = new ModelRegistry();
  let resolvedChat = chatModel;
  let resolvedEmbed = embeddingModel;

  if (!resolvedChat || !resolvedEmbed) {
    const active = await registry.getActiveProviders();
    if (!resolvedChat) {
      for (const p of active) {
        const model = p.chatModels?.[0];
        if (model) {
          resolvedChat = { providerId: p.id, key: model.key };
          break;
        }
      }
    }
    if (!resolvedEmbed) {
      for (const p of active) {
        const model = p.embeddingModels?.[0];
        if (model) {
          resolvedEmbed = { providerId: p.id, key: model.key };
          break;
        }
      }
    }
  }

  if (!resolvedChat || !resolvedEmbed) {
    throw new Error('no active chat or embedding model configured');
  }

  const [llm, embedding] = await Promise.all([
    registry.loadChatModel(resolvedChat.providerId, resolvedChat.key),
    registry.loadEmbeddingModel(resolvedEmbed.providerId, resolvedEmbed.key),
  ]);

  return { llm, embedding };
}

export async function executeSearch(
  input: ExecuteSearchInput,
): Promise<ExecuteSearchOutput> {
  const format: SearchResponseFormat = input.responseFormat || 'full';
  const wantDigest = input.format === 'brief';
  const mode = input.mode || 'balanced';
  const sources: SearchSources[] =
    input.sources && input.sources.length > 0 ? input.sources : ['web'];

  const { llm, embedding } = await resolveDefaultModels(
    input.chatModel,
    input.embeddingModel,
  );

  const session = SessionManager.createSession();
  const agent = new APISearchAgent();
  let settleDigest: ((digest: string | null) => void) | undefined;
  const digestSettled = wantDigest
    ? new Promise<string | null>((resolve) => {
        settleDigest = resolve;
      })
    : null;
  let settled = false;
  let unranked: { reranked: false; reason: RerankReason } | undefined;
  const onDigestSettled = (digest: string | null) => {
    if (settled) return;
    settled = true;
    settleDigest?.(digest);
  };

  const result = await new Promise<{ message: string; rawSources: RawSearchSource[] }>(
    (resolve, reject) => {
      let message = '';
      let rawSources: RawSearchSource[] = [];

      session.subscribe((event: string, data: Record<string, unknown>) => {
        if (event === 'data') {
          if (data.type === 'response') {
            message += data.data;
          } else if (data.type === 'searchResults') {
            rawSources = (Array.isArray(data.data) ? data.data : []) as RawSearchSource[];
          }
        } else if (event === 'end') {
          resolve({ message, rawSources });
        } else if (event === 'error') {
          reject(
            new Error(
              typeof data?.data === 'string' ? data.data : 'search failed',
            ),
          );
        }
      });

      agent.searchAsync(session, {
        chatHistory: input.history || [],
        config: {
          llm,
          embedding,
          sources,
          mode,
          fileIds: [],
          systemInstructions: input.systemInstructions || '',
          ragActor: input.ragActor,
          ragCollection: input.ragCollection,
          disableTimeouts: input.disableTimeouts,
          maxDurationSeconds: input.maxDurationSeconds,
          domains: input.domains,
          onRerankSkipped: (reason) => {
            unranked = { reranked: false, reason };
          },
          ...(wantDigest ? { onDigestSettled } : {}),
        },
        followUp: input.query,
        chatId: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
      });
    },
  );

  let savedDocumentId: string | undefined;
  if (input.saveToCollection && input.ragActor && result.message.trim()) {
    const saved = await ingestReport(
      {
        collectionId: input.saveToCollection,
        title: input.query.slice(0, 140),
        query: input.query,
        markdown: result.message,
        citations: result.rawSources
          .filter((s): s is RawSearchSource & { metadata: { url: string } } =>
            Boolean(s?.metadata?.url),
          )
          .map((s) => ({
            title: String(s.metadata.title || s.metadata.url),
            url: String(s.metadata.url),
          })),
      },
      input.ragActor,
    );
    savedDocumentId = saved.document.id;
  }

  if (input.format) {
    const citations = (result.rawSources || [])
      .filter((s): s is RawSearchSource & { metadata: { url: string } } =>
        Boolean(s?.metadata?.url),
      )
      .map((s) => ({
        title: String(s.metadata.title || s.metadata.url).slice(0, 160),
        url: String(s.metadata.url),
      }));
    if (!wantDigest) {
      return {
        message: result.message,
        citations,
        ...(savedDocumentId ? { savedDocumentId } : {}),
        ...unranked,
      };
    }
    let digest: string | null = null;
    if (result.message.trim()) {
      try {
        digest = await digestSettled;
      } catch {
        digest = null;
      }
    }
    if (digest) {
      return {
        message: digest,
        citations,
        ...(savedDocumentId ? { savedDocumentId } : {}),
        ...unranked,
      };
    }
    return {
      message: fallbackAgenticDigest(result.message),
      citations,
      digestFallback: true,
      ...(savedDocumentId ? { savedDocumentId } : {}),
      ...unranked,
    };
  }

  const formattedSources = formatSearchSources(result.rawSources, format);
  if (format === 'metadata-only') {
    return {
      sources: formattedSources,
      ...(savedDocumentId ? { savedDocumentId } : {}),
      ...unranked,
    };
  }

  return {
    message: result.message,
    sources: formattedSources,
    ...(savedDocumentId ? { savedDocumentId } : {}),
    ...unranked,
  };
}

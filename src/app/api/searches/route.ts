import { ModelWithProvider } from '@/lib/models/types';
import SessionManager from '@/lib/session';
import { ChatTurnMessage, Chunk } from '@/lib/types';
import { SearchSources } from '@/lib/agents/search/types';
import APISearchAgent from '@/lib/agents/search/api';
import { hasScopes, requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { enforceCsrf } from '@/lib/auth/session';
import {
  formatSearchSources,
  resolveDefaultModels,
  SearchResponseFormat,
} from '@/lib/search/executeSearch';
import type { RerankReason } from '@/lib/models/reranker';
import { fallbackAgenticDigest } from '@/lib/agents/search/digest';
import { apiError, json, publicError } from '@agent-fabric/core/ops';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { createNdjsonResponse } from '@/lib/utils/stream';

interface ChatRequestBody {
  optimizationMode?:
    | 'auto'
    | 'fast'
    | 'speed'
    | 'balanced'
    | 'quality'
    | 'deep';
  sources?: SearchSources[];
  chatModel?: ModelWithProvider;
  embeddingModel?: ModelWithProvider;
  query: string;
  history?: Array<[string, string]>;
  stream?: boolean;
  systemInstructions?: string;
  responseFormat?: SearchResponseFormat;
  format?: 'brief' | 'full';
  collection?: string;
  saveToCollection?: string;
  disableTimeouts?: boolean;
  maxDurationSeconds?: number;
}

export const POST = async (req: Request) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:search:read']);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<ChatRequestBody>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;

    if (!body.query || typeof body.query !== 'string') {
      return apiError(400, 'invalid_request', 'query required');
    }

    if (
      body.saveToCollection &&
      auth.apiKey &&
      !hasScopes(auth.apiKey.scopes, ['rsch:rag:write']).ok
    ) {
      return apiError(
        403,
        'forbidden',
        'forbidden: requires "rsch:rag:write" scope for saveToCollection',
      );
    }

    if (
      body.format !== undefined &&
      body.format !== 'brief' &&
      body.format !== 'full'
    ) {
      return apiError(
        400,
        'invalid_request',
        "format must be 'brief' or 'full'",
      );
    }

    if (body.stream && body.format === 'brief') {
      return apiError(
        400,
        'invalid_request',
        "format 'brief' is not supported with stream: true",
      );
    }

    const sources: SearchSources[] =
      Array.isArray(body.sources) && body.sources.length > 0
        ? body.sources
        : ['web'];
    const mode = body.optimizationMode || 'fast';
    const streamEnabled = Boolean(body.stream);
    const responseFormat: SearchResponseFormat =
      body.responseFormat === 'metadata-only' ||
      body.responseFormat === 'summary-only'
        ? body.responseFormat
        : 'full';
    const wantBrief = body.format === 'brief';
    const wantFull = body.format === 'full';

    const { llm, embedding } = await resolveDefaultModels(
      body.chatModel,
      body.embeddingModel,
    );

    const history: ChatTurnMessage[] = (body.history || []).map((msg) => {
      return msg[0] === 'human'
        ? { role: 'user', content: msg[1] }
        : { role: 'assistant', content: msg[1] };
    });

    const session = SessionManager.createSession();
    const agent = new APISearchAgent();

    let settleDigest: ((digest: string | null) => void) | undefined;
    const digestSettled =
      wantBrief && !streamEnabled
        ? new Promise<string | null>((resolve) => {
            settleDigest = resolve;
          })
        : null;
    let digestSettledOnce = false;
    const onDigestSettled = (digest: string | null) => {
      if (digestSettledOnce) return;
      digestSettledOnce = true;
      settleDigest?.(digest);
    };

    let unranked: { reranked: false; reason: RerankReason } | undefined;

    agent.searchAsync(session, {
      chatHistory: history,
      config: {
        embedding,
        llm,
        sources,
        mode,
        fileIds: [],
        systemInstructions: body.systemInstructions || '',
        ragActor: auth.actor,
        ragCollection: body.collection,
        disableTimeouts: Boolean(body.disableTimeouts),
        maxDurationSeconds: body.maxDurationSeconds,
        onRerankSkipped: (reason) => {
          unranked = { reranked: false, reason };
        },
        ...(digestSettled ? { onDigestSettled } : {}),
      },
      followUp: body.query,
      chatId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
    });

    if (!streamEnabled) {
      return new Promise<Response>((resolve) => {
        let message = '';
        let rawSources: Chunk[] = [];
        let responded = false;

        const respond = async (payloadStatus: number, body: unknown) => {
          if (responded) return;
          responded = true;
          resolve(json(body, payloadStatus));
        };

        session.subscribe(async (event: string, data: { type?: string; data?: unknown }) => {
          if (event === 'data') {
            if (data.type === 'response') {
              message += data.data as string;
            } else if (data.type === 'searchResults') {
              rawSources = (data.data as Chunk[]) || [];
            }
          }

          if (event === 'end') {
            if (wantBrief) {
              const citations = (rawSources || [])
                .filter((s) => s?.metadata?.url)
                .map((s) => ({
                  title: String(s.metadata.title || s.metadata.url).slice(
                    0,
                    160,
                  ),
                  url: String(s.metadata.url),
                }));
              let digest: string | null = null;
              if (message.trim() && digestSettled) {
                try {
                  digest = await digestSettled;
                } catch {
                  digest = null;
                }
              }
              await respond(200, {
                message: digest || fallbackAgenticDigest(message),
                citations,
                ...(digest ? {} : { digestFallback: true }),
                ...unranked,
              });
              return;
            }
            if (wantFull) {
              const citations = (rawSources || [])
                .filter((s) => s?.metadata?.url)
                .map((s) => ({
                  title: String(s.metadata.title || s.metadata.url).slice(
                    0,
                    160,
                  ),
                  url: String(s.metadata.url),
                }));
              await respond(200, { message, citations, ...unranked });
              return;
            }
            const formatted =
              responseFormat === 'full'
                ? rawSources
                : formatSearchSources(rawSources, responseFormat);
            if (responseFormat === 'metadata-only') {
              await respond(200, { sources: formatted, ...unranked });
            } else {
              await respond(200, { message, sources: formatted, ...unranked });
            }
          }

          if (event === 'error') {
            if (!responded) {
              responded = true;
              resolve(apiError(500, 'internal_error', 'Search failed'));
            }
          }
        });
      });
    }

    return createNdjsonResponse(
      (stream) => {
        stream.send({
          type: 'init',
          data: 'Stream connected',
        });

        const unsubscribe = session.subscribe(
          (event: string, data: { type?: string; data?: unknown }) => {
            if (stream.closed) return;
            if (event === 'data') {
              try {
                if (
                  data.type === 'response' &&
                  responseFormat !== 'metadata-only'
                ) {
                  stream.send({
                    type: 'response',
                    data: data.data,
                  });
                } else if (data.type === 'searchResults') {
                  const payload =
                    responseFormat === 'full'
                      ? data.data
                      : formatSearchSources(data.data as Chunk[], responseFormat);
                  stream.send({
                    type: 'sources',
                    data: payload,
                  });
                }
              } catch (error) {
                stream.error(error);
              }
            } else if (event === 'end') {
              stream.send({ type: 'done', ...unranked });
              stream.close();
            } else if (event === 'error') {
              stream.send({
                type: 'error',
                data: data?.data || 'search failed',
              });
              stream.close();
            }
          },
        );

        return () => {
          unsubscribe();
          session.removeAllListeners();
        };
      },
      {
        signal: req.signal,
        headers: { 'Content-Type': 'text/event-stream' },
      },
    );
  } catch (err: unknown) {
    return publicError(err, { logMessage: 'Error in getting search results' });
  }
};

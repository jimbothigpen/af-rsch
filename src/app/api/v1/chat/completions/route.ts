import crypto from 'node:crypto';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import {
  resolveDefaultModels,
  resolveVirtualModel,
} from '@/lib/search/executeSearch';
import { fallbackAgenticDigest } from '@/lib/agents/search/digest';
import { ChatTurnMessage } from '@/lib/types';
import { SearchSources } from '@/lib/agents/search/types';
import SessionManager from '@/lib/session';
import APISearchAgent from '@/lib/agents/search/api';
import { withTelemetrySpan } from '@/lib/telemetry/otel';

export const dynamic = 'force-dynamic';

type OpenAIMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<{ type?: string; text?: string }>;
};

function extractText(content: OpenAIMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

function formatCitationsFooter(rawSources: any[]): string {
  const list = (Array.isArray(rawSources) ? rawSources : []).filter(
    (s) => s?.metadata?.url,
  );
  if (list.length === 0) return '';
  const lines = list.map(
    (s, idx) =>
      `[${idx + 1}] ${s.metadata.title || s.metadata.url} (${s.metadata.url})`,
  );
  return `\n\nSources:\n${lines.join('\n')}`;
}

export async function POST(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['openai']);
  if (!auth.ok) return auth.response;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return Response.json(
      { error: { message: 'invalid json', type: 'invalid_request_error' } },
      { status: 400 },
    );
  }

  const messages: OpenAIMessage[] = Array.isArray(body?.messages)
    ? body.messages
    : [];
  if (messages.length === 0) {
    return Response.json(
      {
        error: { message: 'messages required', type: 'invalid_request_error' },
      },
      { status: 400 },
    );
  }

  if (
    body?.format !== undefined &&
    body.format !== 'brief' &&
    body.format !== 'full'
  ) {
    return Response.json(
      {
        error: {
          message: "format must be 'brief' or 'full'",
          type: 'invalid_request_error',
        },
      },
      { status: 400 },
    );
  }

  if (body?.stream && body.format === 'brief') {
    return Response.json(
      {
        error: {
          message: "format 'brief' is not supported with stream: true",
          type: 'invalid_request_error',
        },
      },
      { status: 400 },
    );
  }

  const systemParts: string[] = [];
  const turns: ChatTurnMessage[] = [];
  for (const msg of messages) {
    const text = extractText(msg.content).trim();
    if (!text) continue;
    if (msg.role === 'system') {
      systemParts.push(text);
    } else if (msg.role === 'user' || msg.role === 'assistant') {
      turns.push({ role: msg.role, content: text });
    }
  }

  const lastUserIdx = [...turns].reverse().findIndex((t) => t.role === 'user');
  if (lastUserIdx === -1) {
    return Response.json(
      {
        error: {
          message: 'user message required',
          type: 'invalid_request_error',
        },
      },
      { status: 400 },
    );
  }
  const actualIdx = turns.length - 1 - lastUserIdx;
  const followUp = turns[actualIdx].content;
  const history = turns.slice(0, actualIdx);

  const modelName =
    typeof body.model === 'string' && body.model.trim()
      ? body.model.trim()
      : 'af-rsch-balanced';
  const resolved = resolveVirtualModel(modelName);
  const sources: SearchSources[] =
    Array.isArray(body.sources) && body.sources.length > 0
      ? body.sources
      : resolved.sources;
  const streamRequested = Boolean(body.stream);
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);

  let llm: any;
  let embedding: any;
  try {
    const loaded = await resolveDefaultModels();
    llm = loaded.llm;
    embedding = loaded.embedding;
  } catch (err: any) {
    return Response.json(
      {
        error: {
          message: err?.message || 'no active models configured',
          type: 'server_error',
        },
      },
      { status: 503 },
    );
  }

  const session = SessionManager.createSession();
  const agent = new APISearchAgent();

  const wantBrief = body.format === 'brief';
  let settleDigest: ((digest: string | null) => void) | undefined;
  const digestSettled = wantBrief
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

  const runSearch = () =>
    agent.searchAsync(session, {
      chatHistory: history,
      followUp,
      chatId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      config: {
        llm,
        embedding,
        sources,
        mode: resolved.mode,
        fileIds: [],
        systemInstructions: systemParts.join('\n\n'),
        ragActor: auth.actor,
        ragCollection: resolved.ragCollection,
        ...(digestSettled ? { onDigestSettled } : {}),
      },
    });

  if (!streamRequested) {
    return withTelemetrySpan(
      'openai.chat.completions',
      {
        'af-rsch.model': modelName,
        'af-rsch.mode': resolved.mode,
        stream: false,
      },
      async () => {
        const result = await new Promise<{
          content: string;
          sources: any[];
        }>((resolve, reject) => {
          let content = '';
          let foundSources: any[] = [];
          session.subscribe((event: string, data: Record<string, any>) => {
            if (event === 'data') {
              if (data.type === 'response') content += data.data;
              if (data.type === 'searchResults') foundSources = data.data || [];
            } else if (event === 'end') {
              resolve({ content, sources: foundSources });
            } else if (event === 'error') {
              reject(new Error(data?.data || 'search failed'));
            }
          });
          runSearch();
        });

        let fullText: string;
        if (wantBrief) {
          let digest: string | null = null;
          if (result.content.trim()) {
            try {
              digest = await digestSettled;
            } catch {
              digest = null;
            }
          }
          fullText = digest || fallbackAgenticDigest(result.content);
        } else {
          fullText = `${result.content}${formatCitationsFooter(result.sources)}`;
        }
        return Response.json({
          id: completionId,
          object: 'chat.completion',
          created,
          model: modelName,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: fullText,
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: Math.ceil(followUp.length / 4),
            completion_tokens: Math.ceil(fullText.length / 4),
            total_tokens: Math.ceil((followUp.length + fullText.length) / 4),
          },
          sources: result.sources.map((s) => ({
            title: s?.metadata?.title || s?.metadata?.url || '',
            url: s?.metadata?.url || '',
          })),
        });
      },
    ).catch((err: any) =>
      Response.json(
        {
          error: {
            message: err?.message || 'search failed',
            type: 'server_error',
          },
        },
        { status: 500 },
      ),
    );
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let foundSources: any[] = [];
      let sentRole = false;

      const sendChunk = (
        delta: Record<string, any>,
        finishReason: string | null = null,
      ) => {
        const payload = {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: modelName,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        };
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
        );
      };

      session.subscribe((event: string, data: Record<string, any>) => {
        try {
          if (event === 'data') {
            if (data.type === 'searchResults') {
              foundSources = data.data || [];
            } else if (data.type === 'response' && data.data) {
              if (!sentRole) {
                sentRole = true;
                sendChunk({ role: 'assistant', content: data.data });
              } else {
                sendChunk({ content: data.data });
              }
            }
          } else if (event === 'end') {
            const footer = formatCitationsFooter(foundSources);
            if (footer) {
              sendChunk({ content: footer });
            }
            sendChunk({}, 'stop');
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          } else if (event === 'error') {
            sendChunk(
              { content: `\n[Error: ${data?.data || 'search failed'}]` },
              'stop',
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          }
        } catch {
          try {
            controller.close();
          } catch {}
        }
      });

      runSearch();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}

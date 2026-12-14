import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import {
  getModelRolesConfig,
  ModelRoleName,
  resolveGatewayEndpoint,
  RoleTarget,
} from '@/lib/models/roles';
import { rerankDocuments } from '@/lib/models/reranker';
import { scrubPii } from '@/lib/models/piiGuard';
import { synthesizeSpeech } from '@/lib/models/specialists';
import { safeFetchService } from '@/lib/utils/urlSecurity';

export const dynamic = 'force-dynamic';

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<{
    role: ModelRoleName;
    targets?: RoleTarget[];
  }>(req);
  if (!parsed.ok) return parsed.response;

  const start = Date.now();
  try {
    const body = parsed.data;
    const role = body.role;
    const slot = getModelRolesConfig()[role];
    const targets =
      body.targets && body.targets.length > 0
        ? body.targets
        : slot?.targets || [];

    if (targets.length === 0) {
      return NextResponse.json(
        { ok: false, error: 'No target model configured for this role.' },
        { status: 200 },
      );
    }

    if (role === 'reranker') {
      const res = await rerankDocuments(
        'test query',
        ['relevant doc', 'other doc', 'third candidate', 'fourth candidate'],
        1,
      );
      return NextResponse.json({
        ok: Boolean(res && res.length > 0),
        latencyMs: Date.now() - start,
        ...(res
          ? {}
          : { error: 'Reranker returned no results (failed open).' }),
      });
    }

    if (role === 'piiGuard') {
      const res = await scrubPii('Contact alice@example.com for details');
      return NextResponse.json({
        ok: !res.degraded,
        latencyMs: Date.now() - start,
        redacted: res.redacted,
        ...(res.degraded
          ? { error: 'PII guard unavailable (failed open).' }
          : {}),
      });
    }

    if (role === 'tts') {
      const res = await synthesizeSpeech('Test.');
      return NextResponse.json({
        ok: Boolean(res),
        latencyMs: Date.now() - start,
        ...(res ? { bytes: res.audio.length } : { error: 'TTS unavailable.' }),
      });
    }

    const endpoint = resolveGatewayEndpoint(targets[0], 10000);
    if (!endpoint) {
      return NextResponse.json({
        ok: false,
        latencyMs: Date.now() - start,
        error: 'No OpenAI-compatible gateway URL configured.',
      });
    }

    if (role === 'embedding') {
      const res = await safeFetchService(`${endpoint.baseURL}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...endpoint.headers,
        },
        body: JSON.stringify({ model: endpoint.modelKey, input: 'ping' }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        return NextResponse.json({
          ok: false,
          latencyMs: Date.now() - start,
          error: `HTTP ${res.status}`,
        });
      }
      const data = await res.json();
      const dims = data?.data?.[0]?.embedding?.length ?? 0;
      return NextResponse.json({
        ok: dims > 0,
        latencyMs: Date.now() - start,
        dimensions: dims,
      });
    }

    if (role === 'stt' || role === 'audioUnderstanding') {
      // Verify model visibility via /models for audio endpoints
      const res = await safeFetchService(`${endpoint.baseURL}/models`, {
        headers: endpoint.headers,
        signal: AbortSignal.timeout(8000),
      });
      return NextResponse.json({
        ok: res.ok,
        latencyMs: Date.now() - start,
        ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
      });
    }

    if (role === 'classifier') {
      try {
        const s1 = await safeFetchService(`${endpoint.baseURL}/systemone`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...endpoint.headers,
          },
          body: JSON.stringify({
            model: endpoint.modelKey,
            state: 'User query: What is the latest Linux kernel LTS release?',
            questions: {
              skipSearch: {
                type: 'noul',
                instructions:
                  'Can this query be answered reliably without web search?',
              },
            },
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (s1.ok) {
          const data = await s1.json();
          if (data?.answers) {
            return NextResponse.json({
              ok: true,
              mode: 'systemone',
              latencyMs: Date.now() - start,
            });
          }
        }
      } catch {
        // Fall through to standard chat completions ping
      }
    }

    // Standard chat completion ping for core LLM & OCR roles
    const res = await safeFetchService(`${endpoint.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...endpoint.headers,
      },
      body: JSON.stringify({
        model: endpoint.modelKey,
        max_tokens: 8,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
      }),
      signal: AbortSignal.timeout(15000),
    });
    return NextResponse.json({
      ok: res.ok,
      latencyMs: Date.now() - start,
      ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      },
      { status: 200 },
    );
  }
};

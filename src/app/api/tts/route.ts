import { NextRequest, NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { enforceCsrf } from '@/lib/auth/session';
import { synthesizeSpeech } from '@/lib/models/specialists';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export const dynamic = 'force-dynamic';

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<{ text?: string; voice?: string }>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    if (!body.text || !body.text.trim()) {
      return NextResponse.json({ error: 'missing_text' }, { status: 400 });
    }

    const result = await synthesizeSpeech(body.text, body.voice);
    if (!result) {
      return NextResponse.json(
        { error: 'tts_unavailable', fallback: 'browser' },
        { status: 503 },
      );
    }

    return new Response(new Uint8Array(result.audio), {
      status: 200,
      headers: {
        'Content-Type': result.contentType,
        'Cache-Control': 'no-store',
        'X-TTS-Model': result.model,
      },
    });
  } catch (err) {
    console.error('TTS endpoint error:', err);
    return NextResponse.json(
      { error: 'tts_failed', fallback: 'browser' },
      { status: 500 },
    );
  }
};

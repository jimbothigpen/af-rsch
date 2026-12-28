import { apiError } from '@agent-fabric/core/ops';
import { NextRequest } from 'next/server';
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
      return apiError(400, 'missing_text', 'Text is required');
    }

    const result = await synthesizeSpeech(body.text, body.voice);
    if (!result) {
      return apiError(
        503,
        'tts_unavailable',
        'Text-to-speech is unavailable',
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
    return apiError(500, 'tts_failed', 'Text-to-speech failed');
  }
};

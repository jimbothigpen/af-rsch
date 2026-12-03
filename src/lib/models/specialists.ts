import {
  circuitKey,
  createHttpStatusError,
  getModelRolesConfig,
  isCircuitOpen,
  prioritizeByLlamaSlotAvailability,
  recordTargetFailure,
  recordTargetSuccess,
  resolveGatewayEndpoint,
  RoleTarget,
} from './roles';

async function orderedCandidates(role: string, targets: RoleTarget[]): Promise<RoleTarget[]> {
  const healthy = targets.filter((t) => !isCircuitOpen(circuitKey(role, t)));
  return prioritizeByLlamaSlotAvailability(
    healthy.length > 0 ? healthy : targets,
    (t) => resolveGatewayEndpoint(t, 30000),
  );
}

/**
 * Extracts text from an image buffer via the configured `ocr` role (OpenAI-compatible
 * vision chat completions). Fails open (returns null) if disabled or unavailable.
 */
export async function extractTextWithOcr(
  buffer: Buffer,
  mimeType: string,
): Promise<string | null> {
  const slot = getModelRolesConfig().ocr;
  if (!slot.enabled || slot.targets.length === 0) {
    return null;
  }

  const dataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`;

  for (const target of await orderedCandidates('ocr', slot.targets)) {
    const cKey = circuitKey('ocr', target);
    const endpoint = resolveGatewayEndpoint(target, 30000);
    if (!endpoint) continue;

    try {
      const res = await fetch(`${endpoint.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...endpoint.headers,
        },
        body: JSON.stringify({
          model: endpoint.modelKey,
          temperature: 0,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: 'Extract all visible text, tables, and structured information from this image verbatim in clean Markdown. Output only the extracted text.',
                },
                {
                  type: 'image_url',
                  image_url: { url: dataUrl },
                },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(endpoint.timeoutMs),
      });

      if (!res.ok) {
        throw createHttpStatusError(res);
      }

      const payload = await res.json();
      const text = payload?.choices?.[0]?.message?.content;
      if (typeof text === 'string' && text.trim()) {
        recordTargetSuccess(cKey);
        return text.trim();
      }
      throw new Error('Empty OCR response');
    } catch (err) {
      recordTargetFailure(cKey, err);
      console.warn(
        `OCR target "${target.modelKey}" failed (fail-open):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return null;
}

/**
 * Transcribes audio via the `stt` role (`/audio/transcriptions`), falling back
 * to `audioUnderstanding` if configured. Fails open (returns null) if unavailable.
 */
export async function transcribeAudio(
  buffer: Buffer,
  filename: string,
  mimeType: string,
): Promise<{ text: string; model: string } | null> {
  const roles = getModelRolesConfig();
  const candidates: { role: string; target: RoleTarget }[] = [];

  if (roles.stt.enabled) {
    for (const t of await orderedCandidates('stt', roles.stt.targets)) {
      candidates.push({ role: 'stt', target: t });
    }
  }
  if (roles.audioUnderstanding.enabled) {
    for (const t of await orderedCandidates(
      'audioUnderstanding',
      roles.audioUnderstanding.targets,
    )) {
      candidates.push({ role: 'audioUnderstanding', target: t });
    }
  }

  for (const { role, target } of candidates) {
    const cKey = circuitKey(role, target);
    const endpoint = resolveGatewayEndpoint(target, 45000);
    if (!endpoint) continue;

    try {
      const form = new FormData();
      const blob = new Blob([new Uint8Array(buffer)], {
        type: mimeType || 'audio/mpeg',
      });
      form.append('file', blob, filename || 'audio.webm');
      form.append('model', endpoint.modelKey);

      const res = await fetch(`${endpoint.baseURL}/audio/transcriptions`, {
        method: 'POST',
        headers: endpoint.headers,
        body: form,
        signal: AbortSignal.timeout(endpoint.timeoutMs),
      });

      if (!res.ok) {
        throw createHttpStatusError(res);
      }

      const payload = await res.json();
      const text = payload?.text;
      if (typeof text === 'string' && text.trim()) {
        recordTargetSuccess(cKey);
        return { text: text.trim(), model: endpoint.modelKey };
      }
      throw new Error('Empty transcription response');
    } catch (err) {
      recordTargetFailure(cKey, err);
      console.warn(
        `STT target "${target.modelKey}" failed (fail-open):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return null;
}

function sanitizeSpeechText(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[(\d+)\]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`#>~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4096);
}

/**
 * Synthesizes speech via the `tts` role (`/audio/speech`).
 * Defaults to `response_format: 'wav'` (universally supported by OpenAI TTS,
 * Qwen3-TTS, llama.cpp, Kokoro, Piper, and browser audio playback) with
 * automatic retry to `'mp3'` if an upstream backend rejects `'wav'`.
 * Fails open (returns null) so callers fall back to browser Web Speech.
 */
export async function synthesizeSpeech(
  text: string,
  voice = 'alloy',
): Promise<{ audio: Buffer; contentType: string; model: string } | null> {
  const slot = getModelRolesConfig().tts;
  const cleaned = sanitizeSpeechText(text);
  if (!slot.enabled || slot.targets.length === 0 || !cleaned) {
    return null;
  }

  for (const target of await orderedCandidates('tts', slot.targets)) {
    const cKey = circuitKey('tts', target);
    const endpoint = resolveGatewayEndpoint(target, 60000);
    if (!endpoint) continue;

    try {
      const requestSpeech = (format: 'wav' | 'mp3') =>
        fetch(`${endpoint.baseURL}/audio/speech`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...endpoint.headers,
          },
          body: JSON.stringify({
            model: endpoint.modelKey,
            input: cleaned,
            voice,
            response_format: format,
          }),
          signal: AbortSignal.timeout(endpoint.timeoutMs),
        });

      let format: 'wav' | 'mp3' = 'wav';
      let res = await requestSpeech(format);

      if (!res.ok && (res.status === 400 || res.status === 422)) {
        const errBody = await res.text().catch(() => '');
        if (/mp3|mpeg|response_format|format/i.test(errBody)) {
          format = 'mp3';
          res = await requestSpeech(format);
        } else {
          throw new Error(
            `HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`,
          );
        }
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(
          `HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`,
        );
      }

      const arr = await res.arrayBuffer();
      const contentType =
        res.headers.get('content-type') ||
        (format === 'wav' ? 'audio/wav' : 'audio/mpeg');
      recordTargetSuccess(cKey);
      return {
        audio: Buffer.from(arr),
        contentType,
        model: endpoint.modelKey,
      };
    } catch (err) {
      recordTargetFailure(cKey, err);
      console.warn(
        `TTS target "${target.modelKey}" failed (fail-open):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return null;
}

import {
  circuitKey,
  getModelRolesConfig,
  isCircuitOpen,
  recordTargetFailure,
  recordTargetSuccess,
  resolveGatewayEndpoint,
  RoleTarget,
} from './roles';

function orderedCandidates(role: string, targets: RoleTarget[]): RoleTarget[] {
  const healthy = targets.filter((t) => !isCircuitOpen(circuitKey(role, t)));
  return healthy.length > 0 ? healthy : targets;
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

  for (const target of orderedCandidates('ocr', slot.targets)) {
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
        throw new Error(`HTTP ${res.status}`);
      }

      const payload = await res.json();
      const text = payload?.choices?.[0]?.message?.content;
      if (typeof text === 'string' && text.trim()) {
        recordTargetSuccess(cKey);
        return text.trim();
      }
      throw new Error('Empty OCR response');
    } catch (err) {
      recordTargetFailure(cKey);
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
    for (const t of orderedCandidates('stt', roles.stt.targets)) {
      candidates.push({ role: 'stt', target: t });
    }
  }
  if (roles.audioUnderstanding.enabled) {
    for (const t of orderedCandidates(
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
        throw new Error(`HTTP ${res.status}`);
      }

      const payload = await res.json();
      const text = payload?.text;
      if (typeof text === 'string' && text.trim()) {
        recordTargetSuccess(cKey);
        return { text: text.trim(), model: endpoint.modelKey };
      }
      throw new Error('Empty transcription response');
    } catch (err) {
      recordTargetFailure(cKey);
      console.warn(
        `STT target "${target.modelKey}" failed (fail-open):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return null;
}

/**
 * Synthesizes speech via the `tts` role (`/audio/speech`).
 * Fails open (returns null) so callers fall back to browser Web Speech.
 */
export async function synthesizeSpeech(
  text: string,
  voice = 'alloy',
): Promise<{ audio: Buffer; contentType: string; model: string } | null> {
  const slot = getModelRolesConfig().tts;
  if (!slot.enabled || slot.targets.length === 0 || !text.trim()) {
    return null;
  }

  for (const target of orderedCandidates('tts', slot.targets)) {
    const cKey = circuitKey('tts', target);
    const endpoint = resolveGatewayEndpoint(target, 30000);
    if (!endpoint) continue;

    try {
      const res = await fetch(`${endpoint.baseURL}/audio/speech`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...endpoint.headers,
        },
        body: JSON.stringify({
          model: endpoint.modelKey,
          input: text.slice(0, 4096),
          voice,
          response_format: 'mp3',
        }),
        signal: AbortSignal.timeout(endpoint.timeoutMs),
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const arr = await res.arrayBuffer();
      const contentType = res.headers.get('content-type') || 'audio/mpeg';
      recordTargetSuccess(cKey);
      return {
        audio: Buffer.from(arr),
        contentType,
        model: endpoint.modelKey,
      };
    } catch (err) {
      recordTargetFailure(cKey);
      console.warn(
        `TTS target "${target.modelKey}" failed (fail-open):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return null;
}

import {
  extractTextWithOcr as coreExtractTextWithOcr,
  sanitizeSpeechText,
  synthesizeSpeech as coreSynthesizeSpeech,
  transcribeAudio as coreTranscribeAudio,
  type SpeechSynthesisResult,
  type SpeechTranscriptionResult,
} from '@agent-fabric/models/specialists';
import { modelSlotRunner } from './roles';

export type { SpeechSynthesisResult, SpeechTranscriptionResult };
export { sanitizeSpeechText };

/**
 * Extracts text from an image buffer via the configured `ocr` role (OpenAI-compatible
 * vision chat completions). Fails open (returns null) if disabled or unavailable.
 */
export function extractTextWithOcr(
  buffer: Buffer,
  mimeType: string,
): Promise<string | null> {
  return coreExtractTextWithOcr(buffer, mimeType, modelSlotRunner);
}

/**
 * Transcribes audio via the `stt` role (`/audio/transcriptions`), falling back
 * to `audioUnderstanding` if configured. Fails open (returns null) if unavailable.
 */
export function transcribeAudio(
  buffer: Buffer,
  filename: string,
  mimeType: string,
): Promise<SpeechTranscriptionResult | null> {
  return coreTranscribeAudio(buffer, filename, mimeType, modelSlotRunner);
}

/**
 * Synthesizes speech via the `tts` role (`/audio/speech`).
 * Defaults to `response_format: 'wav'` with automatic retry to `'mp3'` if
 * an upstream backend rejects `'wav'`. Fails open (returns null).
 */
export function synthesizeSpeech(
  text: string,
  voice = 'alloy',
): Promise<SpeechSynthesisResult | null> {
  return coreSynthesizeSpeech(text, voice, modelSlotRunner);
}

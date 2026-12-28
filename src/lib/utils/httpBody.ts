import { getEnvInt } from '../config/env';

/** Default cap for HTML/text/markdown/JSON bodies (5 MiB). */
export const DEFAULT_TEXT_MAX_BYTES = 5 * 1024 * 1024;
/** Default cap for PDF bodies (25 MiB) — PDFs are legitimately larger. */
export const DEFAULT_PDF_MAX_BYTES = 25 * 1024 * 1024;
/** Default cap for search-provider JSON responses (2 MiB). */
export const DEFAULT_JSON_MAX_BYTES = 2 * 1024 * 1024;

export const TRUNCATION_MARKER = (maxBytes: number) =>
  `\n\n[truncated: response exceeded the ${Math.round(maxBytes / (1024 * 1024))} MiB cap]`;

/** Thrown when a body exceeds its cap and cannot be safely truncated. */
export class ResponseTooLargeError extends Error {
  constructor(label: string, maxBytes: number) {
    super(
      `${label} response exceeds the ${Math.round(maxBytes / (1024 * 1024))} MiB cap`,
    );
    this.name = 'ResponseTooLargeError';
  }
}

export function getTextMaxBytes(): number {
  return Math.max(64 * 1024, getEnvInt('AF_RSCH_SCRAPER_MAX_BYTES', DEFAULT_TEXT_MAX_BYTES) ?? DEFAULT_TEXT_MAX_BYTES);
}

export function getPdfMaxBytes(): number {
  return Math.max(
    64 * 1024,
    getEnvInt('AF_RSCH_SCRAPER_MAX_PDF_BYTES', DEFAULT_PDF_MAX_BYTES) ?? DEFAULT_PDF_MAX_BYTES,
  );
}

export function getJsonMaxBytes(): number {
  return Math.max(
    16 * 1024,
    getEnvInt('AF_RSCH_SEARCH_MAX_RESPONSE_BYTES', DEFAULT_JSON_MAX_BYTES) ?? DEFAULT_JSON_MAX_BYTES,
  );
}

/**
 * JSON cap for scraper backends. Separate from the search cap: a scraped page
 * legitimately exceeds a search response, so it defaults to the text cap.
 */
export function getScraperJsonMaxBytes(): number {
  return Math.max(
    64 * 1024,
    getEnvInt('AF_RSCH_SCRAPER_MAX_RESPONSE_BYTES', DEFAULT_TEXT_MAX_BYTES) ??
      DEFAULT_TEXT_MAX_BYTES,
  );
}

/**
 * Rejects a response up front when its declared `Content-Length` already exceeds
 * the cap, so oversized bodies are never buffered.
 */
export function assertDeclaredLength(res: Response, maxBytes: number, label: string) {
  const raw = res.headers.get('content-length');
  if (!raw) return;
  const declared = Number.parseInt(raw, 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ResponseTooLargeError(label, maxBytes);
  }
}

interface CappedRead {
  chunks: Uint8Array[];
  total: number;
  truncated: boolean;
}

async function readStreamCapped(
  res: Response,
  maxBytes: number,
): Promise<CappedRead> {
  const body = res.body;
  if (!body) {
    const buffer = new Uint8Array(await res.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      return {
        chunks: [buffer.subarray(0, maxBytes)],
        total: maxBytes,
        truncated: true,
      };
    }
    return { chunks: [buffer], total: buffer.byteLength, truncated: false };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    if (truncated) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
  return { chunks, total, truncated };
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Reads a text-ish body with a hard byte cap. Oversized bodies are truncated at
 * the cap and get an explicit marker appended.
 */
export async function readTextCapped(
  res: Response,
  maxBytes: number,
  label: string,
): Promise<{ text: string; truncated: boolean }> {
  assertDeclaredLength(res, maxBytes, label);
  const { chunks, total, truncated } = await readStreamCapped(res, maxBytes);
  const text = new TextDecoder().decode(concat(chunks, total));
  return {
    text: truncated ? `${text}${TRUNCATION_MARKER(maxBytes)}` : text,
    truncated,
  };
}

/** Reads a binary body with a hard byte cap; oversized bodies are rejected. */
export async function readBufferCapped(
  res: Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  assertDeclaredLength(res, maxBytes, label);
  const { chunks, total, truncated } = await readStreamCapped(res, maxBytes);
  if (truncated) throw new ResponseTooLargeError(label, maxBytes);
  return Buffer.from(concat(chunks, total));
}

/** Reads and parses JSON with a hard byte cap; oversized bodies are rejected. */
export async function readJsonCapped(
  res: Response,
  maxBytes: number,
  label: string,
): Promise<unknown> {
  assertDeclaredLength(res, maxBytes, label);
  const { chunks, total, truncated } = await readStreamCapped(res, maxBytes);
  if (truncated) throw new ResponseTooLargeError(label, maxBytes);
  const text = new TextDecoder().decode(concat(chunks, total));
  return JSON.parse(text);
}
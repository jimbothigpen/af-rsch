import { NextResponse } from 'next/server';
import { getEnvInt } from '../config/env';

/** Default maximum multipart upload size (25 MiB). */
export const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export function getMaxUploadBytes(): number {
  const configured = getEnvInt('MAX_UPLOAD_BYTES', DEFAULT_MAX_UPLOAD_BYTES);
  if (configured === undefined || !Number.isFinite(configured) || configured <= 0) {
    return DEFAULT_MAX_UPLOAD_BYTES;
  }
  return configured;
}

export function payloadTooLargeResponse(maxBytes: number): NextResponse {
  return NextResponse.json(
    {
      error: 'payload_too_large',
      message: `Upload exceeds maximum allowed size of ${maxBytes} bytes`,
      maxBytes,
    },
    { status: 413 },
  );
}

/**
 * Rejects a multipart request before buffering when its declared `Content-Length`
 * exceeds `maxBytes`.
 */
export function checkUploadContentLength(
  req: Request,
  maxBytes = getMaxUploadBytes(),
): NextResponse | null {
  const raw = req.headers.get('content-length');
  if (!raw) return null;
  const declared = Number.parseInt(raw, 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return payloadTooLargeResponse(maxBytes);
  }
  return null;
}

/**
 * Streams a multipart request body with a running byte cap, returning `413`
 * `payload_too_large` as soon as received bytes exceed `maxBytes` (even when
 * `Content-Length` is omitted or chunked), then parses `FormData`.
 */
export async function parseMultipartWithLimit(
  req: Request,
  maxBytes = getMaxUploadBytes(),
): Promise<
  { ok: true; formData: FormData } | { ok: false; response: NextResponse }
> {
  const contentLengthRejection = checkUploadContentLength(req, maxBytes);
  if (contentLengthRejection) {
    return { ok: false, response: contentLengthRejection };
  }

  if (!req.body) {
    const formData = await req.formData();
    return { ok: true, formData };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, response: payloadTooLargeResponse(maxBytes) };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const formData = await new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: merged,
  }).formData();

  return { ok: true, formData };
}

/**
 * Rejects a parsed multipart upload when the sum of uploaded file sizes exceeds
 * `maxBytes`.
 */
export function checkUploadedFilesSize(
  files: readonly (File | null | undefined)[],
  maxBytes = getMaxUploadBytes(),
): NextResponse | null {
  let total = 0;
  for (const file of files) {
    if (!file) continue;
    total += file.size;
    if (total > maxBytes) {
      return payloadTooLargeResponse(maxBytes);
    }
  }
  return null;
}

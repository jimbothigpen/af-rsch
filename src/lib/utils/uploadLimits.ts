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

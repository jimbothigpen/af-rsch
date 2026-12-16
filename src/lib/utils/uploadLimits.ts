import { NextResponse } from 'next/server';
import { getEnvInt } from '../config/env';

/** Default maximum multipart upload size (25 MiB). */
export const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Filename-extension allowlist for uploaded research documents, images, and
 * audio. Mirrors `UploadManager.supportedMimeTypes` so a crafted filename
 * (e.g. `.html`, `.svg`, `.exe`) cannot be archived or served later.
 */
export const ALLOWED_UPLOAD_EXTENSIONS: ReadonlySet<string> = new Set([
  'md',
  'markdown',
  'txt',
  'pdf',
  'docx',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'mp3',
  'wav',
  'mp4',
  'm4a',
  'ogg',
  'webm',
]);

/** Declared-MIME allowlist enforced before an upload is processed or archived. */
export const ALLOWED_UPLOAD_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
  'image/png',
  'image/jpeg',
  'image/webp',
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/x-m4a',
  'audio/ogg',
  'audio/webm',
]);

/** Lowercased trailing extension of a filename, or `''` when absent. */
export function getUploadExtension(fileName: string): string {
  const base = String(fileName ?? '').split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot + 1).toLowerCase();
}

/**
 * Validates a single upload against the extension and MIME allowlists. Returns
 * `null` when allowed, otherwise an `Error` with `.code === 'unsupported_file_type'`.
 */
export function validateUploadFileType(file: {
  name: string;
  type: string;
}): Error | null {
  const extension = getUploadExtension(file.name);
  if (!extension || !ALLOWED_UPLOAD_EXTENSIONS.has(extension)) {
    return Object.assign(
      new Error(`File extension ".${extension}" is not allowed`),
      { code: 'unsupported_file_type' },
    );
  }

  const mimeType = String(file.type ?? '').trim().toLowerCase();
  if (!mimeType || !ALLOWED_UPLOAD_MIME_TYPES.has(mimeType)) {
    return Object.assign(
      new Error(`File type "${mimeType || '(none)'}" is not supported`),
      { code: 'unsupported_file_type' },
    );
  }

  return null;
}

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

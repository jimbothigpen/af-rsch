import { NextResponse } from 'next/server';
import {
  BodyTooLargeError,
  InvalidJsonError,
  readJsonWithLimit,
} from '@agent-fabric/core/ops';

export type ParseJsonBodyResult<T> =
  | { ok: true; data: T }
  | { ok: false; response: NextResponse };

export function isJsonContentType(req: Request): boolean {
  const raw = req.headers.get('content-type') ?? '';
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return (
    mediaType === 'application/json' ||
    (mediaType.startsWith('application/') && mediaType.endsWith('+json'))
  );
}

/**
 * Enforces `application/json` (or `application/*+json`) `Content-Type` (`415`)
 * and bounded body reading via `@agent-fabric/core/ops`'s `readJsonWithLimit`
 * (`413` on `BodyTooLargeError`, `400` on `InvalidJsonError`).
 */
export async function parseJsonBody<T = unknown>(
  req: Request,
  maxBytes?: number,
): Promise<ParseJsonBodyResult<T>> {
  if (!isJsonContentType(req)) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: 'unsupported_media_type',
          message: 'Content-Type must be application/json',
        },
        { status: 415 },
      ),
    };
  }

  try {
    const data = await readJsonWithLimit<T>(
      req,
      maxBytes !== undefined ? { maxBytes } : undefined,
    );
    return { ok: true, data };
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: err.code, message: err.message },
          { status: 413 },
        ),
      };
    }
    if (err instanceof InvalidJsonError) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: err.code, message: err.message },
          { status: 400 },
        ),
      };
    }
    throw err;
  }
}

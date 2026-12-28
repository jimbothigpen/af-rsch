import {
  apiError,
  BodyTooLargeError,
  InvalidJsonError,
  isPublicError,
  publicError,
  readJsonWithLimit,
} from '@agent-fabric/core/ops';

export type ParseJsonBodyResult<T> =
  | { ok: true; data: T }
  | { ok: false; response: Response };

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
      response: apiError(
        415,
        'unsupported_media_type',
        'Content-Type must be application/json',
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
        response: apiError(413, err.code, err.message),
      };
    }
    if (err instanceof InvalidJsonError) {
      return {
        ok: false,
        response: apiError(400, err.code, err.message),
      };
    }
    if (isPublicError(err)) {
      return {
        ok: false,
        response: publicError(err),
      };
    }
    throw err;
  }
}

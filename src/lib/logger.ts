import { getEnvOrFile } from '@agent-fabric/core/config';
import { createLogger, resolveVersion, type Logger } from '@agent-fabric/core/ops';

export const logger: Logger = createLogger('af-rsch', {
  level: getEnvOrFile('LOG_LEVEL') || 'info',
  fields: { version: resolveVersion().version },
});

/** A scraper failure reason for the server log, with URLs (and any tokens in them) removed. */
export function scrapeErrorDetail(reason: string | undefined): string {
  return (reason || 'Unknown error').replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '[url]');
}

/**
 * Extracts only safe error metadata (`errorKind` and optional `errorCode`)
 * so driver text, DSNs, and request content are never written to logs.
 */
export function errorFields(err: unknown): {
  errorKind: string;
  errorCode?: string;
} {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return {
      errorKind: err.name || 'Error',
      ...(typeof code === 'string' || typeof code === 'number'
        ? { errorCode: String(code) }
        : {}),
    };
  }
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    const code = (err as { code?: unknown }).code;
    return {
      errorKind: typeof name === 'string' && name ? name : 'object',
      ...(typeof code === 'string' || typeof code === 'number'
        ? { errorCode: String(code) }
        : {}),
    };
  }
  return {
    errorKind: err === null ? 'null' : typeof err,
  };
}

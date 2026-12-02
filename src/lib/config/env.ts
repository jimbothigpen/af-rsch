import fs from 'node:fs';

/**
 * Reads an environment variable or its `<NAME>_FILE` Docker secret counterpart.
 * `<NAME>_FILE` takes precedence when set and readable, falling back to `process.env[name]`.
 */
export function getEnvOrFile(
  name: string,
  fallback?: string,
): string | undefined {
  const filePath = process.env[`${name}_FILE`];
  if (filePath && filePath.trim() !== '') {
    try {
      const content = fs.readFileSync(filePath.trim(), 'utf8').trim();
      if (content !== '') {
        return content;
      }
    } catch (err) {
      console.error(
        `Failed to read secret file for ${name}_FILE at "${filePath}":`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  const direct = process.env[name];
  if (direct !== undefined && direct !== '') {
    return direct;
  }

  return fallback;
}

export function getEnvBool(name: string, fallback = false): boolean {
  const raw = getEnvOrFile(name);
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

export function getEnvInt(
  name: string,
  fallback?: number,
): number | undefined {
  const raw = getEnvOrFile(name);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

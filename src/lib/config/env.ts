import {
getEnvBool as coreGetEnvBool,
getEnvOrFile as coreGetEnvOrFile,
} from '@agent-fabric/core/config';

/**
* Reads an environment variable or its `<NAME>_FILE` Docker secret counterpart.
* `<NAME>_FILE` takes precedence when set and readable, falling back to `process.env[name]`.
*
* Delegates to `@agent-fabric/core/config` while preserving the legacy
* `(name, fallback?)` signature (the core helper has no fallback parameter).
*/
export function getEnvOrFile(
name: string,
fallback?: string,
): string | undefined {
let value: string | undefined;
try {
value = coreGetEnvOrFile(name);
} catch (err) {
console.error(
`Failed to read secret file for ${name}_FILE:`,
err instanceof Error ? err.message : err,
);
const direct = process.env[name];
value = direct !== undefined && direct !== '' ? direct : undefined;
}
if (value === undefined || value === '') return fallback;
return value;
}

export function getEnvBool(name: string, fallback = false): boolean {
return coreGetEnvBool(name, fallback);
}

export function getEnvInt(name: string, fallback: number): number;
export function getEnvInt(name: string, fallback?: number): number | undefined;
export function getEnvInt(
name: string,
fallback?: number,
): number | undefined {
const raw = coreGetEnvOrFile(name);
if (raw === undefined || raw.trim() === '') return fallback;
const parsed = Number.parseInt(raw.trim(), 10);
return Number.isFinite(parsed) ? parsed : fallback;
}

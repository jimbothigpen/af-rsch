import {
getEnvBool as coreGetEnvBool,
getEnvOrFile as coreGetEnvOrFile,
} from '@agent-fabric/core/config';

/**
* `getEnvOrFile` from `@agent-fabric/core/config` with the `(name, fallback?)`
* signature. `<NAME>_FILE` takes precedence over `<NAME>` when set; an
* unreadable file throws, naming the variable. An empty value gives `fallback`.
*/
export function getEnvOrFile(
name: string,
fallback?: string,
): string | undefined {
return coreGetEnvOrFile(name) || fallback;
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

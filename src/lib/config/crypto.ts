import {
decryptSecret as coreDecryptSecret,
encryptSecret as coreEncryptSecret,
hasEncryptionKey,
isEncryptedSecret,
} from '@agent-fabric/core/config';
import { getEnvOrFile } from './env';

export const ENCRYPTED_PREFIX = 'enc:v1:';
export { isEncryptedSecret as isEncryptedValue };

export const REDACTED = '********';

interface KeyOptions {
env?: NodeJS.ProcessEnv;
}

function keyOptions(rawKey?: string): KeyOptions {
return rawKey
? { env: { APP_ENCRYPTION_KEY: rawKey } as unknown as NodeJS.ProcessEnv }
: {};
}

function hasKey(rawKey?: string): boolean {
return rawKey
? rawKey.trim() !== ''
: Boolean(getEnvOrFile('APP_ENCRYPTION_KEY')) && hasEncryptionKey();
}

export function encryptString(plaintext: string, rawKey?: string): string {
if (!plaintext) return plaintext;
if (isEncryptedSecret(plaintext)) return plaintext;
if (!hasKey(rawKey)) return plaintext;
return coreEncryptSecret(plaintext, keyOptions(rawKey));
}

export function decryptString(ciphertext: string, rawKey?: string): string {
if (!ciphertext || !isEncryptedSecret(ciphertext)) return ciphertext;
if (!hasKey(rawKey)) {
console.warn(
'Encrypted config value encountered but APP_ENCRYPTION_KEY is not set.',
);
return ciphertext;
}
return coreDecryptSecret(ciphertext, keyOptions(rawKey));
}

const SECRET_KEY_PATTERN =
/(password|passwd|secret|apikey|api_key|token|private_?key|authorization)/i;

export function encryptSecretsInObject(obj: any, rawKey?: string): any {
if (obj === null || obj === undefined || typeof obj !== 'object') return obj;
if (Array.isArray(obj)) {
return obj.map((item) => encryptSecretsInObject(item, rawKey));
}
const out: Record<string, any> = {};
for (const [k, v] of Object.entries(obj)) {
if (SECRET_KEY_PATTERN.test(k) && typeof v === 'string' && v.length > 0) {
out[k] = encryptString(v, rawKey);
} else if (v && typeof v === 'object') {
out[k] = encryptSecretsInObject(v, rawKey);
} else {
out[k] = v;
}
}
return out;
}

export function decryptSecretsInObject(obj: any, rawKey?: string): any {
if (obj === null || obj === undefined || typeof obj !== 'object') return obj;
if (Array.isArray(obj)) {
return obj.map((item) => decryptSecretsInObject(item, rawKey));
}
const out: Record<string, any> = {};
for (const [k, v] of Object.entries(obj)) {
if (isEncryptedSecret(v)) {
try {
out[k] = decryptString(v, rawKey);
} catch (err) {
console.error(`Failed to decrypt secret field "${k}":`, err);
out[k] = '';
}
} else if (v && typeof v === 'object') {
out[k] = decryptSecretsInObject(v, rawKey);
} else {
out[k] = v;
}
}
return out;
}

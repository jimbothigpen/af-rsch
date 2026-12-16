import {
  ENCRYPTED_PREFIX,
  EncryptionKeyError,
  MIN_ENCRYPTION_KEY_CHARS,
  decryptSecret as coreDecryptSecret,
  encryptSecret as coreEncryptSecret,
  getEncryptionKey,
  getEnvOrFile,
  isEncryptedSecret,
  requireEncryptionKey,
  validateSecret,
  type EncryptionOptions,
} from '@agent-fabric/core/config';
import { isBaoRef } from '@agent-fabric/core/secrets';

export { ENCRYPTED_PREFIX, isBaoRef, isEncryptedSecret as isEncryptedValue };

export const REDACTED = '********';

function keyOptions(rawKey?: string): EncryptionOptions {
  const allowInsecureDevKey =
    process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
  return rawKey
    ? {
        allowInsecureDevKey,
        env: {
          ...process.env,
          APP_ENCRYPTION_KEY: rawKey,
        },
      }
    : { allowInsecureDevKey };
}

export function encryptString(plaintext: string, rawKey?: string): string {
  if (!plaintext) return plaintext;
  if (isEncryptedSecret(plaintext) || isBaoRef(plaintext)) return plaintext;
  const opts = keyOptions(rawKey);
  getEncryptionKey(opts);
  return coreEncryptSecret(plaintext, opts);
}

export function decryptString(ciphertext: string, rawKey?: string): string {
  if (!ciphertext || !isEncryptedSecret(ciphertext) || isBaoRef(ciphertext)) {
    return ciphertext;
  }
  const opts = keyOptions(rawKey);
  getEncryptionKey(opts);
  return coreDecryptSecret(ciphertext, opts);
}

function invalidSecretsError(message: string): Error {
  const err = new Error(message) as Error & { code?: string };
  err.code = 'INVALID_SECRETS';
  return err;
}

function validateSecretStrength(
  name: string,
  value: string | undefined,
): void {
  const result = validateSecret(value, {
    name,
    minLength: MIN_ENCRYPTION_KEY_CHARS,
  });
  if (result.valid) return;
  throw invalidSecretsError(
    result.reason === 'empty'
      ? `${name} is required in production`
      : `${result.message} in production`,
  );
}

/**
 * Validates required production secrets (`AUTH_SESSION_SECRET` and
 * `APP_ENCRYPTION_KEY`) at boot and readiness time. No-op outside production.
 */
export function assertProductionSecrets(
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.NODE_ENV !== 'production') return;

  validateSecretStrength(
    'AUTH_SESSION_SECRET',
    getEnvOrFile('AUTH_SESSION_SECRET', env),
  );
  validateSecretStrength(
    'APP_ENCRYPTION_KEY',
    getEnvOrFile('APP_ENCRYPTION_KEY', env),
  );

  // Plaintext local-admin break-glass password (af-rsch extension). Optional,
  // but when it is set in production it must not be a placeholder or weak value.
  const localAdminPassword = getEnvOrFile('LOCAL_ADMIN_PASSWORD', env)?.trim();
  if (localAdminPassword) {
    validateSecretStrength('LOCAL_ADMIN_PASSWORD', localAdminPassword);
  }

  try {
    requireEncryptionKey(env);
  } catch (err) {
    if (err instanceof EncryptionKeyError) {
      throw invalidSecretsError(err.message);
    }
    throw err;
  }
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

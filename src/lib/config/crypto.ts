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
import {
  createSecretStore,
  isBaoRef,
  resolveOpenBaoConfig,
} from '@agent-fabric/core/secrets';

export { ENCRYPTED_PREFIX, isBaoRef, isEncryptedSecret as isEncryptedValue };

export const REDACTED = '********';

/**
 * Resolver that materializes `bao:` OpenBao references to plaintext secrets.
 * Registered at boot and used by the async decrypt paths. The sync paths
 * (`decryptString`, `decryptSecretsInObject`) always fail closed on `bao:`
 * references regardless of resolver registration, because they cannot await
 * resolution and must never return a raw reference string as plaintext.
 */
export type BaoRefResolver = {
  resolveRef: (ref: string) => Promise<string>;
};

let baoResolver: BaoRefResolver | undefined;

export function registerBaoResolver(resolver: BaoRefResolver): void {
  baoResolver = resolver;
}

export function unregisterBaoResolver(): void {
  baoResolver = undefined;
}

export function hasBaoResolver(): boolean {
  return baoResolver !== undefined;
}

/**
 * Creates the default OpenBao-backed resolver from `@agent-fabric/core` when
 * `OPENBAO_ADDR` is configured. Returns `undefined` when OpenBao is not
 * configured, in which case `bao:` references must not be used.
 */
export function resolveDefaultBaoResolver(): BaoRefResolver | undefined {
  // createSecretStore() refuses to start without a persistent store, so ask
  // for one only when OpenBao is configured.
  return resolveOpenBaoConfig()
    ? createSecretStore({ backend: 'openbao' })
    : undefined;
}

export class UnresolvedBaoRefError extends Error {
  readonly code = 'UNRESOLVED_BAO_REF';

  constructor(ref: string) {
    super(
      `Unresolved OpenBao secret reference detected in encrypted config and no resolver is registered: refusing to treat the reference as a plaintext secret (reference: ${redactBaoRefForLogging(ref)}). Register a resolver via registerBaoResolver() (e.g. resolveDefaultBaoResolver()) or configure OPENBAO_ADDR.`,
    );
    this.name = 'UnresolvedBaoRefError';
  }
}

function redactBaoRefForLogging(ref: string): string {
  return isBaoRef(ref) ? `${ref.slice(0, 10)}…` : '<invalid>';
}

function failClosedOnBaoRef(ciphertext: string): void {
  if (!isBaoRef(ciphertext)) return;
  // Sync paths must always fail closed: a `bao:` reference is a vault pointer,
  // never plaintext, regardless of whether an async resolver is registered.
  throw new UnresolvedBaoRefError(ciphertext);
}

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
  if (isEncryptedSecret(plaintext)) return plaintext;
  // A `bao:` reference is already a pointer to a vault secret; storing it
  // verbatim (rather than encrypting it) keeps the reference readable and
  // resolvable.
  if (isBaoRef(plaintext)) return plaintext;
  const opts = keyOptions(rawKey);
  getEncryptionKey(opts);
  return coreEncryptSecret(plaintext, opts);
}

export function decryptString(ciphertext: string, rawKey?: string): string {
  if (ciphertext && isBaoRef(ciphertext)) {
    failClosedOnBaoRef(ciphertext);
  }
  if (!ciphertext || !isEncryptedSecret(ciphertext)) {
    return ciphertext;
  }
  const opts = keyOptions(rawKey);
  getEncryptionKey(opts);
  return coreDecryptSecret(ciphertext, opts);
}

/**
 * Asynchronously decrypts `enc:v1:` ciphertext and resolves `bao:` OpenBao
 * references via the registered resolver. Unlike `decryptString`, this
 * never silently returns a `bao:` reference as plaintext.
 */
export async function decryptStringAsync(
  ciphertext: string,
  rawKey?: string,
): Promise<string> {
  if (ciphertext && isBaoRef(ciphertext)) {
    if (!baoResolver) throw new UnresolvedBaoRefError(ciphertext);
    return baoResolver.resolveRef(ciphertext);
  }
  if (!ciphertext || !isEncryptedSecret(ciphertext)) {
    return ciphertext;
  }
  const opts = keyOptions(rawKey);
  getEncryptionKey(opts);
  return coreDecryptSecret(ciphertext, opts);
}

/**
 * Resolves a registered `bao:` reference to its plaintext secret. Fails
 * closed with `UnresolvedBaoRefError` when no resolver is registered.
 */
export async function resolveBaoRef(ref: string): Promise<string> {
  if (!isBaoRef(ref)) return ref;
  if (!baoResolver) {
    throw new UnresolvedBaoRefError(ref);
  }
  return baoResolver.resolveRef(ref);
}

/**
 * Asynchronous counterpart of `decryptSecretsInObject`: resolves `bao:`
 * references through the registered resolver (or fails closed) instead of
 * passing them through as plaintext.
 */
export async function decryptSecretsInObjectAsync(
  obj: unknown,
  rawKey?: string,
): Promise<any> {
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return Promise.all(
      obj.map((item) => decryptSecretsInObjectAsync(item, rawKey)),
    );
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'string' && isBaoRef(v)) {
      out[k] = await resolveBaoRef(v);
      continue;
    }
    if (isEncryptedSecret(v)) {
      out[k] = await decryptStringAsync(v, rawKey);
    } else if (v && typeof v === 'object') {
      out[k] = await decryptSecretsInObjectAsync(v, rawKey);
    } else {
      out[k] = v;
    }
  }
  return out;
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
    if (typeof v === 'string' && isBaoRef(v)) {
      // `bao:` references are not `enc:v1:` ciphertext. The sync path always
      // fails closed rather than passing the reference through as plaintext,
      // even when an async resolver is registered. Callers that use OpenBao
      // must route through `decryptSecretsInObjectAsync` / `resolveBaoRef`.
      failClosedOnBaoRef(v);
      out[k] = v;
      continue;
    }
    if (isEncryptedSecret(v)) {
      try {
        out[k] = decryptString(v, rawKey);
      } catch (err) {
        if (err instanceof UnresolvedBaoRefError) throw err;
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

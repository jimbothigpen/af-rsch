import crypto from 'node:crypto';
import {
  authenticateLocalUser,
  createEnvLocalAdminStore,
  DEFAULT_SCRYPT_PARAMS,
  hashPassword,
  isLocalLoginEnabled,
  parsePasswordHash,
  type LocalUserStore,
  type ScryptParams,
} from '@agent-fabric/core/auth';
import { getEnvOrFile } from '../config/env';

export interface LocalAdminConfig {
  username: string;
  passwordHash: string | null;
  /** Plaintext break-glass secret; af-rsch extension (core only reads hashes). */
  password: string | null;
}

/** Reads the local admin credentials from `LOCAL_ADMIN_*` env vars/secrets. */
export function getLocalAdminConfig(): LocalAdminConfig | null {
  const username = getEnvOrFile('LOCAL_ADMIN_USERNAME', '')?.trim();
  const passwordHash = getEnvOrFile('LOCAL_ADMIN_PASSWORD_HASH', '')?.trim();
  const password = getEnvOrFile('LOCAL_ADMIN_PASSWORD', '')?.trim();
  if (!username || (!passwordHash && !password)) return null;
  return {
    username,
    passwordHash: passwordHash || null,
    password: password || null,
  };
}

export function hasLocalAdminCredentials(): boolean {
  return getLocalAdminConfig() !== null;
}

/**
 * Local break-glass sign-in is ON by default; set `LOCAL_LOGIN_ENABLED=false`
 * to disable it. Delegates to `@agent-fabric/core/auth` so the env contract
 * matches every other af-* service.
 */
export function isLocalAuthEnabled(): boolean {
  return isLocalLoginEnabled();
}

/**
 * Single-entry memo for the plaintext extension: `authenticateLocalUser` needs
 * a scrypt hash, and re-deriving it on every attempt would double the scrypt
 * cost. Only the current secret is retained (it is already in the environment).
 */
let plaintextHashMemo: { password: string; hash: string } | null = null;

async function plaintextHash(password: string): Promise<string> {
  if (plaintextHashMemo?.password === password) return plaintextHashMemo.hash;
  const hash = await hashPassword(password);
  plaintextHashMemo = { password, hash };
  return hash;
}

/**
 * Params for the unknown-username dummy verify. They must match the stored
 * hash's params, or a legacy-params `LOCAL_ADMIN_PASSWORD_HASH` makes the
 * unknown-username verify cost default-param work while the known-username
 * verify costs legacy-param work, re-enumerating the username by timing.
 */
function dummyVerifyParams(): ScryptParams {
  const cfg = getLocalAdminConfig();
  const parsed = cfg?.passwordHash ? parsePasswordHash(cfg.passwordHash) : null;
  return parsed?.params ?? DEFAULT_SCRYPT_PARAMS;
}

/**
 * In-memory `LocalUserStore` for the plaintext `LOCAL_ADMIN_PASSWORD` extension.
 * Exposing it as a scrypt-hashed record keeps every attempt on core's
 * `authenticateLocalUser` path, so timing does not reveal username correctness.
 */
async function createPlaintextStore(cfg: LocalAdminConfig): Promise<LocalUserStore> {
  const record = {
    id: `env:${cfg.username}`,
    username: cfg.username,
    passwordHash: await plaintextHash(cfg.password ?? ''),
    role: 'admin' as const,
    isActive: true,
    tenantId: 'default',
  };
  const readOnly = (): never => {
    throw new Error('The plaintext local admin is read-only; change LOCAL_ADMIN_* instead');
  };
  return {
    findByUsername: (username) => {
      const left = Buffer.from(String(username ?? ''), 'utf8');
      const right = Buffer.from(cfg.username, 'utf8');
      if (left.length !== right.length) return null;
      return crypto.timingSafeEqual(left, right) ? record : null;
    },
    findById: (id) => (id === record.id ? record : null),
    listUsers: () => [record],
    createUser: readOnly,
    setPassword: readOnly,
    setActive: readOnly,
  };
}

/**
 * Verifies local admin credentials.
 *
 * Both paths run through core's `authenticateLocalUser`, which always performs
 * a real scrypt verify (a dummy one for unknown usernames), so response timing
 * does not reveal whether the configured admin username is correct.
 *
 * `LOCAL_ADMIN_PASSWORD_HASH` uses the core env break-glass store;
 * `LOCAL_ADMIN_PASSWORD` is an af-rsch plaintext extension that is hashed for
 * the comparison.
 */
export async function verifyLocalAdmin(
  username: string,
  password: string,
): Promise<boolean> {
  const cfg = getLocalAdminConfig();
  if (!cfg) return false;

  if (!cfg.username || (!cfg.passwordHash && !cfg.password)) return false;

  let store: LocalUserStore | null = null;
  if (cfg.passwordHash) {
    store = createEnvLocalAdminStore();
  } else if (cfg.password) {
    store = await createPlaintextStore(cfg);
  }
  if (!store) return false;

  const user = await authenticateLocalUser(store, {
    username: String(username ?? ''),
    password: String(password ?? ''),
  }, {
    dummyParams: dummyVerifyParams(),
  });
  return user !== null;
}

export const LOCAL_ISSUER = 'local';

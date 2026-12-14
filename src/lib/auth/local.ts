import crypto from 'node:crypto';
import {
  authenticateLocalUser,
  checkLocalSessionRevocation,
  createCompositeLocalUserStore,
  createDbLocalUserStore,
  createEnvLocalAdminStore,
  createLocalSessionAuthenticator,
  createLocalUserSession,
  createLocalUsersHandlers,
  DEFAULT_SCRYPT_PARAMS,
  hashPassword,
  isLocalAdminEnabled,
  isLocalLoginEnabled,
  parsePasswordHash,
  resolveLocalUserBySubject,
  resolveLocalUserStore,
  revokeLocalUserSession,
  type LocalSessionActor,
  type LocalUserRecord,
  type LocalUserStore,
  type LocalUsersHandlers,
  type ScryptParams,
} from '@agent-fabric/core/auth';
import { getEnvOrFile as coreGetEnvOrFile } from '@agent-fabric/core/config';
import { getCoreDbClient } from '../db/client';
import { runMigrations } from '../db/migrate';

export interface LocalAdminConfig {
  username: string;
  passwordHash: string | null;
  /** Plaintext break-glass secret; af-rsch extension (core only reads hashes). */
  password: string | null;
}

/** Reads the local admin credentials from `LOCAL_ADMIN_*` env vars/secrets. */
export function getLocalAdminConfig(
  env: NodeJS.ProcessEnv = process.env,
): LocalAdminConfig | null {
  if (!isLocalAdminEnabled(env)) return null;
  const username = coreGetEnvOrFile('LOCAL_ADMIN_USERNAME', env)?.trim();
  const passwordHash = coreGetEnvOrFile('LOCAL_ADMIN_PASSWORD_HASH', env)?.trim();
  const password = coreGetEnvOrFile('LOCAL_ADMIN_PASSWORD', env)?.trim();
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
export function dummyVerifyParams(env: NodeJS.ProcessEnv = process.env): ScryptParams {
  const cfg = getLocalAdminConfig(env);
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

/**
 * Resolves the active `LocalUserStore`: DB `local_users` table + `LOCAL_ADMIN_*`
 * break-glass fallback (including af-rsch's plaintext `LOCAL_ADMIN_PASSWORD`
 * extension when `LOCAL_ADMIN_PASSWORD_HASH` is not set).
 */
export async function getLocalUserStore(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalUserStore | null> {
  await runMigrations();
  const dbStore = createDbLocalUserStore(getCoreDbClient());
  const composite =
    resolveLocalUserStore({ dbStore, env }) ??
    createCompositeLocalUserStore({ dbStore, env });

  const cfg = getLocalAdminConfig(env);
  if (!cfg || cfg.passwordHash || !cfg.password || !isLocalLoginEnabled(env)) {
    return composite;
  }

  const plaintextStore = await createPlaintextStore(cfg);
  return {
    ...composite,
    async findByUsername(username, tenantId) {
      const found = await composite.findByUsername(username, tenantId);
      if (found) return found;
      return plaintextStore.findByUsername(username, tenantId);
    },
    async findCandidatesByUsername(username, tenantId) {
      const dbCandidates = composite.findCandidatesByUsername
        ? await composite.findCandidatesByUsername(username, tenantId)
        : [];
      const envCandidate = await plaintextStore.findByUsername(
        username,
        tenantId,
      );
      if (!envCandidate) return dbCandidates;
      const seen = new Set(dbCandidates.map((u) => u.id));
      return seen.has(envCandidate.id)
        ? dbCandidates
        : [...dbCandidates, envCandidate];
    },
    async findById(id, tenantId) {
      const found = composite.findById
        ? await composite.findById(id, tenantId)
        : null;
      if (found) return found;
      return plaintextStore.findById ? plaintextStore.findById(id, tenantId) : null;
    },
    async listUsers(tenantId) {
      const dbUsers = composite.listUsers ? await composite.listUsers(tenantId) : [];
      const envUsers = plaintextStore.listUsers
        ? await plaintextStore.listUsers(tenantId)
        : [];
      const seen = new Set(dbUsers.map((u) => u.id));
      return [...dbUsers, ...envUsers.filter((u) => !seen.has(u.id))];
    },
  };
}

export {
  checkLocalSessionRevocation,
  createLocalSessionAuthenticator,
  createLocalUserSession,
  createLocalUsersHandlers,
  resolveLocalUserBySubject,
  revokeLocalUserSession,
  type LocalSessionActor,
  type LocalUserRecord,
  type LocalUserStore,
  type LocalUsersHandlers,
};

import {
  AuthConfigurationError,
  authenticateLocalUser,
  checkLocalSessionRevocation,
  createDbLocalUserStore,
  createEnvLocalAdminStore,
  createLocalSessionAuthenticator,
  createLocalUserSession,
  createLocalUsersHandlers,
  DEFAULT_SCRYPT_PARAMS,
  getEnvLocalAdmin,
  hasLocalUserSource,
  hasLocalUserSourceAsync,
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
import { errorFields, logger } from '../logger';

/**
 * Prints a core `scrypt$N$r$p$salt$hash` hash with Node alone: the server image
 * has no importable `@agent-fabric/core` to call `hashPassword` from.
 */
const HASH_COMMAND =
  `read -rs PW && printf %s "$PW" | node -e "c=require('node:crypto');s=c.randomBytes(16);k=c.scryptSync(require('node:fs').readFileSync(0),s,64,{N:131072,r:8,p:1,maxmem:2**28});console.log(['scrypt',131072,8,1,s.toString('base64'),k.toString('base64')].join(String.fromCharCode(36)))"; unset PW`;

export interface LocalAdminConfig {
  username: string;
  passwordHash: string;
}

/** The `LOCAL_ADMIN_USERNAME` + `LOCAL_ADMIN_PASSWORD_HASH` break-glass admin. */
export function getLocalAdminConfig(
  env: NodeJS.ProcessEnv = process.env,
): LocalAdminConfig | null {
  return getEnvLocalAdmin(env);
}

/**
 * Refuses the removed clear-text `LOCAL_ADMIN_PASSWORD` (also from its `_FILE`
 * variant). The message never contains the value.
 */
export function assertNoClearLocalAdminPassword(
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!coreGetEnvOrFile('LOCAL_ADMIN_PASSWORD', env)?.trim()) return;
  throw new AuthConfigurationError(
    [
      'LOCAL_ADMIN_PASSWORD is no longer accepted. Remove it and set LOCAL_ADMIN_PASSWORD_HASH instead.',
      'Make the hash with this command (bash), then type the password and press Enter:',
      HASH_COMMAND,
    ].join('\n'),
  );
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
 * Verifies the env break-glass admin through core's `authenticateLocalUser`,
 * which always performs a real scrypt verify (a dummy one for unknown
 * usernames), so response timing does not reveal the configured username.
 */
export async function verifyLocalAdmin(
  username: string,
  password: string,
): Promise<boolean> {
  const store = createEnvLocalAdminStore();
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
 * Resolves the active `LocalUserStore`: DB `local_users` table + the
 * `LOCAL_ADMIN_*` break-glass fallback.
 */
export async function getLocalUserStore(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalUserStore | null> {
  await runMigrations();
  return resolveLocalUserStore({ dbStore: createDbLocalUserStore(getCoreDbClient()), env });
}

/**
 * True when the env admin or a database user can sign in locally. A store that
 * cannot be read is logged and leaves only the env admin.
 */
export async function hasLocalUsers(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    return await hasLocalUserSourceAsync({ store: await getLocalUserStore(env), env });
  } catch (error) {
    logger.error('Failed to read the local users', errorFields(error));
    return hasLocalUserSource(env);
  }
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

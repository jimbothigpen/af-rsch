import crypto from 'node:crypto';
import {
  createEnvLocalAdminStore,
  isLocalLoginEnabled,
  verifyPassword,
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
 * Verifies local admin credentials. Hash verification follows the core env
 * break-glass path (`createEnvLocalAdminStore`); the optional plaintext
 * `LOCAL_ADMIN_PASSWORD` remains an af-rsch extension for simple installs.
 */
export async function verifyLocalAdmin(
  username: string,
  password: string,
): Promise<boolean> {
  const cfg = getLocalAdminConfig();
  if (!cfg) return false;

  const userBuf = Buffer.from(String(username ?? ''), 'utf8');
  const expectedBuf = Buffer.from(cfg.username, 'utf8');
  const userOk =
    userBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(userBuf, expectedBuf);

  if (cfg.passwordHash) {
    const store = createEnvLocalAdminStore();
    if (!store) return false;
    const user = await store.findByUsername(String(username ?? ''));
    const verified = await verifyPassword(String(password ?? ''), user?.passwordHash);
    return userOk && verified;
  }

  const passBuf = Buffer.from(String(password ?? ''), 'utf8');
  const expectedPass = Buffer.from(cfg.password ?? '', 'utf8');
  const passOk =
    passBuf.length === expectedPass.length &&
    crypto.timingSafeEqual(passBuf, expectedPass);
  return userOk && passOk;
}

export const LOCAL_ISSUER = 'local';

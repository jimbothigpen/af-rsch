import crypto from 'node:crypto';
import { verifyPassword } from '@agent-fabric/core/auth';
import { getEnvOrFile } from '../config/env';

export interface LocalAdminConfig {
  username: string;
  passwordHash: string | null;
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

export function isLocalAuthEnabled(): boolean {
  return getLocalAdminConfig() !== null;
}

/**
 * Verifies local admin credentials. Accepts either a scrypt hash
 * (`LOCAL_ADMIN_PASSWORD_HASH`) or a plaintext secret (`LOCAL_ADMIN_PASSWORD`).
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
    const passOk = await verifyPassword(String(password ?? ''), cfg.passwordHash);
    return userOk && passOk;
  }

  const passBuf = Buffer.from(String(password ?? ''), 'utf8');
  const expectedPass = Buffer.from(cfg.password ?? '', 'utf8');
  const passOk =
    passBuf.length === expectedPass.length &&
    crypto.timingSafeEqual(passBuf, expectedPass);
  return userOk && passOk;
}

export const LOCAL_ISSUER = 'local';

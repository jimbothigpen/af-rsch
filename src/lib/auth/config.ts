import {
  requireAuthConfigured,
  resolveAuthMode as resolveAuthModeCore,
  type AuthModeResolution,
} from '@agent-fabric/core/auth';
import { getEnvBool, getEnvInt, getEnvOrFile } from '../config/env';
import { hasLocalAdminCredentials } from './local';
import configManager from '../config';

export interface OidcRuntimeConfig {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  groupsClaim: string;
  usernameClaim: string;
  roleMapping: string;
  allowedGroups: string;
  publicUrl: string;
  sessionTtlSeconds: number;
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

export function getOidcConfig(): OidcRuntimeConfig {
  const saved = (configManager.getConfig('auth.oidc', {}) || {}) as Partial<OidcRuntimeConfig>;

  const envEnabled = getEnvBool('OIDC_ENABLED', false);
  const enabled =
    typeof saved.enabled === 'boolean' ? saved.enabled : envEnabled;

  return {
    enabled,
    issuer: stripTrailingSlashes(saved.issuer || getEnvOrFile('OIDC_ISSUER', '') || ''),
    clientId: saved.clientId || getEnvOrFile('OIDC_CLIENT_ID', '') || '',
    clientSecret:
      saved.clientSecret || getEnvOrFile('OIDC_CLIENT_SECRET', '') || '',
    scopes:
      saved.scopes ||
      getEnvOrFile('OIDC_SCOPES', 'openid profile groups email offline_access') ||
      'openid profile groups email offline_access',
    groupsClaim:
      saved.groupsClaim || getEnvOrFile('OIDC_GROUPS_CLAIM', 'groups') || 'groups',
    usernameClaim:
      saved.usernameClaim ||
      getEnvOrFile('OIDC_USERNAME_CLAIM', 'preferred_username') ||
      'preferred_username',
    roleMapping:
      saved.roleMapping || getEnvOrFile('OIDC_ROLE_MAPPING', 'admins:admin') || '',
    allowedGroups:
      saved.allowedGroups || getEnvOrFile('OIDC_ALLOWED_GROUPS', '') || '',
    publicUrl: stripTrailingSlashes(
      saved.publicUrl ||
        getEnvOrFile('PUBLIC_URL', '') ||
        getEnvOrFile('NEXTAUTH_URL', '') ||
        '',
    ),
    sessionTtlSeconds:
      saved.sessionTtlSeconds ||
      getEnvInt(
        'OIDC_SESSION_TTL_SECONDS',
        getEnvInt('AUTH_SESSION_TTL_SECONDS', 3600),
      ) ||
      3600,
  };
}

export function resolvePublicBaseUrl(req?: Request): string {
  const cfg = getOidcConfig();
  if (cfg.publicUrl) return cfg.publicUrl;
  const configuredPublic =
    process.env.PUBLIC_URL?.trim() || process.env.AF_RSCH_PUBLIC_URL?.trim();
  if (configuredPublic) return stripTrailingSlashes(configuredPublic);
  if (req) {
    if (Number(process.env.TRUST_PROXY || 0) >= 1) {
      const fwdProto = req.headers
        .get('x-forwarded-proto')
        ?.split(',')[0]
        ?.trim();
      const fwdHost =
        req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ||
        req.headers.get('host')?.split(',')[0]?.trim();
      if (fwdHost) {
        return `${fwdProto || 'http'}://${fwdHost}`.replace(/\/+$/, '');
      }
    }
    try {
      const parsed = new URL(req.url);
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      // ignore
    }
  }
  return 'http://localhost:3000';
}

export function resolveRoleFromGroups(
  groups: string[],
  roleMappingRaw: string,
  isFirstUser = false,
): 'admin' | 'user' {
  const normalizedGroups = new Set(groups.map((g) => g.trim().toLowerCase()));
  const rules = roleMappingRaw
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);

  for (const rule of rules) {
    const [groupName, roleName] = rule.split(':').map((s) => s.trim().toLowerCase());
    if (groupName && roleName === 'admin' && normalizedGroups.has(groupName)) {
      return 'admin';
    }
  }

  return isFirstUser ? 'admin' : 'user';
}

export function isGroupAllowed(
  groups: string[],
  allowedGroupsRaw: string,
): boolean {
  const allowed = allowedGroupsRaw
    .split(',')
    .map((g) => g.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  const userGroups = new Set(groups.map((g) => g.trim().toLowerCase()));
  return allowed.some((g) => userGroups.has(g));
}

/**
 * Resolves the runtime auth mode with `@agent-fabric/core/auth` without
 * throwing, so request-time guards can detect the explicit `open-dev` mode.
 * `localUserSource` is derived from the plaintext/`.secrets` local-admin
 * configuration af-rsch supports in addition to the `LOCAL_ADMIN_*` env
 * contract core understands.
 */
export async function getAuthMode(bindHost?: string): Promise<AuthModeResolution> {
  return resolveAuthModeCore({
    oidcEnabled: getOidcConfig().enabled,
    localUserSource: hasLocalAdminCredentials(),
    bindHost,
  });
}

/**
 * Boot-time auth-mode guard: fails fast when neither OIDC, local credentials,
 * nor an explicit (topology-restricted) `AUTH_MODE=open-dev` can authenticate a
 * caller. Core also refuses `open-dev` on a non-loopback bind unless
 * `AUTH_OPEN_DEV_ALLOW_REMOTE=true`.
 */
export async function assertAuthConfigured(bindHost?: string): Promise<AuthModeResolution> {
  const oidcEnabled = getOidcConfig().enabled;
  const localUserSource = hasLocalAdminCredentials();
  return requireAuthConfigured({ oidcEnabled, localUserSource, bindHost });
}

import { getEnvBool, getEnvInt, getEnvOrFile } from '../config/env';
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

export function getOidcConfig(): OidcRuntimeConfig {
  const saved = (configManager.getConfig('auth.oidc', {}) || {}) as Partial<OidcRuntimeConfig>;

  const envEnabled = getEnvBool('OIDC_ENABLED', false);
  const enabled =
    typeof saved.enabled === 'boolean' ? saved.enabled : envEnabled;

  return {
    enabled,
    issuer: (saved.issuer || getEnvOrFile('OIDC_ISSUER', '') || '').replace(/\/+$/, ''),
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
    publicUrl: (
      saved.publicUrl ||
      getEnvOrFile('PUBLIC_URL', '') ||
      getEnvOrFile('NEXTAUTH_URL', '') ||
      ''
    ).replace(/\/+$/, ''),
    sessionTtlSeconds:
      saved.sessionTtlSeconds ||
      getEnvInt('AUTH_SESSION_TTL_SECONDS', 60 * 60 * 24 * 7) ||
      60 * 60 * 24 * 7,
  };
}

export function resolvePublicBaseUrl(req?: Request): string {
  const cfg = getOidcConfig();
  if (cfg.publicUrl) return cfg.publicUrl;
  if (req) {
    const fwdProto = req.headers.get('x-forwarded-proto');
    const fwdHost = req.headers.get('x-forwarded-host') || req.headers.get('host');
    if (fwdHost) {
      return `${fwdProto || 'http'}://${fwdHost}`.replace(/\/+$/, '');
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

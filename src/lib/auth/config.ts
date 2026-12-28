import {
  parseAllowedGroups,
  parseRoleMapping,
  requireAuthConfigured,
  resolveAuthMode as resolveAuthModeCore,
  type AuthModeResolution,
  type OidcClientOptions,
} from '@agent-fabric/core/auth';
import { safeFetchService } from '../utils/urlSecurity';
import { getEnvBool, getEnvInt, getEnvOrFile } from '../config/env';
import { assertNoClearLocalAdminPassword, hasLocalUsers } from './local';
import configManager from '../config';
import { logger } from '../logger';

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

const DEFAULT_SCOPES = 'openid profile groups email';
let defaultMappingLogged = false;

/** `offline_access` is dropped: the service stores no refresh token. */
function requestedScopes(configured: string): string {
  const scopes = configured.split(/\s+/).filter((s) => s && s !== 'offline_access');
  return scopes.length ? scopes.join(' ') : DEFAULT_SCOPES;
}

function getPublicUrl(): string {
  return stripTrailingSlashes((getEnvOrFile('PUBLIC_URL', '') || '').trim());
}

export function getOidcConfig(): OidcRuntimeConfig {
  const saved = (configManager.getConfig('auth.oidc', {}) || {}) as Partial<OidcRuntimeConfig>;

  const envEnabled = getEnvBool('OIDC_ENABLED', false);
  const enabled =
    typeof saved.enabled === 'boolean' ? saved.enabled : envEnabled;

  let roleMapping =
    saved.roleMapping || getEnvOrFile('OIDC_ROLE_MAPPING', '') || '';
  if (!roleMapping) {
    roleMapping = 'admins:admin';
    if (enabled && !defaultMappingLogged) {
      defaultMappingLogged = true;
      logger.warn(
        'No OIDC role mapping is configured; using admins:admin (group names compare exactly).',
      );
    }
  }

  return {
    enabled,
    issuer: stripTrailingSlashes(saved.issuer || getEnvOrFile('OIDC_ISSUER', '') || ''),
    clientId: saved.clientId || getEnvOrFile('OIDC_CLIENT_ID', '') || '',
    clientSecret:
      saved.clientSecret || getEnvOrFile('OIDC_CLIENT_SECRET', '') || '',
    scopes: requestedScopes(
      saved.scopes || getEnvOrFile('OIDC_SCOPES', '') || DEFAULT_SCOPES,
    ),
    groupsClaim:
      saved.groupsClaim || getEnvOrFile('OIDC_GROUPS_CLAIM', 'groups') || 'groups',
    usernameClaim:
      saved.usernameClaim ||
      getEnvOrFile('OIDC_USERNAME_CLAIM', 'preferred_username') ||
      'preferred_username',
    roleMapping,
    allowedGroups:
      saved.allowedGroups || getEnvOrFile('OIDC_ALLOWED_GROUPS', '') || '',
    publicUrl: getPublicUrl(),
    sessionTtlSeconds:
      saved.sessionTtlSeconds ||
      getEnvInt(
        'OIDC_SESSION_TTL_SECONDS',
        getEnvInt('AUTH_SESSION_MAX_AGE_SECONDS', 3600),
      ) ||
      3600,
  };
}

/** `PUBLIC_URL`, else the request's own origin. Forwarded headers are not read. */
export function resolvePublicBaseUrl(req?: Request): string {
  const publicUrl = getPublicUrl();
  if (publicUrl) return publicUrl;
  return req ? new URL(req.url).origin : 'http://localhost:3000';
}

/**
 * Reads the `group:role` rules of the interface (also `group=role` and core's
 * JSON object). Group names keep their case; role names do not have one.
 */
function toRoleMapping(raw: string): Record<string, string> {
  if (raw.trim().startsWith('{')) return parseRoleMapping(raw);
  const mapping: Record<string, string> = {};
  for (const rule of raw.split(',')) {
    const at = rule.includes(':') ? rule.lastIndexOf(':') : rule.lastIndexOf('=');
    const group = rule.slice(0, at).trim();
    const role = rule.slice(at + 1).trim().toLowerCase();
    // 'admin' wins when one group has more than one rule.
    if (at > 0 && group && role && mapping[group] !== 'admin') mapping[group] = role;
  }
  return mapping;
}

/** Fetch for core's OIDC client: the provider may be on a private network. */
const providerFetch = (async (input: string | URL | Request, init?: RequestInit) =>
  safeFetchService(String(input), {
    method: init?.method,
    headers: Object.fromEntries(new Headers(init?.headers)),
    body: init?.body?.toString(),
    signal: init?.signal ?? undefined,
    timeoutMs: 10_000,
  })) as typeof fetch;

/**
 * The effective settings as `createOidcClient` options. Core keeps one client
 * per set of values, so a changed setting makes a new one.
 */
export function getOidcClientOptions(
  cfg: OidcRuntimeConfig,
  redirectUri: string,
): OidcClientOptions {
  const allowed = cfg.allowedGroups.trim();
  return {
    issuer: cfg.issuer,
    clientId: cfg.clientId,
    clientSecret: cfg.clientSecret,
    redirectUri,
    scopes: cfg.scopes.split(' '),
    groupsClaim: cfg.groupsClaim,
    roleMapping: toRoleMapping(cfg.roleMapping),
    // A list is split at commas only, so group names may contain spaces.
    allowedGroups: allowed.startsWith('[') ? parseAllowedGroups(allowed) : allowed.split(','),
    // No role without a mapped group, unless OIDC_DEFAULT_ROLE names one.
    defaultRole: getEnvOrFile('OIDC_DEFAULT_ROLE', '')?.trim() || null,
    fetch: providerFetch,
  };
}

/**
 * Resolves the runtime auth mode with `@agent-fabric/core/auth` without
 * throwing, so request-time guards can detect the explicit `open-dev` mode.
 * `localUserSource` covers the env break-glass admin and database users.
 */
export async function getAuthMode(bindHost?: string): Promise<AuthModeResolution> {
  return resolveAuthModeCore({
    oidcEnabled: getOidcConfig().enabled,
    localUserSource: await hasLocalUsers(),
    bindHost,
  });
}

/**
 * Boot-time auth-mode guard: refuses a clear `LOCAL_ADMIN_PASSWORD`, then fails
 * fast when neither OIDC, a local user, nor an explicit (topology-restricted)
 * `AUTH_MODE=open-dev` can authenticate a caller. Core also refuses `open-dev`
 * on a non-loopback bind unless `AUTH_OPEN_DEV_ALLOW_REMOTE=true`.
 */
export async function assertAuthConfigured(bindHost?: string): Promise<AuthModeResolution> {
  assertNoClearLocalAdminPassword();
  const oidcEnabled = getOidcConfig().enabled;
  const localUserSource = await hasLocalUsers();
  return requireAuthConfigured({ oidcEnabled, localUserSource, bindHost });
}

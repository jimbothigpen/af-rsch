import crypto from 'node:crypto';
import { cookies } from 'next/headers';
import {
  assertCsrf,
  CsrfError,
  createActor,
  createLocalSessionAuthenticator,
  createLocalUsersHandlers,
  createSessionManager,
  createSqlSessionStore,
  getSessionSecret,
  isSecureCookie,
  normalizeTenantId,
  type AsyncSessionManager,
  resolveLocalUserBySubject,
  type LocalSessionActor,
  type LocalUsersHandlers,
  type SessionStore,
} from '@agent-fabric/core/auth';
import { NextResponse } from 'next/server';
import { assertSecrets } from '@agent-fabric/core/config';
import { logAuditEvent, type AuditOutcome } from '../audit/logger';
import { cacheDel, cacheGet, cacheSet, isRedisEnabled } from '../cache';
import { getCoreDbClient } from '../db/client';
import { runMigrations } from '../db/migrate';
import { dbRepo, UserRecord } from '../db/repository';
import { getAuthMode, getOidcConfig } from './config';
import { getLocalUserStore } from './local';

export const SESSION_COOKIE_NAME = 'af_rsch_session';
export const OIDC_STATE_COOKIE_NAME = 'af_rsch_oidc_tx';
export const OIDC_STATE_COOKIE = OIDC_STATE_COOKIE_NAME;

const DEV_SESSION_SECRET_KEY = Symbol.for('af-rsch/dev-session-secret');
const PLACEHOLDER_PREFIXES = [
  'test-session-secret',
  'af-core-development-key',
  'dev-session-secret',
  'dev-encryption-key',
];

export function resolveSessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const configured = getSessionSecret(env)?.trim();
  if (env.NODE_ENV === 'production') {
    if (!configured) {
      throw new Error('AUTH_SESSION_SECRET is required in production');
    }
    assertSecrets([{ name: 'AUTH_SESSION_SECRET', value: configured }], {
      env,
      extraPlaceholders: {
        prefixes: PLACEHOLDER_PREFIXES,
        contains: ['change-me', 'changeme'],
      },
    });
    return configured;
  }
  if (configured) return configured;
  const bag = globalThis as Record<symbol, string | undefined>;
  bag[DEV_SESSION_SECRET_KEY] ??= crypto.randomBytes(32).toString('hex');
  return bag[DEV_SESSION_SECRET_KEY];
}

const sqlStores = new WeakMap<object, SessionStore>();

/** Core's SQL store on the current connection, opened on first use. */
async function sqlSessionStore(): Promise<SessionStore> {
  await runMigrations();
  const client = getCoreDbClient();
  const connection = client.backend === 'postgres' ? client.pool : client.sqlite;
  let store = sqlStores.get(connection);
  if (!store) {
    store = createSqlSessionStore(client);
    sqlStores.set(connection, store);
  }
  return store;
}

const sessionStore: SessionStore = {
  create: async (input) => (await sqlSessionStore()).create(input),
  get: async (...args) => (await sqlSessionStore()).get(...args),
  touch: async (...args) => (await sqlSessionStore()).touch(...args),
  revoke: async (...args) => (await sqlSessionStore()).revoke(...args),
  revokeSubject: async (...args) => (await sqlSessionStore()).revokeSubject(...args),
};

/**
 * The one session manager of local and OIDC users. `maxAgeSeconds` only
 * applies to sessions it creates; core's default applies when it is omitted.
 */
export function getSessionManager(
  env: NodeJS.ProcessEnv = process.env,
  maxAgeSeconds?: number,
): AsyncSessionManager {
  const publicUrl = getOidcConfig().publicUrl || env.PUBLIC_URL || undefined;
  return createSessionManager({
    service: 'af-rsch',
    secret: resolveSessionSecret(env),
    store: sessionStore,
    maxAgeSeconds,
    publicUrl,
    secure: isSecureCookie(publicUrl),
    env,
  });
}

export async function getLocalUsersHandlers(
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalUsersHandlers | null> {
  const store = await getLocalUserStore(env);
  if (!store) return null;
  const sessionManager = getSessionManager(env);
  const publicUrl = getOidcConfig().publicUrl || env.PUBLIC_URL || undefined;
  return createLocalUsersHandlers({
    store,
    sessionManager,
    requireRevocationClaims: true,
    auditStore: {
      insert(row) {
        const resource = row.resourceId
          ? `${row.resourceType ?? 'local_user'}:${row.resourceId}`
          : (row.resourceType ?? 'local_user');
        const summary = row.summary ?? `${row.action} ${resource}`;
        const outcome: AuditOutcome =
          row.action.includes('denied') || row.action.includes('fail')
            ? 'failure'
            : 'success';
        logAuditEvent({
          actor: row.actor,
          authMethod: row.authMethod ?? 'local',
          resource,
          action: row.action,
          summary,
          outcome,
          tenantId: row.tenantId,
        });
      },
    },
    csrf: {
      publicUrl,
      sessionCookieName: sessionManager.cookieName,
      prefersBearer: false,
    },
    env,
  });
}

export async function authenticateLocalSession(
  req: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalSessionActor | null> {
  const store = await getLocalUserStore(env);
  if (!store) return null;
  const authenticate = createLocalSessionAuthenticator({
    sessionManager: getSessionManager(env),
    store,
    env,
  });
  return authenticate(req);
}

export type AuthUser = {
  id: string;
  username: string;
  email: string | null;
  name: string | null;
  groups: string[];
  role: 'admin' | 'user';
  preferences: Record<string, any>;
  personalization: Record<string, any>;
  /** Tenant scope; defaults to `'default'`. */
  tenantId: string;
};

export interface AuthContext {
  oidcEnabled: boolean;
  authenticated: boolean;
  user: AuthUser | null;
  openDev: boolean;
}

export interface OidcTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  createdAt: number;
}

function toAuthUser(u: UserRecord): AuthUser {
  const actor = createActor({
    subject: u.id,
    tenantId: normalizeTenantId((u as { tenantId?: string | null }).tenantId),
    authMethod: 'oidc_session',
    roles: [u.role],
  });
  return {
    id: u.id,
    username: u.username,
    email: u.email ?? null,
    name: u.name ?? null,
    groups: u.groups || [],
    role: u.role,
    preferences: u.preferences || {},
    personalization: u.personalization || {},
    tenantId: actor.tenantId,
  };
}

export async function createAuthSession(user: UserRecord): Promise<{
  rawToken: string;
  expiresAt: Date;
  tenantId: string;
}> {
  const ttlSeconds = getOidcConfig().sessionTtlSeconds;
  const tenantId = normalizeTenantId(
    (user as { tenantId?: string | null }).tenantId,
  );
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
  const { token } = await getSessionManager(process.env, ttlSeconds).create({
    sub: user.id,
    tenantId,
    authMethod: 'oidc_session',
    roles: [user.role],
  });
  return { rawToken: token, expiresAt, tenantId };
}

function sessionRequest(rawToken: string): Request {
  return new Request('http://localhost/', {
    headers: { cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}` },
  });
}

export async function destroyAuthSession(rawToken: string): Promise<void> {
  if (!rawToken) return;
  await getSessionManager().destroy(sessionRequest(rawToken));
}

/** The request itself, else one carrying the session cookie of `next/headers`. */
async function resolveCookieRequest(req?: Request): Promise<Request | null> {
  if (req) return req;
  try {
    const store = await cookies();
    const rawToken = store.get(SESSION_COOKIE_NAME)?.value;
    return rawToken ? sessionRequest(rawToken) : null;
  } catch {
    return null;
  }
}

export async function getAuthContext(req?: Request): Promise<AuthContext> {
  const cfg = getOidcConfig();
  const authMode = await getAuthMode(process.env.HOSTNAME);
  const openDev = authMode.mode === 'open-dev';
  if (openDev) {
    return { oidcEnabled: cfg.enabled, authenticated: false, user: null, openDev: true };
  }

  const anonymous: AuthContext = {
    oidcEnabled: cfg.enabled,
    authenticated: false,
    user: null,
    openDev: false,
  };
  const cookieReq = await resolveCookieRequest(req);
  if (!cookieReq) return anonymous;
  const session = await getSessionManager().get(cookieReq);
  if (!session) return anonymous;

  if (session.data?.authMethod === 'oidc_session') {
    const user = await dbRepo.findUserById(session.sub);
    if (!user) return anonymous;
    return {
      oidcEnabled: cfg.enabled,
      authenticated: true,
      user: toAuthUser(user),
      openDev: false,
    };
  }

  // Local sessions are also checked against the live user record.
  const localActor = await authenticateLocalSession(cookieReq);
  if (!localActor?.subject) return anonymous;
  const store = await getLocalUserStore();
  const record = store
    ? await resolveLocalUserBySubject(store, localActor.subject, localActor.tenantId, process.env, {
        authMethod: localActor.authMethod,
      })
    : null;
  const role: 'admin' | 'user' = localActor.roles?.includes('admin') ? 'admin' : 'user';
  return {
    oidcEnabled: cfg.enabled,
    authenticated: true,
    user: {
      id: localActor.subject,
      username: record?.username ?? localActor.subject,
      email: record?.email ?? null,
      name: record?.displayName ?? record?.username ?? localActor.subject,
      groups: role === 'admin' ? ['local-admins'] : [],
      role,
      preferences: {},
      personalization: {},
      tenantId: normalizeTenantId(localActor.tenantId),
    },
    openDev: false,
  };
}

export async function requireAuth(req?: Request): Promise<
  | { ok: true; user: AuthUser | null; oidcEnabled: boolean; openDev: boolean }
  | { ok: false; response: Response }
> {
  const ctx = await getAuthContext(req);
  if (!ctx.openDev && !ctx.authenticated) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'authentication_required' },
        { status: 401 },
      ),
    };
  }
  return {
    ok: true,
    user: ctx.user,
    oidcEnabled: ctx.oidcEnabled,
    openDev: ctx.openDev,
  };
}

export async function requireAdmin(req?: Request): Promise<
  | { ok: true; user: AuthUser | null; oidcEnabled: boolean; openDev: boolean }
  | { ok: false; response: Response }
> {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth;
  if (!auth.openDev && auth.user?.role !== 'admin') {
    return {
      ok: false,
      response: NextResponse.json(
        { error: 'admin_required' },
        { status: 403 },
      ),
    };
  }
  return auth;
}

/**
* Enforces CSRF for cookie-authenticated mutation requests.
*
* A request carrying the session cookie is checked even if it also sends a
* Bearer or API key header. Requests without the cookie are allowed.
* Returns a 403 `Response` on rejection, or `null` when the request may
* proceed.
*/
export function enforceCsrf(req: Request): Response | null {
try {
assertCsrf(req, {
sessionCookieName: SESSION_COOKIE_NAME,
publicUrl: getOidcConfig().publicUrl || undefined,
prefersBearer: false,
});
return null;
} catch (err) {
if (err instanceof CsrfError) {
return NextResponse.json(
{ error: 'csrf_rejected', message: err.message },
{ status: 403 },
);
}
throw err;
}
}

const localTxFallback = new Map<string, OidcTransaction>();

function oidcStateMac(state: string, codeVerifier: string): string {
  return crypto
    .createHmac('sha256', resolveSessionSecret())
    .update(`${state}:${codeVerifier}`)
    .digest('base64url');
}

export function createOidcStateCookieValue(
  state: string,
  codeVerifier: string,
): string {
  return `${state}.${oidcStateMac(state, codeVerifier)}`;
}

export function verifyOidcStateCookieState(
  cookieValue: string | undefined,
  state: string,
): boolean {
  if (!cookieValue) return false;
  const dot = cookieValue.indexOf('.');
  if (dot <= 0) return false;
  const cookieState = cookieValue.slice(0, dot);
  const a = Buffer.from(cookieState, 'utf8');
  const b = Buffer.from(state, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifyOidcStateCookieValue(
  cookieValue: string | undefined,
  state: string,
  codeVerifier: string,
): boolean {
  if (!cookieValue) return false;
  const expected = createOidcStateCookieValue(state, codeVerifier);
  const a = Buffer.from(cookieValue, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function saveOidcTransaction(tx: OidcTransaction): Promise<void> {
  if (isRedisEnabled()) {
    await cacheSet(`auth:tx:${tx.state}`, tx, 600);
  }
  localTxFallback.set(tx.state, tx);
  setTimeout(() => localTxFallback.delete(tx.state), 600_000).unref?.();
}

export async function consumeOidcTransaction(
  state: string,
): Promise<OidcTransaction | null> {
  let tx: OidcTransaction | null = null;
  if (isRedisEnabled()) {
    tx = await cacheGet<OidcTransaction>(`auth:tx:${state}`);
    if (tx) {
      await cacheDel(`auth:tx:${state}`);
    }
  }
  if (!tx) {
    tx = localTxFallback.get(state) ?? null;
  }
  localTxFallback.delete(state);
  if (tx && Date.now() - tx.createdAt > 600_000) {
    return null;
  }
  return tx;
}

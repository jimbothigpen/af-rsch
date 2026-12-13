import crypto from 'node:crypto';
import { cookies } from 'next/headers';
import {
assertCsrf,
CsrfError,
createActor,
normalizeTenantId,
} from '@agent-fabric/core/auth';
import { NextResponse } from 'next/server';
import { cacheDel, cacheGet, cacheSet, isRedisEnabled } from '../cache';
import { dbRepo, UserRecord } from '../db/repository';
import { getAuthMode, getOidcConfig } from './config';

export const SESSION_COOKIE_NAME = 'af_rsch_session';
export const OIDC_STATE_COOKIE_NAME = 'af_rsch_oidc_tx';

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

function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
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
  const cfg = getOidcConfig();
  const tenantId = normalizeTenantId(
    (user as { tenantId?: string | null }).tenantId,
  );
  const ttlSeconds = cfg.sessionTtlSeconds;
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const sessionId = hashToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

  // Persist to DB as durable source of truth (works on both SQLite and Postgres)
  await dbRepo.createUserSession({
    id: sessionId,
    userId: user.id,
    expiresAt: expiresAt.toISOString(),
    createdAt: now.toISOString(),
  });

  // Also cache in Redis for fast multi-replica lookups
  if (isRedisEnabled()) {
    await cacheSet(
      `auth:sess:${sessionId}`,
      { userId: user.id, expiresAt: expiresAt.toISOString() },
      ttlSeconds,
    );
  }

  return { rawToken, expiresAt, tenantId };
}

export async function destroyAuthSession(rawToken: string): Promise<void> {
  if (!rawToken) return;
  const sessionId = hashToken(rawToken);
  await Promise.all([
    dbRepo.deleteUserSession(sessionId).catch(() => undefined),
    cacheDel(`auth:sess:${sessionId}`).catch(() => undefined),
  ]);
}

function extractSessionCookieFromHeader(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const [rawName, ...rest] = part.trim().split('=');
    if (rawName === SESSION_COOKIE_NAME) {
      return decodeURIComponent(rest.join('='));
    }
  }
  return null;
}

async function resolveSessionToken(req?: Request): Promise<string | null> {
  if (req) {
    return extractSessionCookieFromHeader(req.headers.get('cookie'));
  }
  try {
    const store = await cookies();
    return store.get(SESSION_COOKIE_NAME)?.value ?? null;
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

  const rawToken = await resolveSessionToken(req);
  if (!rawToken) {
    return { oidcEnabled: cfg.enabled, authenticated: false, user: null, openDev: false };
  }

  const sessionId = hashToken(rawToken);
  let sessionMeta: { userId: string; expiresAt: string } | null = null;

  if (isRedisEnabled()) {
    sessionMeta = await cacheGet<{ userId: string; expiresAt: string }>(
      `auth:sess:${sessionId}`,
    );
  }

  if (!sessionMeta) {
    const dbSess = await dbRepo.getUserSession(sessionId);
    if (dbSess) {
      sessionMeta = { userId: dbSess.userId, expiresAt: dbSess.expiresAt };
    }
  }

  if (!sessionMeta) {
    return { oidcEnabled: cfg.enabled, authenticated: false, user: null, openDev: false };
  }

  if (Date.parse(sessionMeta.expiresAt) <= Date.now()) {
    await destroyAuthSession(rawToken);
    return { oidcEnabled: cfg.enabled, authenticated: false, user: null, openDev: false };
  }

  const user = await dbRepo.findUserById(sessionMeta.userId);
  if (!user) {
    return { oidcEnabled: cfg.enabled, authenticated: false, user: null, openDev: false };
  }

  return {
    oidcEnabled: cfg.enabled,
    authenticated: true,
    user: toAuthUser(user),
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
* Bearer-authenticated requests bypass the check automatically, and requests
* without the session cookie are allowed (single-user/local mode and tests).
* Returns a 403 `Response` on rejection, or `null` when the request may
* proceed.
*/
export function enforceCsrf(req: Request): Response | null {
try {
assertCsrf(req, {
sessionCookieName: SESSION_COOKIE_NAME,
publicUrl: getOidcConfig().publicUrl || undefined,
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

import { NextResponse } from 'next/server';
import {
  authenticateLocalUser,
  createLocalLoginThrottler,
  createLocalUserSession,
  guardLoginRequest,
  isLocalLoginEnabled,
  normalizeTenantId,
  toPublicLocalUser,
} from '@agent-fabric/core/auth';
import { getOidcConfig } from '@/lib/auth/config';
import {
  dummyVerifyParams,
  getLocalUserStore,
  resolveLocalUserBySubject,
} from '@/lib/auth/local';
import { handleLogoutRequest } from '@/lib/auth/logout';
import {
  authenticateLocalSession,
  getAuthContext,
  getSessionManager,
} from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' } as const;

/**
 * Shared brute-force guard. The af-rsch-specific default for the no-trusted-IP
 * ceiling stays at 20 attempts/window (core defaults to 100).
 */
const localLoginThrottler = createLocalLoginThrottler({
  defaultUnknownIpRpm: 20,
});

function noStore(json: Record<string, unknown>, status = 200, extra?: HeadersInit) {
  const headers = new Headers(NO_STORE_HEADERS);
  if (extra) {
    new Headers(extra).forEach((v, k) => headers.append(k, v));
  }
  return NextResponse.json(json, { status, headers });
}

export async function POST(req: Request): Promise<Response> {
  // Reject before rate limiter when local login is disabled
  if (!isLocalLoginEnabled()) {
    return noStore({ error: 'local_login_disabled' }, 403);
  }

  // Core guard: same-origin CSRF (Origin/Sec-Fetch-Site/Referer) + JSON 415.
  const guardFailure = guardLoginRequest(req, {
    publicUrl: getOidcConfig().publicUrl || process.env.PUBLIC_URL || null,
  });
  if (guardFailure) return guardFailure;

  const parsedBody = await parseJsonBody<{
    username?: unknown;
    password?: unknown;
    tenantId?: unknown;
  }>(req);
  if (!parsedBody.ok) {
    return parsedBody.response;
  }

  const body = parsedBody.data ?? {};
  const username =
    typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const tenantId =
    typeof body.tenantId === 'string' && body.tenantId.trim()
      ? body.tenantId.trim()
      : undefined;

  const throttleFailure = localLoginThrottler.guard(req, username);
  if (throttleFailure) return throttleFailure;

  if (!username || !password) {
    return noStore({ error: 'missing_credentials' }, 400);
  }

  const store = await getLocalUserStore();
  if (!store) {
    return noStore({ error: 'invalid_credentials' }, 401);
  }

  const user = await authenticateLocalUser(
    store,
    { username, password, tenantId },
    { tenantId, dummyParams: dummyVerifyParams() },
  );
  if (!user) {
    return noStore({ error: 'invalid_credentials' }, 401);
  }

  const manager = getSessionManager();
  const session = createLocalUserSession(manager, user);
  const headers = new Headers(NO_STORE_HEADERS);
  headers.append('set-cookie', session.setCookie);

  return NextResponse.json(
    {
      ok: true,
      authenticated: true,
      user: toPublicLocalUser(user),
      actor: {
        subject: user.id,
        tenantId: normalizeTenantId(user.tenantId),
        authMethod: 'local',
        roles: [user.role],
      },
    },
    { status: 200, headers },
  );
}

export async function GET(req: Request): Promise<Response> {
  const manager = getSessionManager();
  const payload = manager.get(req);
  if (payload) {
    const localActor = await authenticateLocalSession(req);
    if (!localActor?.subject) {
      const headers = new Headers(NO_STORE_HEADERS);
      headers.append('set-cookie', manager.destroy());
      return NextResponse.json(
        { authenticated: false, error: 'authentication_required' },
        { status: 401, headers },
      );
    }
    const store = await getLocalUserStore();
    const record = store
      ? await resolveLocalUserBySubject(
          store,
          localActor.subject,
          localActor.tenantId,
          process.env,
          { authMethod: localActor.authMethod },
        )
      : null;
    return noStore({
      authenticated: true,
      user: record ? toPublicLocalUser(record) : null,
      actor: {
        subject: localActor.subject,
        tenantId: normalizeTenantId(localActor.tenantId),
        authMethod: 'local',
        roles: localActor.roles ?? ['user'],
      },
    });
  }

  const ctx = await getAuthContext(req);
  if (!ctx.authenticated || !ctx.user) {
    return noStore({ authenticated: false, openDev: ctx.openDev });
  }
  return noStore({
    authenticated: true,
    user: ctx.user,
    actor: {
      subject: ctx.user.id,
      tenantId: ctx.user.tenantId,
      authMethod: 'oidc',
      roles: [ctx.user.role],
    },
  });
}

export async function DELETE(req: Request): Promise<Response> {
  const postReq =
    req.method === 'POST'
      ? req
      : new Request(req.url, { method: 'POST', headers: req.headers });
  return handleLogoutRequest(postReq);
}

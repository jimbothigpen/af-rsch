import { NextResponse } from 'next/server';
import {
  CsrfError,
  assertCsrf,
  authenticateLocalUser,
  createLocalUserSession,
  createLogoutHandler,
  isLocalLoginEnabled,
  localLoginThrottleResponse,
  normalizeTenantId,
  throttleLocalLogin,
  toPublicLocalUser,
} from '@agent-fabric/core/auth';
import { getOidcConfig } from '@/lib/auth/config';
import {
  dummyVerifyParams,
  getLocalUserStore,
  resolveLocalUserBySubject,
} from '@/lib/auth/local';
import {
  SESSION_COOKIE_NAME,
  authenticateLocalSession,
  destroyAuthSession,
  enforceCsrf,
  getAuthContext,
  getSessionManager,
} from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' } as const;
const DEFAULT_UNKNOWN_IP_RPM = 20;

function noStore(json: Record<string, unknown>, status = 200, extra?: HeadersInit) {
  const headers = new Headers(NO_STORE_HEADERS);
  if (extra) {
    new Headers(extra).forEach((v, k) => headers.append(k, v));
  }
  return NextResponse.json(json, { status, headers });
}

function resolveUnknownIpRpm(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LOCAL_LOGIN_UNKNOWN_IP_RPM;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return DEFAULT_UNKNOWN_IP_RPM;
}

function normalizeOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function buildLoginAllowedOrigins(request: Request, publicUrl: string): string[] {
  const origins = new Set<string>();
  const publicOrigin = normalizeOrigin(publicUrl);
  if (publicOrigin) origins.add(publicOrigin);

  let requestProtocol = 'http';
  try {
    const parsedUrl = new URL(request.url);
    origins.add(parsedUrl.origin);
    requestProtocol = parsedUrl.protocol.replace(/:$/, '') || 'http';
  } catch {
    // ignore malformed URL
  }

  const trustProxy = Number(process.env.TRUST_PROXY || 0) >= 1;
  const forwardedProto = trustProxy
    ? request.headers
        .get('x-forwarded-proto')
        ?.split(',')[0]
        ?.trim()
        .toLowerCase()
    : undefined;
  const proto =
    forwardedProto === 'https' || forwardedProto === 'http'
      ? forwardedProto
      : requestProtocol;

  const hostCandidates = trustProxy
    ? [request.headers.get('host'), request.headers.get('x-forwarded-host')]
    : [request.headers.get('host')];

  for (const rawHost of hostCandidates) {
    const host = rawHost?.split(',')[0]?.trim();
    if (!host) continue;
    const candidate = normalizeOrigin(`${proto}://${host}`);
    if (candidate) origins.add(candidate);
  }

  return [...origins];
}

function checkLoginOrigin(request: Request): Response | null {
  const publicUrl = getOidcConfig().publicUrl || process.env.PUBLIC_URL || '';
  const allowedOrigins = buildLoginAllowedOrigins(request, publicUrl);

  try {
    assertCsrf(request, {
      publicUrl: publicUrl || undefined,
      allowedOrigins,
      prefersBearer: false,
    });
  } catch (err) {
    if (err instanceof CsrfError) {
      return noStore({ error: 'csrf_rejected', message: err.message }, 403);
    }
    throw err;
  }

  // Also check Referer when Origin is absent
  if (request.headers.get('origin') === null) {
    const referer = request.headers.get('referer');
    if (referer !== null) {
      const refererOrigin = normalizeOrigin(referer);
      if (!refererOrigin || !allowedOrigins.includes(refererOrigin)) {
        return noStore(
          { error: 'csrf_rejected', message: 'Cross-site Referer rejected' },
          403,
        );
      }
    }
  }

  return null;
}

export async function POST(req: Request): Promise<Response> {
  // Reject before rate limiter when local login is disabled
  if (!isLocalLoginEnabled()) {
    return noStore({ error: 'local_login_disabled' }, 403);
  }

  const originFailure = checkLoginOrigin(req);
  if (originFailure) return originFailure;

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

  const throttle = throttleLocalLogin(req, {
    username,
    unknownIpRpm: resolveUnknownIpRpm(),
  });
  const throttleRes = localLoginThrottleResponse(throttle);
  if (throttleRes) return throttleRes;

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

export async function handleLogoutRequest(req: Request): Promise<Response> {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  // Destroy OIDC opaque session if present
  const cookieHeader = req.headers.get('cookie') ?? '';
  const prefix = `${SESSION_COOKIE_NAME}=`;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const rawToken = decodeURIComponent(trimmed.slice(prefix.length));
      if (rawToken) {
        await destroyAuthSession(rawToken);
      }
      break;
    }
  }

  const publicUrl = getOidcConfig().publicUrl || process.env.PUBLIC_URL || undefined;
  const manager = getSessionManager();
  let store = null;
  try {
    store = await getLocalUserStore();
  } catch {
    // ignore store init errors during logout; cookie is still cleared
  }

  const handler = store
    ? createLogoutHandler({
        service: 'af-rsch',
        publicUrl,
        revokeSession: {
          sessionManager: manager,
          store,
        },
      })
    : createLogoutHandler({
        service: 'af-rsch',
        publicUrl,
      });

  return handler(req);
}

export async function DELETE(req: Request): Promise<Response> {
  const postReq =
    req.method === 'POST'
      ? req
      : new Request(req.url, { method: 'POST', headers: req.headers });
  return handleLogoutRequest(postReq);
}

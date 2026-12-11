import { NextRequest, NextResponse } from 'next/server';
import {
  localLoginThrottleResponse,
  throttleLocalLogin,
} from '@agent-fabric/core/auth';
import { resolvePublicBaseUrl } from '@/lib/auth/config';
import { dbRepo } from '@/lib/db/repository';
import {
  LOCAL_ISSUER,
  getLocalAdminConfig,
  isLocalAuthEnabled,
  verifyLocalAdmin,
} from '@/lib/auth/local';
import {
  SESSION_COOKIE_NAME,
  createAuthSession,
  enforceCsrf,
} from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

function noStore(json: Record<string, unknown>, status: number) {
  return NextResponse.json(json, {
    status,
    headers: { 'Cache-Control': 'no-store, max-age=0' },
  });
}

export async function POST(req: NextRequest) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  if (!isLocalAuthEnabled()) {
    // Standards: reject before the rate limiter; 403 (not 404) so the route is
    // not advertised as absent when local login is administratively disabled.
    return noStore({ error: 'local_login_disabled' }, 403);
  }

  let body: { username?: unknown; password?: unknown };
  try {
    body = await req.json();
  } catch {
    return noStore({ error: 'invalid_body' }, 400);
  }

  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';

  // Shared core throttle: bucket is `<trusted-ip>:<username>` or `u:<username>`.
  // Proxy headers are only honoured when TRUST_PROXY is set, so a forged
  // X-Forwarded-For cannot buy extra attempts.
  const throttle = throttleLocalLogin(req, { username });
  const throttleRes = localLoginThrottleResponse(throttle);
  if (throttleRes) return throttleRes;

  if (!username || !password) {
    return noStore({ error: 'missing_credentials' }, 400);
  }

  const ok = await verifyLocalAdmin(username, password);
  const cfg = getLocalAdminConfig();
  if (!ok || !cfg) {
    return noStore({ error: 'invalid_credentials' }, 401);
  }

  const user = await dbRepo.upsertOidcUser({
    oidcSub: `local:${cfg.username}`,
    issuer: LOCAL_ISSUER,
    username: cfg.username,
    email: null,
    name: cfg.username,
    groups: ['local-admins'],
    role: 'admin',
  });

  const { rawToken, expiresAt } = await createAuthSession(user);
  const publicBase = resolvePublicBaseUrl(req);

  const res = noStore({ ok: true, user: { username: user.username, role: user.role } }, 200);
  res.cookies.set(SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: publicBase.startsWith('https://'),
    path: '/',
    expires: expiresAt,
  });
  return res;
}

export const GET = async () =>
  NextResponse.json(
    { error: 'method_not_allowed' },
    { status: 405, headers: { Allow: 'POST' } },
  );

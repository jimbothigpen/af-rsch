import { NextRequest, NextResponse } from 'next/server';
import { RateLimiter } from '@agent-fabric/core/auth';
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

const LOGIN_RPM = 10;
const limiter = new RateLimiter(60_000);

function clientKey(req: NextRequest): string {
  const fwd = req.headers.get('x-forwarded-for');
  const ip = fwd ? fwd.split(',')[0].trim() : '';
  return `local-login:${ip || 'unknown'}`;
}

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
    return noStore({ error: 'local_auth_disabled' }, 404);
  }

  const decision = limiter.check(clientKey(req), LOGIN_RPM);
  if (!decision.allowed) {
    return NextResponse.json(
      { error: 'rate_limited' },
      {
        status: 429,
        headers: {
          'Cache-Control': 'no-store, max-age=0',
          ...(decision.info?.resetAt
            ? { 'Retry-After': String(Math.max(1, decision.info.resetAt - Date.now())) }
            : {}),
        },
      },
    );
  }

  let body: { username?: unknown; password?: unknown };
  try {
    body = await req.json();
  } catch {
    return noStore({ error: 'invalid_body' }, 400);
  }

  const username = typeof body?.username === 'string' ? body.username.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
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

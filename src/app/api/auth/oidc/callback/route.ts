import { NextRequest, NextResponse } from 'next/server';
import { getOidcConfig, resolvePublicBaseUrl } from '@/lib/auth/config';
import { getOidcHandlers } from '@/lib/auth/session';
import { errorFields, logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

/** Core's error codes as the `authError` codes the login screen reads. */
const AUTH_ERRORS: Record<string, string> = {
  invalid_state: 'invalid_state',
  invalid_request: 'missing_params',
  access_denied: 'access_denied',
  group_not_allowed: 'group_not_allowed',
  no_role: 'no_role',
};

export const GET = async (req: NextRequest) => {
  const publicBase = resolvePublicBaseUrl(req);
  const toLogin = (code: string) =>
    NextResponse.redirect(`${publicBase}/?authError=${encodeURIComponent(code)}`, 302);
  try {
    const cfg = getOidcConfig();
    if (!cfg.enabled || !cfg.issuer || !cfg.clientId) {
      return toLogin('not_configured');
    }

    const res = await getOidcHandlers(req).callback(req);
    if (res.ok || res.status < 400) return new NextResponse(res.body, res);

    const { error } = (await res.clone().json()) as { error: string };
    // The session store or the database is away: core's own reply.
    if (error === 'service_unavailable') return new NextResponse(res.body, res);

    // After a valid state, a provider error keeps the code core let through.
    const fromProvider =
      error !== 'invalid_state' && req.nextUrl.searchParams.has('error');
    const redirect = toLogin(
      fromProvider ? error : (AUTH_ERRORS[error] ?? 'callback_failed'),
    );
    for (const cookie of res.headers.getSetCookie()) {
      redirect.headers.append('set-cookie', cookie);
    }
    return redirect;
  } catch (err) {
    logger.error('OIDC callback failed', errorFields(err));
    return toLogin('callback_failed');
  }
};

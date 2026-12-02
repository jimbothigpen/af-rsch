import { NextRequest, NextResponse } from 'next/server';
import {
  getOidcConfig,
  isGroupAllowed,
  resolvePublicBaseUrl,
  resolveRoleFromGroups,
} from '@/lib/auth/config';
import {
  exchangeCodeAndVerify,
  extractGroupsClaim,
} from '@/lib/auth/oidc';
import {
  SESSION_COOKIE_NAME,
  consumeOidcTransaction,
  createAuthSession,
} from '@/lib/auth/session';
import { dbRepo } from '@/lib/db/repository';

export const dynamic = 'force-dynamic';

export const GET = async (req: NextRequest) => {
  const publicBase = resolvePublicBaseUrl(req);
  try {
    const cfg = getOidcConfig();
    if (!cfg.enabled || !cfg.issuer || !cfg.clientId) {
      return NextResponse.redirect(`${publicBase}/?authError=not_configured`);
    }

    const errorParam = req.nextUrl.searchParams.get('error');
    if (errorParam) {
      return NextResponse.redirect(
        `${publicBase}/?authError=${encodeURIComponent(errorParam)}`,
      );
    }

    const code = req.nextUrl.searchParams.get('code');
    const state = req.nextUrl.searchParams.get('state');
    if (!code || !state) {
      return NextResponse.redirect(`${publicBase}/?authError=missing_params`);
    }

    const tx = await consumeOidcTransaction(state);
    if (!tx) {
      return NextResponse.redirect(`${publicBase}/?authError=invalid_state`);
    }

    const redirectUri = `${publicBase}/api/auth/callback`;
    const { claims, userinfo } = await exchangeCodeAndVerify({
      cfg,
      code,
      codeVerifier: tx.codeVerifier,
      redirectUri,
      expectedNonce: tx.nonce,
    });

    const groups = extractGroupsClaim(claims, userinfo, cfg.groupsClaim);
    if (!isGroupAllowed(groups, cfg.allowedGroups)) {
      return NextResponse.redirect(`${publicBase}/?authError=access_denied`);
    }

    const existingUserCount = await dbRepo.countUsers();
    const role = resolveRoleFromGroups(
      groups,
      cfg.roleMapping,
      existingUserCount === 0,
    );

    const username = String(
      userinfo[cfg.usernameClaim] ??
        claims[cfg.usernameClaim] ??
        userinfo.preferred_username ??
        claims.preferred_username ??
        userinfo.email ??
        claims.email ??
        claims.sub,
    );
    const email = (userinfo.email ?? claims.email ?? null) as string | null;
    const name = (userinfo.name ?? claims.name ?? username) as string | null;

    const user = await dbRepo.upsertOidcUser({
      oidcSub: claims.sub,
      issuer: claims.iss || cfg.issuer,
      username,
      email,
      name,
      groups,
      role,
    });

    const { rawToken, expiresAt } = await createAuthSession(user);
    const isSecure = publicBase.startsWith('https://');

    const res = NextResponse.redirect(`${publicBase}${tx.returnTo || '/'}`);
    res.cookies.set(SESSION_COOKIE_NAME, rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecure,
      path: '/',
      expires: expiresAt,
    });

    return res;
  } catch (err) {
    console.error('OIDC callback failed:', err);
    return NextResponse.redirect(`${publicBase}/?authError=callback_failed`);
  }
};

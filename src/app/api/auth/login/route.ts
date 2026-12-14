import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getOidcConfig, resolvePublicBaseUrl } from '@/lib/auth/config';
import { fetchOidcDiscovery, generatePkcePair } from '@/lib/auth/oidc';
import {
  OIDC_STATE_COOKIE,
  createOidcStateCookieValue,
  saveOidcTransaction,
} from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

function sanitizeReturnTo(raw: string | null): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return '/';
  return raw;
}

export const GET = async (req: NextRequest) => {
  try {
    const cfg = getOidcConfig();
    if (!cfg.enabled || !cfg.issuer || !cfg.clientId) {
      return NextResponse.json(
        { error: 'oidc_not_configured' },
        { status: 400 },
      );
    }

    const discovery = await fetchOidcDiscovery(cfg.issuer);
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const state = crypto.randomBytes(24).toString('base64url');
    const nonce = crypto.randomBytes(24).toString('base64url');
    const returnTo = sanitizeReturnTo(req.nextUrl.searchParams.get('returnTo'));

    await saveOidcTransaction({
      state,
      nonce,
      codeVerifier,
      returnTo,
      createdAt: Date.now(),
    });

    const publicBase = resolvePublicBaseUrl(req);
    const redirectUri = `${publicBase}/api/auth/callback`;
    const authUrl = new URL(discovery.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', cfg.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', cfg.scopes);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    const res = NextResponse.redirect(authUrl.toString());
    res.cookies.set(
      OIDC_STATE_COOKIE,
      createOidcStateCookieValue(state, codeVerifier),
      {
        httpOnly: true,
        sameSite: 'lax',
        secure: publicBase.startsWith('https://'),
        path: '/',
        maxAge: 600,
      },
    );
    return res;
  } catch (err) {
    console.error('OIDC login initiation failed:', err);
    return NextResponse.json(
      {
        error: 'oidc_login_failed',
        message: 'OIDC login initiation failed',
      },
      { status: 500 },
    );
  }
};

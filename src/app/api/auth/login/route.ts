import { NextRequest, NextResponse } from 'next/server';
import { getOidcConfig } from '@/lib/auth/config';
import { getOidcHandlers } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

const loginFailed = () =>
  NextResponse.json(
    { error: 'oidc_login_failed', message: 'OIDC login initiation failed' },
    { status: 500 },
  );

export const GET = async (req: NextRequest) => {
  try {
    const cfg = getOidcConfig();
    if (!cfg.enabled || !cfg.issuer || !cfg.clientId) {
      return NextResponse.json(
        { error: 'oidc_not_configured' },
        { status: 400 },
      );
    }

    const res = await getOidcHandlers(req).login(req);
    // Core's failure reply becomes the one this address already answers with.
    if (res.status >= 400) return loginFailed();
    return new NextResponse(res.body, res);
  } catch (err) {
    console.error('OIDC login initiation failed:', err);
    return loginFailed();
  }
};

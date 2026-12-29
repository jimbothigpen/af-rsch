import { NextRequest, NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { getOidcConfig } from '@/lib/auth/config';
import { getOidcHandlers } from '@/lib/auth/session';
import { errorFields, logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const toNextResponse = (res: Response): NextResponse =>
  new NextResponse(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });

const loginFailed = (): NextResponse =>
  toNextResponse(
    apiError(500, 'oidc_login_failed', 'OIDC login initiation failed'),
  );

export const GET = async (req: NextRequest): Promise<NextResponse> => {
  try {
    const cfg = getOidcConfig();
    if (!cfg.enabled || !cfg.issuer || !cfg.clientId) {
      return toNextResponse(
        apiError(400, 'oidc_not_configured', 'OIDC is not configured'),
      );
    }

    const res = await getOidcHandlers(req).login(req);
    // Core's failure reply becomes the one this address already answers with.
    if (res.status >= 400) return loginFailed();
    return new NextResponse(res.body, res);
  } catch (err) {
    logger.error('OIDC login initiation failed', errorFields(err));
    return loginFailed();
  }
};

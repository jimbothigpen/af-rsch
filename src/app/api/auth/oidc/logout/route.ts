import { NextRequest, NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { getOidcConfig } from '@/lib/auth/config';
import { enforceCsrf, getOidcHandlers } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export const POST = async (req: NextRequest): Promise<Response> => {
  // Core's handler has no CSRF check of its own.
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const cfg = getOidcConfig();
  if (!cfg.enabled || !cfg.issuer || !cfg.clientId) {
    return apiError(400, 'oidc_not_configured', 'OIDC is not configured');
  }

  const res = await getOidcHandlers(req).logout(req);
  return new NextResponse(res.body, res);
};

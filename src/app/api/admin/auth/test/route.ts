import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { fetchOidcDiscovery } from '@/lib/auth/oidc';

export const dynamic = 'force-dynamic';

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<{ issuer?: string }>(req);
  if (!parsed.ok) return parsed.response;

  const start = Date.now();
  try {
    const body = parsed.data;
    if (!body.issuer) {
      return NextResponse.json(
        { ok: false, error: 'Issuer URL is required.' },
        { status: 400 },
      );
    }

    const doc = await fetchOidcDiscovery(body.issuer, true, { blockPrivate: true });
    return NextResponse.json(
      {
        ok: true,
        latencyMs: Date.now() - start,
        issuer: doc.issuer,
        authorizationEndpoint: doc.authorization_endpoint,
        tokenEndpoint: doc.token_endpoint,
      },
      { status: 200 },
    );
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      },
      { status: 200 },
    );
  }
};

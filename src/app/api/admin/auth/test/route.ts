import { NextRequest, NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import { requireSessionOrAdminKey } from '@/lib/auth/apiKeys';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { createOidcClient } from '@agent-fabric/core/auth';
import { safeFetch } from '@agent-fabric/core/net';

export const dynamic = 'force-dynamic';

/** An issuer typed into the form may only reach public addresses. */
const publicFetch = (async (input: string | URL | Request, init?: RequestInit) =>
  safeFetch(String(input), {
    headers: Object.fromEntries(new Headers(init?.headers)),
    signal: init?.signal ?? undefined,
    timeoutMs: 8000,
    allowPrivate: false,
  })) as typeof fetch;

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireSessionOrAdminKey(req, requireAdmin);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<{ issuer?: string }>(req);
  if (!parsed.ok) return parsed.response;

  const start = Date.now();
  try {
    const body = parsed.data;
    if (!body.issuer) {
      return apiError(400, 'invalid_request', 'Issuer URL is required.');
    }

    // Discovery only: the client id and return address are never sent.
    const doc = await createOidcClient({
      issuer: body.issuer,
      clientId: 'discovery-test',
      redirectUri: 'http://localhost/api/auth/oidc/callback',
      discoveryTtlMs: 0,
      fetch: publicFetch,
      // The test uses no role or group setting; a broken one must not fail it.
      roleMapping: {},
      allowedGroups: [],
    }).discover();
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

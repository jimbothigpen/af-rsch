import { NextResponse } from 'next/server';
import { requireAuth, enforceCsrf } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { actorFromAuth } from '@/lib/rag/service';
import { API_KEY_SCOPES, createApiKey, listApiKeys } from '@/lib/auth/apiKeys';

export async function GET(req: Request) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const actor = actorFromAuth(auth);
  const url = new URL(req.url);
  const includeAll = url.searchParams.get('all') === 'true';
  const keys = await listApiKeys(actor, includeAll);

  return NextResponse.json({
    keys,
    availableScopes: API_KEY_SCOPES,
    isAdmin: !actor.oidcEnabled || actor.role === 'admin',
  });
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const result = await createApiKey(
      {
        name: body?.name,
        scopes: body?.scopes,
        rateLimitRpm: body?.rateLimitRpm,
        expiresInDays: body?.expiresInDays,
        expiresAt: body?.expiresAt,
      },
      actorFromAuth(auth),
    );
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/keys',
      action: 'create',
      summary: `Created API key "${body?.name || 'unnamed'}"`,
      outcome: 'success',
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err: any) {
    const msg = err?.message || 'Failed to create API key';
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/keys',
      action: 'create',
      summary: 'Failed to create API key',
      outcome: 'failure',
    });
    const status = msg.startsWith('Forbidden') ? 403 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

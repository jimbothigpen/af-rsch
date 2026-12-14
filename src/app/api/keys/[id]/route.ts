import { NextResponse } from 'next/server';
import { requireAuth, enforceCsrf } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { actorFromAuth } from '@/lib/rag/service';
import { revokeOrDeleteApiKey } from '@/lib/auth/apiKeys';

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const url = new URL(req.url);
  const hardDelete = url.searchParams.get('hard') === 'true';
  try {
    await revokeOrDeleteApiKey(id, actorFromAuth(auth), hardDelete);
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/keys/[id]',
      action: hardDelete ? 'delete' : 'revoke',
      summary: `${hardDelete ? 'Deleted' : 'Revoked'} API key "${id}"`,
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    const msg = err?.message || 'Failed to revoke API key';
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/keys/[id]',
      action: 'revoke',
      summary: `Failed to revoke API key "${id}"`,
      outcome: 'failure',
      tenantId: auth.user?.tenantId,
    });
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

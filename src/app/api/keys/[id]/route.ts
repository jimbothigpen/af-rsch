import { NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { requireAuth, enforceCsrf } from '@/lib/auth/session';
import {
  requireSessionOrAdminKey,
  revokeOrDeleteApiKey,
} from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireSessionOrAdminKey(req, requireAuth);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const url = new URL(req.url);
  const hardDelete = url.searchParams.get('hard') === 'true';
  try {
    await revokeOrDeleteApiKey(id, auth.actor, hardDelete);
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.authMethod,
      resource: '/api/keys/[id]',
      action: hardDelete ? 'api_key.delete' : 'api_key.revoke',
      summary: `${hardDelete ? 'Deleted' : 'Revoked'} API key "${id}"`,
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    const msg = (err as Error)?.message || 'Failed to revoke API key';
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.authMethod,
      resource: '/api/keys/[id]',
      action: 'api_key.revoke',
      summary: `Failed to revoke API key "${id}"`,
      outcome: 'failure',
      tenantId: auth.user?.tenantId,
    });
    if (msg.startsWith('Forbidden')) {
      return apiError(403, 'forbidden', 'Forbidden');
    }
    if (msg.includes('not found')) {
      return apiError(404, 'not_found', 'API key not found');
    }
    return apiError(500, 'internal_error', 'Failed to revoke API key');
  }
}

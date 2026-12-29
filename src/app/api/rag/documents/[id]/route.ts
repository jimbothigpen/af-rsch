import { enforceCsrf } from '@/lib/auth/session';
import { apiError, isPublicError, json, publicError } from '@agent-fabric/core/ops';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  deleteAccessibleDocument,
  getAccessibleDocument,
} from '@/lib/rag/service';

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireApiKeyOrSession(req, ['rsch:rag:read']);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const result = await getAccessibleDocument(id, auth.actor);
  if (!result) {
    return apiError(404, 'not_found', 'Document not found');
  }
  return json(result);
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:rag:write']);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const audit = (outcome: 'success' | 'failure') =>
    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/rag/documents/[id]',
      action: 'rag_document.delete',
      summary: `${outcome === 'success' ? 'Deleted' : 'Failed to delete'} document "${id}"`,
      outcome,
    });
  try {
    await deleteAccessibleDocument(id, auth.actor);
    audit('success');
    return json({ ok: true });
  } catch (err: unknown) {
    audit('failure');
    if (isPublicError(err)) {
      return publicError(err);
    }
    return publicError(err, { logMessage: 'Failed to delete document' });
  }
}

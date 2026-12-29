import { enforceCsrf } from '@/lib/auth/session';
import { isPublicError, json, publicError } from '@agent-fabric/core/ops';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import { recrawlDocument } from '@/lib/rag/service';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:rag:write', 'rsch:search:read']);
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
      resource: '/api/rag/documents/[id]/recrawl',
      action: 'rag_document.run',
      summary: `${outcome === 'success' ? 'Recrawled' : 'Failed to recrawl'} document "${id}"`,
      outcome,
      tenantId: auth.actor.tenantId,
    });
  try {
    const result = await recrawlDocument(id, auth.actor);
    audit('success');
    return json(result);
  } catch (err: unknown) {
    audit('failure');
    if (isPublicError(err)) {
      return publicError(err);
    }
    return publicError(err, { logMessage: 'Recrawl failed' });
  }
}

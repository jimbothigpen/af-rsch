import { enforceCsrf } from '@/lib/auth/session';
import { isPublicError, json, publicError } from '@agent-fabric/core/ops';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import { deleteCollection, updateCollection } from '@/lib/rag/service';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

const auditActor = (auth: {
  actor: { userId: string | null; oidcEnabled: boolean };
  apiKey?: unknown;
}) => ({
  actor: auth.actor.userId,
  authMethod: auth.apiKey
    ? 'api_key'
    : auth.actor.oidcEnabled
      ? 'oidc_session'
      : 'local',
});

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:rag:write']);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const parsed = await parseJsonBody<
    Omit<Parameters<typeof updateCollection>[1], 'allowedGroups'> & {
      allowedGroups?: string[] | string;
    }
  >(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
    const collection = await updateCollection(
      id,
      {
        name: body?.name,
        description: body?.description,
        visibility: body?.visibility,
        allowedGroups: Array.isArray(body?.allowedGroups)
          ? body.allowedGroups
          : typeof body?.allowedGroups === 'string'
            ? body.allowedGroups.split(',')
            : undefined,
      },
      auth.actor,
    );
    logAuditEvent({
      ...auditActor(auth),
      resource: '/api/rag/collections/[id]',
      action: 'rag_collection.update',
      summary: `Updated collection "${collection.name}"`,
      outcome: 'success',
    });
    return json({ collection });
  } catch (err: unknown) {
    logAuditEvent({
      ...auditActor(auth),
      resource: '/api/rag/collections/[id]',
      action: 'rag_collection.update',
      summary: 'Failed to update collection',
      outcome: 'failure',
    });
    if (isPublicError(err)) {
      return publicError(err);
    }
    return publicError(err, { logMessage: 'Failed to update collection' });
  }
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
  try {
    await deleteCollection(id, auth.actor);
    logAuditEvent({
      ...auditActor(auth),
      resource: '/api/rag/collections/[id]',
      action: 'rag_collection.delete',
      summary: `Deleted collection "${id}"`,
      outcome: 'success',
    });
    return json({ ok: true });
  } catch (err: unknown) {
    logAuditEvent({
      ...auditActor(auth),
      resource: '/api/rag/collections/[id]',
      action: 'rag_collection.delete',
      summary: `Failed to delete collection "${id}"`,
      outcome: 'failure',
    });
    if (isPublicError(err)) {
      return publicError(err);
    }
    return publicError(err, { logMessage: 'Failed to delete collection' });
  }
}

import { enforceCsrf } from '@/lib/auth/session';
import { NextResponse } from 'next/server';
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

  const auth = await requireApiKeyOrSession(req, ['rag:write']);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const parsed = await parseJsonBody<any>(req);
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
      action: 'update',
      summary: `Updated collection "${collection.name}"`,
      outcome: 'success',
    });
    return NextResponse.json({ collection });
  } catch (err: any) {
    const msg = err?.message || 'Failed to update collection';
    logAuditEvent({
      ...auditActor(auth),
      resource: '/api/rag/collections/[id]',
      action: 'update',
      summary: 'Failed to update collection',
      outcome: 'failure',
    });
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rag:write']);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  try {
    await deleteCollection(id, auth.actor);
    logAuditEvent({
      ...auditActor(auth),
      resource: '/api/rag/collections/[id]',
      action: 'delete',
      summary: `Deleted collection "${id}"`,
      outcome: 'success',
    });
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    const msg = err?.message || 'Failed to delete collection';
    logAuditEvent({
      ...auditActor(auth),
      resource: '/api/rag/collections/[id]',
      action: 'delete',
      summary: `Failed to delete collection "${id}"`,
      outcome: 'failure',
    });
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

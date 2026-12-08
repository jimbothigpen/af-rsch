import { enforceCsrf } from '@/lib/auth/session';
import { NextResponse } from 'next/server';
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
  const auth = await requireApiKeyOrSession(req, ['rag:read']);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const result = await getAccessibleDocument(id, auth.actor);
  if (!result) {
    return NextResponse.json({ error: 'Document not found' }, { status: 404 });
  }
  return NextResponse.json(result);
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
  const audit = (outcome: 'success' | 'failure') =>
    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/rag/documents/[id]',
      action: 'delete',
      summary: `${outcome === 'success' ? 'Deleted' : 'Failed to delete'} document "${id}"`,
      outcome,
    });
  try {
    await deleteAccessibleDocument(id, auth.actor);
    audit('success');
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    const msg = err?.message || 'Failed to delete document';
    audit('failure');
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

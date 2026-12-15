import { enforceCsrf } from '@/lib/auth/session';
import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import { recrawlDocument } from '@/lib/rag/service';

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rag:write', 'scrape']);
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
      action: 'recrawl',
      summary: `${outcome === 'success' ? 'Recrawled' : 'Failed to recrawl'} document "${id}"`,
      outcome,
      tenantId: auth.actor.tenantId,
    });
  try {
    const result = await recrawlDocument(id, auth.actor);
    audit('success');
    return NextResponse.json(result);
  } catch (err: any) {
    const msg = err?.message || 'Recrawl failed';
    audit('failure');
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : 502;
    return NextResponse.json({ error: msg }, { status });
  }
}

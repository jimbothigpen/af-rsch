import { enforceCsrf } from '@/lib/auth/session';
import { apiError, isPublicError, json, publicError } from '@agent-fabric/core/ops';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  ingestFile,
  ingestReport,
  ingestUrl,
  listAccessibleDocuments,
  upsertNote,
} from '@/lib/rag/service';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import {
  checkUploadedFilesSize,
  parseMultipartWithLimit,
} from '@/lib/utils/uploadLimits';

export async function GET(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['rsch:rag:read']);
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const collectionId = url.searchParams.get('collectionId');
  const kind = url.searchParams.get('kind');
  const tag = url.searchParams.get('tag');
  const limit = Number(url.searchParams.get('limit')) || 100;

  const docs = await listAccessibleDocuments(
    { collectionId, kind, tag, limit: Math.min(500, Math.max(1, limit)) },
    auth.actor,
  );

  // Return compact metadata list without full markdown payload unless requested
  const includeContent = url.searchParams.get('includeContent') === 'true';
  return json({
    documents: docs.map((d) =>
      includeContent
        ? d
        : {
            ...d,
            markdown: undefined,
          },
    ),
  });
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:rag:write']);
  if (!auth.ok) return auth.response;

  const actor = auth.actor;
  const contentType = (req.headers.get('content-type') || '').toLowerCase();
  const auditAuth = auth.apiKey
    ? 'api_key'
    : actor.oidcEnabled
      ? 'oidc_session'
      : 'local';
  const audit = (
    action: string,
    summary: string,
    outcome: 'success' | 'failure',
  ) =>
    logAuditEvent({
      actor: actor.userId,
      authMethod: auditAuth,
      resource: '/api/rag/documents',
      action,
      summary,
      outcome,
      tenantId: actor.tenantId,
    });

  try {
    if (contentType.includes('multipart/form-data')) {
      const parsed = await parseMultipartWithLimit(req);
      if (!parsed.ok) return parsed.response;
      const formData = parsed.formData;
      const file = formData.get('file') as File | null;
      if (!file) {
        return apiError(400, 'invalid_request', 'Missing file in form data');
      }
      const sizeRejection = checkUploadedFilesSize([file]);
      if (sizeRejection) return sizeRejection;
      const collectionId = (formData.get('collectionId') as string) || null;
      const title = (formData.get('title') as string) || undefined;
      const tags = (formData.get('tags') as string) || undefined;
      const buffer = Buffer.from(await file.arrayBuffer());

      const result = await ingestFile(
        {
          collectionId,
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          buffer,
          title,
          tags,
        },
        actor,
      );
      audit('rag_document.create', `Ingested file "${file.name}"`, 'success');
      return json(result, 201);
    }

    const parsed = await parseJsonBody<{
      kind?: string;
      url: string;
      title: string;
      content: string;
      collectionId?: string;
      tags?: string[] | string;
      refreshIntervalHours?: number | string | null;
      bypassCache?: unknown;
      id?: string;
      query: string;
      markdown: string;
      citations?: Parameters<typeof ingestReport>[0]['citations'];
      summary?: string;
      sourceUrl?: string;
    }>(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const kind = body?.kind || (body?.url ? 'url' : 'note');

    if (kind === 'url') {
      const result = await ingestUrl(
        {
          collectionId: body?.collectionId,
          url: body?.url,
          title: body?.title,
          tags: body?.tags,
          refreshIntervalHours:
            body?.refreshIntervalHours !== undefined &&
            body?.refreshIntervalHours !== ''
              ? Number(body.refreshIntervalHours)
              : null,
          bypassCache: Boolean(body?.bypassCache),
        },
        actor,
      );
      audit('rag_document.create', `Ingested URL ${body?.url}`, 'success');
      return json(result, 201);
    }

    if (kind === 'report') {
      const result = await ingestReport(
        {
          collectionId: body?.collectionId,
          title: body?.title,
          query: body?.query,
          markdown: body?.markdown,
          citations: body?.citations,
          tags: body?.tags,
          summary: body?.summary,
        },
        actor,
      );
      audit(
        'rag_document.create',
        `Ingested report "${body?.title || 'untitled'}"`,
        'success',
      );
      return json(result, 201);
    }

    const result = await upsertNote(
      {
        id: body?.id,
        collectionId: body?.collectionId,
        title: body?.title,
        markdown: body?.markdown,
        sourceUrl: body?.sourceUrl,
        tags: body?.tags,
        summary: body?.summary,
      },
      actor,
    );
    audit('rag_document.create', `Stored note "${body?.title || 'untitled'}"`, 'success');
    return json(result, 201);
  } catch (err: unknown) {
    audit('rag_document.create', 'Failed to ingest document', 'failure');
    if (isPublicError(err)) {
      return publicError(err);
    }
    return publicError(err, { logMessage: 'Failed to ingest document' });
  }
}

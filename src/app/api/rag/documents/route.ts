import { enforceCsrf } from '@/lib/auth/session';
import { NextResponse } from 'next/server';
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
  checkUploadContentLength,
  checkUploadedFilesSize,
} from '@/lib/utils/uploadLimits';

export async function GET(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['rag:read']);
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
  return NextResponse.json({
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

  const auth = await requireApiKeyOrSession(req, ['rag:write']);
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
      const contentLengthRejection = checkUploadContentLength(req);
      if (contentLengthRejection) return contentLengthRejection;

      const formData = await req.formData();
      const file = formData.get('file') as File | null;
      if (!file) {
        return NextResponse.json(
          { error: 'Missing file in form data' },
          { status: 400 },
        );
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
      audit('create', `Ingested file "${file.name}"`, 'success');
      return NextResponse.json(result, { status: 201 });
    }

    const parsed = await parseJsonBody<any>(req);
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
      audit('create', `Ingested URL ${body?.url}`, 'success');
      return NextResponse.json(result, { status: 201 });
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
        'create',
        `Ingested report "${body?.title || 'untitled'}"`,
        'success',
      );
      return NextResponse.json(result, { status: 201 });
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
    audit('create', `Stored note "${body?.title || 'untitled'}"`, 'success');
    return NextResponse.json(result, { status: 201 });
  } catch (err: any) {
    const msg = err?.message || 'Failed to ingest document';
    audit('create', 'Failed to ingest document', 'failure');
    const status = msg.startsWith('Forbidden') ? 403 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

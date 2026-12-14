import { NextResponse } from 'next/server';
import ModelRegistry from '@/lib/models/registry';
import UploadManager from '@/lib/uploads/manager';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  checkUploadContentLength,
  checkUploadedFilesSize,
} from '@/lib/utils/uploadLimits';

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const contentLengthRejection = checkUploadContentLength(req);
  if (contentLengthRejection) return contentLengthRejection;

  try {
    const formData = await req.formData();

    const files = formData.getAll('files') as File[];
    const sizeRejection = checkUploadedFilesSize(files);
    if (sizeRejection) return sizeRejection;
    const embeddingModel = formData.get('embedding_model_key') as string;
    const embeddingModelProvider = formData.get('embedding_model_provider_id') as string;

    if (!embeddingModel || !embeddingModelProvider) {
      return NextResponse.json(
        { message: 'Missing embedding model or provider' },
        { status: 400 },
      );
    }

    const registry = new ModelRegistry();

    const model = await registry.loadEmbeddingModel(embeddingModelProvider, embeddingModel);
    
    const uploadManager = new UploadManager({
      embeddingModel: model,
      embeddingModelKey: embeddingModel,
      userId: auth.user?.id ?? null,
      tenantId: auth.user?.tenantId ?? 'default',
    });

    const processedFiles = await uploadManager.processFiles(files);

    logAuditEvent({
      actor: auth.user?.id ?? null,
      authMethod: auth.openDev
        ? 'open_dev'
        : auth.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/uploads',
      action: 'create',
      summary: `Uploaded ${files.length} file(s)`,
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });

    return NextResponse.json({
      files: processedFiles,
    });
  } catch (error) {
    console.error('Error uploading file:', error);
    return NextResponse.json(
      { message: 'An error has occurred.' },
      { status: 500 },
    );
  }
}

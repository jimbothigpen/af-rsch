import { apiError, json, publicError } from '@agent-fabric/core/ops';
import ModelRegistry from '@/lib/models/registry';
import UploadManager from '@/lib/uploads/manager';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  checkUploadedFilesSize,
  parseMultipartWithLimit,
  validateUploadFileType,
} from '@/lib/utils/uploadLimits';

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const parsed = await parseMultipartWithLimit(req);
    if (!parsed.ok) return parsed.response;
    const formData = parsed.formData;

    const files = formData.getAll('files') as File[];
    const sizeRejection = checkUploadedFilesSize(files);
    if (sizeRejection) return sizeRejection;

    for (const file of files) {
      const rejection = validateUploadFileType(file);
      if (rejection) {
        return apiError(415, 'unsupported_file_type', rejection.message);
      }
    }

    const embeddingModel = formData.get('embedding_model_key') as string;
    const embeddingModelProvider = formData.get('embedding_model_provider_id') as string;

    if (!embeddingModel || !embeddingModelProvider) {
      return apiError(
        400,
        'invalid_request',
        'Missing embedding model or provider',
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
      action: 'upload.create',
      summary: `Uploaded ${files.length} file(s)`,
      outcome: 'success',
      tenantId: auth.user?.tenantId,
    });

    return json({
      files: processedFiles,
    });
  } catch (error) {
    return publicError(error, { logMessage: 'Error uploading file' });
  }
}

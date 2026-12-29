import { NoModelForRoleError } from '@agent-fabric/core/agent';
import { apiError } from '@agent-fabric/core/ops';
import { NextRequest, NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { enforceCsrf } from '@/lib/auth/session';
import { getModelRolesConfig } from '@/lib/models/roles';
import { transcribeAudio } from '@/lib/models/specialists';
import {
  checkUploadedFilesSize,
  parseMultipartWithLimit,
} from '@/lib/utils/uploadLimits';
import { errorFields, logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:search:read']);
  if (!auth.ok) return auth.response;

  try {
    const parsed = await parseMultipartWithLimit(req);
    if (!parsed.ok) return parsed.response;
    const formData = parsed.formData;
    const file = formData.get('file') as File | null;
    if (!file) {
      return apiError(400, 'missing_audio_file', 'Audio file is required');
    }
    const sizeRejection = checkUploadedFilesSize([file]);
    if (sizeRejection) return sizeRejection;

    // Core transcribes with `stt`, then `audioUnderstanding`.
    const { stt, audioUnderstanding } = getModelRolesConfig();
    const chosen = [stt, audioUnderstanding].some(
      (slot) => slot.enabled && slot.targets.length > 0,
    );
    if (!chosen) {
      const none = new NoModelForRoleError('stt');
      return apiError(none.status, none.code, none.message);
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const result = await transcribeAudio(
      buffer,
      file.name || 'recording.webm',
      file.type || 'audio/webm',
    );

    if (!result) {
      return apiError(
        503,
        'stt_unavailable',
        'Speech-to-text is unavailable',
      );
    }

    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    logger.error('STT endpoint error', errorFields(err));
    return apiError(500, 'stt_failed', 'Speech-to-text failed');
  }
};

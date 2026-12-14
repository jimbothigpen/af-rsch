import { NextRequest, NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { enforceCsrf } from '@/lib/auth/session';
import { transcribeAudio } from '@/lib/models/specialists';
import {
  checkUploadContentLength,
  checkUploadedFilesSize,
} from '@/lib/utils/uploadLimits';

export const dynamic = 'force-dynamic';

export const POST = async (req: NextRequest) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  const contentLengthRejection = checkUploadContentLength(req);
  if (contentLengthRejection) return contentLengthRejection;

  try {
    const formData = await req.formData();
    const file = formData.get('file') as File | null;
    if (!file) {
      return NextResponse.json({ error: 'missing_audio_file' }, { status: 400 });
    }
    const sizeRejection = checkUploadedFilesSize([file]);
    if (sizeRejection) return sizeRejection;

    const buffer = Buffer.from(await file.arrayBuffer());
    const result = await transcribeAudio(
      buffer,
      file.name || 'recording.webm',
      file.type || 'audio/webm',
    );

    if (!result) {
      return NextResponse.json(
        { error: 'stt_unavailable' },
        { status: 503 },
      );
    }

    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    console.error('STT endpoint error:', err);
    return NextResponse.json({ error: 'stt_failed' }, { status: 500 });
  }
};

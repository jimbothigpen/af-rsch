import fs from 'node:fs';
import { NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import { requireAuth } from '@/lib/auth/session';
import { getEnvOrFile } from '@/lib/config/env';

export const dynamic = 'force-dynamic';

const DEFAULT_APK_URL =
  'https://github.com/jimbothigpen/af-rsch/releases/latest/download/af-rsch-android.apk';

function resolveApkSource():
  | { kind: 'file'; path: string }
  | { kind: 'redirect'; url: string }
  | { kind: 'disabled' } {
  const localPath = (getEnvOrFile('AF_RSCH_ANDROID_APK_PATH', '') ?? '').trim();
  if (localPath && fs.existsSync(localPath)) {
    return { kind: 'file', path: localPath };
  }

  const configuredUrl = (
    getEnvOrFile('AF_RSCH_ANDROID_APK_URL', DEFAULT_APK_URL) ?? DEFAULT_APK_URL
  ).trim();
  if (
    !configuredUrl ||
    configuredUrl.toLowerCase() === 'none' ||
    configuredUrl.toLowerCase() === 'false'
  ) {
    return { kind: 'disabled' };
  }

  return { kind: 'redirect', url: configuredUrl };
}

const notConfigured = () =>
  apiError(
    404,
    'not_configured',
    'Android APK download is not configured on this instance.',
  );

export async function HEAD(req: Request) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const src = resolveApkSource();
  if (src.kind === 'disabled') {
    return notConfigured();
  }
  if (src.kind === 'file') {
    const stat = fs.statSync(src.path);
    return new NextResponse(null, {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Length': String(stat.size),
        'Content-Disposition': 'attachment; filename="af-rsch-android.apk"',
      },
    });
  }
  return NextResponse.redirect(src.url, 302);
}

export async function GET(req: Request) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const src = resolveApkSource();
  if (src.kind === 'disabled') {
    return notConfigured();
  }

  if (src.kind === 'file') {
    const buf = fs.readFileSync(src.path);
    return new NextResponse(buf, {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Length': String(buf.length),
        'Content-Disposition': 'attachment; filename="af-rsch-android.apk"',
        'Cache-Control': 'public, max-age=300',
      },
    });
  }

  return NextResponse.redirect(src.url, 302);
}

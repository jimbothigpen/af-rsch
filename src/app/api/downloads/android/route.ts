import fs from 'node:fs';
import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const DEFAULT_APK_URL =
  'https://github.com/jimbothigpen/af-rsch/releases/latest/download/af-rsch-android.apk';

function resolveApkSource():
  | { kind: 'file'; path: string }
  | { kind: 'redirect'; url: string }
  | { kind: 'disabled' } {
  const localPath = (process.env.AF_RSCH_ANDROID_APK_PATH || '').trim();
  if (localPath && fs.existsSync(localPath)) {
    return { kind: 'file', path: localPath };
  }

  const configuredUrl = (process.env.AF_RSCH_ANDROID_APK_URL ?? DEFAULT_APK_URL).trim();
  if (
    !configuredUrl ||
    configuredUrl.toLowerCase() === 'none' ||
    configuredUrl.toLowerCase() === 'false'
  ) {
    return { kind: 'disabled' };
  }

  return { kind: 'redirect', url: configuredUrl };
}

export async function HEAD() {
  const src = resolveApkSource();
  if (src.kind === 'disabled') {
    return new NextResponse(null, { status: 404 });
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

export async function GET() {
  const src = resolveApkSource();
  if (src.kind === 'disabled') {
    return NextResponse.json(
      { error: 'Android APK download is not configured on this instance.' },
      { status: 404 },
    );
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

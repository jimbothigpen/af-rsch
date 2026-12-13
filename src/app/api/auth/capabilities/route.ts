import { NextResponse } from 'next/server';
import { getLoginCapabilities } from '@agent-fabric/core/auth';
import { getAuthMode, getOidcConfig } from '@/lib/auth/config';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' };

export async function GET() {
  const cfg = getOidcConfig();
  return NextResponse.json(
    { ...getLoginCapabilities(cfg.enabled), openDev: (await getAuthMode(process.env.HOSTNAME)).mode === 'open-dev' },
    { status: 200, headers: NO_STORE },
  );
}

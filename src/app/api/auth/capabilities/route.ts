import { NextResponse } from 'next/server';
import { getLoginCapabilities } from '@agent-fabric/core/auth';
import { getOidcConfig } from '@/lib/auth/config';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' };

export async function GET() {
  return NextResponse.json(
    getLoginCapabilities(getOidcConfig().enabled),
    { status: 200, headers: NO_STORE },
  );
}

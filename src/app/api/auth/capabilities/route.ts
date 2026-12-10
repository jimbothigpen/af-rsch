import { NextResponse } from 'next/server';
import { getOidcConfig } from '@/lib/auth/config';
import { isLocalAuthEnabled } from '@/lib/auth/local';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' };

export async function GET() {
  return NextResponse.json(
    {
      oidcEnabled: getOidcConfig().enabled,
      localEnabled: isLocalAuthEnabled(),
    },
    { status: 200, headers: NO_STORE },
  );
}

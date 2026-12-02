import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export const GET = async (req: NextRequest) => {
  const ctx = await getAuthContext(req);
  return NextResponse.json(ctx, { status: 200 });
};

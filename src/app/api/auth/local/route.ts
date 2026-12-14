import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export { POST } from '@/app/api/auth/session/route';

export const GET = async () =>
  NextResponse.json(
    { error: 'method_not_allowed' },
    { status: 405, headers: { Allow: 'POST' } },
  );

import { NextResponse } from 'next/server';
import { getLocalUsersHandlers } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

function unavailable(): Response {
  return NextResponse.json(
    { error: 'local_users_unavailable', message: 'Local user store is not available' },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function GET(request: Request): Promise<Response> {
  const handlers = await getLocalUsersHandlers();
  if (!handlers) return unavailable();
  return handlers.list(request);
}

export async function POST(request: Request): Promise<Response> {
  const handlers = await getLocalUsersHandlers();
  if (!handlers) return unavailable();
  return handlers.create(request);
}

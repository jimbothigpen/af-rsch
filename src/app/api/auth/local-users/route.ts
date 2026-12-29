import { resolveLocalUsersHandlers } from '@/lib/auth/apiKeys';

export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const resolved = await resolveLocalUsersHandlers(request);
  if (!resolved.ok) return resolved.response;
  return resolved.handlers.list(request);
}

export async function POST(request: Request): Promise<Response> {
  const resolved = await resolveLocalUsersHandlers(request);
  if (!resolved.ok) return resolved.response;
  return resolved.handlers.create(request);
}

import { apiError } from '@agent-fabric/core/ops';
import { getLocalUsersHandlers } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

function unavailable(): Response {
  return apiError(
    503,
    'local_users_unavailable',
    'Local user store is not available',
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

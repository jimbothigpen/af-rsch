import { apiError } from '@agent-fabric/core/ops';
import { getLocalUsersHandlers } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const handlers = await getLocalUsersHandlers();
  if (!handlers) {
    return apiError(
      503,
      'local_users_unavailable',
      'Local user store is not available',
    );
  }
  const { id } = await context.params;
  return handlers.resetPassword(request, id);
}

import { resolveLocalUsersHandlers } from '@/lib/auth/apiKeys';

export const dynamic = 'force-dynamic';

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const resolved = await resolveLocalUsersHandlers(request);
  if (!resolved.ok) return resolved.response;
  const { id } = await context.params;
  return resolved.handlers.update(request, id);
}

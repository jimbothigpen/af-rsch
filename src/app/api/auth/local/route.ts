import { apiError } from '@agent-fabric/core/ops';

export const dynamic = 'force-dynamic';

export { POST } from '@/app/api/auth/session/route';

export const GET = async () =>
  apiError(405, 'method_not_allowed', 'Method not allowed', {
    headers: { Allow: 'POST' },
  });

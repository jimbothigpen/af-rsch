import { handleAgentRequest } from '@/lib/assistant';

export const dynamic = 'force-dynamic';

export async function PATCH(req: Request): Promise<Response> {
  return handleAgentRequest('agents', req);
}

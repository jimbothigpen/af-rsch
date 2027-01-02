import { handleAgentRequest } from '@/lib/assistant';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  return handleAgentRequest('chatCompletions', req);
}

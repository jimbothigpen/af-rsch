import { handleAgentRequest } from '@/lib/assistant';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  return handleAgentRequest('agui', req);
}

export async function POST(req: Request): Promise<Response> {
  return handleAgentRequest('agui', req);
}

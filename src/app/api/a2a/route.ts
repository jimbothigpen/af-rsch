import { handleAgentRequest } from '@/lib/assistant';
import { handleResearchStream, researchStreamRequest } from '@/lib/protocol/own';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const research = await researchStreamRequest(req);
  if (research) return handleResearchStream(req, research);
  return handleAgentRequest('a2a', req);
}

import { authorizedRagActor, handleAgentRequest } from '@/lib/assistant';
import { withOwnModels } from '@/lib/protocol/own';

export const dynamic = 'force-dynamic';

export async function GET(req: Request): Promise<Response> {
  const res = await handleAgentRequest('models', req);
  return withOwnModels(res, authorizedRagActor(req));
}

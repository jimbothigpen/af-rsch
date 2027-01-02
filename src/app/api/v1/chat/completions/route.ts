import { handleAgentRequest } from '@/lib/assistant';
import { handleOwnChat, isOwnChatRequest } from '@/lib/protocol/own';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  if (await isOwnChatRequest(req)) return handleOwnChat(req);
  return handleAgentRequest('chatCompletions', req);
}

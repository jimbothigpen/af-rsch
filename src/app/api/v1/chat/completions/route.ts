import { createChatCompletionsHandler } from '@agent-fabric/core/protocol';
import { authenticateProtocolRequest } from '@/lib/protocol/auth';
import { completeChat, streamChat } from '@/lib/protocol/chat';

export const dynamic = 'force-dynamic';

export const POST = createChatCompletionsHandler({
  authenticate: authenticateProtocolRequest,
  defaultModel: 'af-rsch-balanced',
  complete: completeChat,
  stream: streamChat,
});

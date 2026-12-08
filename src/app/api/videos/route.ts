import handleVideoSearch from '@/lib/agents/media/video';
import ModelRegistry from '@/lib/models/registry';
import { ModelWithProvider } from '@/lib/models/types';
import { resolveRoleLLM } from '@/lib/models/roles';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';

interface VideoSearchBody {
  query: string;
  chatHistory: any[];
  chatModel: ModelWithProvider;
}

export const POST = async (req: Request) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body: VideoSearchBody = await req.json();

    const registry = new ModelRegistry();

    const baseLlm = await registry.loadChatModel(
      body.chatModel.providerId,
      body.chatModel.key,
    );
    const llm = resolveRoleLLM('utility', baseLlm, registry);

    const videos = await handleVideoSearch(
      {
        chatHistory: body.chatHistory.map(([role, content]) => ({
          role: role === 'human' ? 'user' : 'assistant',
          content,
        })),
        query: body.query,
      },
      llm,
    );

    return Response.json({ videos }, { status: 200 });
  } catch (err) {
    console.error(`An error occurred while searching videos: ${err}`);
    return Response.json(
      { message: 'An error occurred while searching videos' },
      { status: 500 },
    );
  }
};

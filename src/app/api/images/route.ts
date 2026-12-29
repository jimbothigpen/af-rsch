import { apiError } from '@agent-fabric/core/ops';
import searchImages from '@/lib/agents/media/image';
import ModelRegistry from '@/lib/models/registry';
import { ModelWithProvider } from '@/lib/models/types';
import { resolveRoleLLM } from '@/lib/models/roles';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { errorFields, logger } from '@/lib/logger';

interface ImageSearchBody {
  query: string;
  chatHistory: [string, string][];
  chatModel: ModelWithProvider;
}

export const POST = async (req: Request) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<ImageSearchBody>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;

    const registry = new ModelRegistry();

    const baseLlm = await registry.loadChatModel(
      body.chatModel.providerId,
      body.chatModel.key,
    );
    const llm = resolveRoleLLM('utility', baseLlm, registry);

    const images = await searchImages(
      {
        chatHistory: body.chatHistory.map(([role, content]) => ({
          role: role === 'human' ? 'user' : 'assistant',
          content,
        })),
        query: body.query,
      },
      llm,
    );

    return Response.json({ images }, { status: 200 });
  } catch (err) {
    logger.error('An error occurred while searching images', errorFields(err));
    return apiError(
      500,
      'internal_error',
      'An error occurred while searching images',
    );
  }
};

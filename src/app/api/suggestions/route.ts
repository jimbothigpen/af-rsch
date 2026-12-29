import { apiError } from '@agent-fabric/core/ops';
import generateSuggestions from '@/lib/agents/suggestions';
import ModelRegistry from '@/lib/models/registry';
import { ModelWithProvider } from '@/lib/models/types';
import { resolveRoleLLM } from '@/lib/models/roles';
import { enforceCsrf, requireAuth } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { errorFields, logger } from '@/lib/logger';

interface SuggestionsGenerationBody {
  chatHistory: [string, string][];
  chatModel: ModelWithProvider;
}

export const POST = async (req: Request) => {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<SuggestionsGenerationBody>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;

    const registry = new ModelRegistry();

    const baseLlm = await registry.loadChatModel(
      body.chatModel.providerId,
      body.chatModel.key,
    );
    const llm = resolveRoleLLM('utility', baseLlm, registry);

    const suggestions = await generateSuggestions(
      {
        chatHistory: body.chatHistory.map(([role, content]) => ({
          role: role === 'human' ? 'user' : 'assistant',
          content,
        })),
      },
      llm,
    );

    return Response.json({ suggestions }, { status: 200 });
  } catch (err) {
    logger.error(
      'An error occurred while generating suggestions',
      errorFields(err),
    );
    return apiError(
      500,
      'internal_error',
      'An error occurred while generating suggestions',
    );
  }
};

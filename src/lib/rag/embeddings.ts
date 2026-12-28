import { createEmbedder } from '@agent-fabric/core/ai';
import { OpenAIProvider, toEmbedder } from '@agent-fabric/models';
import BaseEmbedding from '../models/base/embedding';
import { createHttpStatusError, modelSlotRunner } from '../models/roles';
import { safeFetchService } from '../utils/urlSecurity';

const EMBED_BATCH_SIZE = 16;
const EMBED_TIMEOUT_MS = 90000;

async function embedViaRoleGateway(
  texts: string[],
): Promise<{ vectors: number[][]; modelName: string } | null> {
  const slot = modelSlotRunner.getRoleSlot('embedding');
  if (!slot?.enabled || !slot.targets.length) return null;
  const candidates = await modelSlotRunner.orderedCandidates(
    'embedding',
    slot.targets,
    EMBED_TIMEOUT_MS,
  );
  return modelSlotRunner.runEntries(
    candidates.map((target) => ({ role: 'embedding', target })),
    EMBED_TIMEOUT_MS,
    async ({ endpoint }) => {
      let transportError: unknown;
      const provider = new OpenAIProvider(
        'rag-embedding',
        'RAG embedding role',
        {
          baseURL: endpoint.baseURL,
          apiKey: endpoint.apiKey || 'unused',
          customHeaders: JSON.stringify(endpoint.headers),
        },
        {
          getConfiguredModels: () => ({
            embeddingModels: [
              { key: endpoint.modelKey, name: endpoint.modelKey },
            ],
          }),
          fetchImpl: async (input, init) => {
            try {
              const response = await safeFetchService(String(input), {
                method: init?.method,
                headers: Object.fromEntries(new Headers(init?.headers)),
                body: init?.body as string,
                signal: init?.signal ?? undefined,
                timeoutMs: endpoint.timeoutMs,
              });
              if (!response.ok) {
                transportError = createHttpStatusError(response);
                response.headers.set('x-should-retry', 'false');
              }
              return response;
            } catch (error) {
              transportError = error;
              throw error;
            }
          },
        },
      );
      const result = await createEmbedder(
        toEmbedder(provider, endpoint.modelKey),
      ).embed(texts, {
        batchSize: EMBED_BATCH_SIZE,
        timeoutMs: endpoint.timeoutMs,
      });
      if (
        result.degraded ||
        result.vectors.some((vector) => !Array.isArray(vector))
      ) {
        throw (
          transportError ??
          new Error(
            result.errors.map((error) => error.reason).join('; ') ||
              'Malformed embedding response',
          )
        );
      }
      return {
        vectors: result.vectors as number[][],
        modelName: endpoint.modelKey,
      };
    },
    (_entry, error) =>
      console.warn(
        'RAG embedding target failed:',
        error instanceof Error ? error.message : error,
      ),
  );
}

export async function embedTextsForRag(
  texts: string[],
  overrideEmbedding?: BaseEmbedding<any>,
): Promise<{ vectors: number[][]; modelName: string | null }> {
  if (!texts.length) return { vectors: [], modelName: null };
  if (overrideEmbedding) {
    try {
      const result = await createEmbedder({
        model: 'active-embedding',
        async embed(request) {
          return {
            model: 'active-embedding',
            embeddings: await overrideEmbedding.embedText(request.input),
          };
        },
      }).embed(texts, {
        batchSize: EMBED_BATCH_SIZE,
        timeoutMs: EMBED_TIMEOUT_MS,
      });
      if (result.degraded)
        throw new Error(result.errors.map((error) => error.reason).join('; '));
      return {
        vectors: result.vectors as number[][],
        modelName: 'active-embedding',
      };
    } catch (error) {
      console.warn(
        'Override embedding model failed for RAG, trying configured role:',
        error instanceof Error ? error.message : error,
      );
    }
  }
  return (
    (await embedViaRoleGateway(texts)) ?? {
      vectors: texts.map(() => []),
      modelName: null,
    }
  );
}

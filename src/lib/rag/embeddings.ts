import BaseEmbedding from '../models/base/embedding';
import ModelRegistry from '../models/registry';
import {
  circuitKey,
  createHttpStatusError,
  getModelRolesConfig,
  isCircuitOpen,
  prioritizeByLlamaSlotAvailability,
  recordTargetFailure,
  recordTargetSuccess,
  resolveGatewayEndpoint,
} from '../models/roles';
import { safeFetchService } from '../utils/urlSecurity';

const EMBED_BATCH_SIZE = 16;

async function embedViaRoleGateway(
  texts: string[],
): Promise<{ vectors: number[][]; modelName: string } | null> {
  const cfg = getModelRolesConfig();
  const roleCfg = cfg.embedding;
  if (!roleCfg || !roleCfg.enabled || !roleCfg.targets.length) return null;

  const healthy = roleCfg.targets.filter(
    (t) => !isCircuitOpen(circuitKey('embedding', t)),
  );
  const candidates = await prioritizeByLlamaSlotAvailability(
    healthy.length > 0 ? healthy : roleCfg.targets,
    (t) => resolveGatewayEndpoint(t, t.timeoutMs || 90000),
  );

  for (const target of candidates) {
    const key = circuitKey('embedding', target);

    const endpoint = resolveGatewayEndpoint(target, target.timeoutMs || 90000);
    if (!endpoint) continue;

    try {
      const allVectors: number[][] = [];
      for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
        const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs);
        try {
          const res = await safeFetchService(`${endpoint.baseURL}/embeddings`, {
            method: 'POST',
            signal: controller.signal,
            headers: {
              'Content-Type': 'application/json',
              ...endpoint.headers,
            },
            body: JSON.stringify({
              model: endpoint.modelKey,
              input: batch,
            }),
          });
          if (!res.ok) {
            throw createHttpStatusError(res);
          }
          const data = await res.json();
          const items = Array.isArray(data?.data) ? data.data : [];
          const sorted = [...items].sort(
            (a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0),
          );
          if (sorted.length !== batch.length) {
            throw new Error(
              `Embedding count mismatch (${sorted.length} vs ${batch.length})`,
            );
          }
          for (const item of sorted) {
            if (!Array.isArray(item?.embedding)) {
              throw new Error('Malformed embedding response');
            }
            allVectors.push(item.embedding);
          }
        } finally {
          clearTimeout(timer);
        }
      }

      recordTargetSuccess(key);
      return {
        vectors: allVectors,
        modelName: endpoint.modelKey,
      };
    } catch (err) {
      recordTargetFailure(key, err);
      console.warn(
        `RAG embedding target "${endpoint.modelKey}" failed:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return null;
}

export async function embedTextsForRag(
  texts: string[],
  overrideEmbedding?: BaseEmbedding<any>,
): Promise<{ vectors: number[][]; modelName: string | null }> {
  if (texts.length === 0) {
    return { vectors: [], modelName: null };
  }

  if (overrideEmbedding) {
    try {
      const vectors = await overrideEmbedding.embedText(texts);
      return { vectors, modelName: 'active-embedding' };
    } catch (err) {
      console.warn(
        'Override embedding model failed for RAG, trying configured role:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  const viaRole = await embedViaRoleGateway(texts);
  if (viaRole) return viaRole;

  try {
    const registry = new ModelRegistry();
    const providers = await registry.getActiveProviders();
    for (const p of providers) {
      if (p.embeddingModels && p.embeddingModels.length > 0) {
        const modelKey = p.embeddingModels[0].key;
        const model = await registry.loadEmbeddingModel(p.id, modelKey);
        const vectors = await model.embedText(texts);
        return { vectors, modelName: modelKey };
      }
    }
  } catch (err) {
    console.warn(
      'Registry fallback embedding failed for RAG (falling back to lexical-only):',
      err instanceof Error ? err.message : err,
    );
  }

  // Fail-open: allow lexical-only indexing/search when no embedding model is available
  return {
    vectors: texts.map(() => []),
    modelName: null,
  };
}

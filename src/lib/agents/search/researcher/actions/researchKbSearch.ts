import z from 'zod';
import { ResearchAction } from '../../types';
import { searchRag, SYSTEM_ADMIN_ACTOR } from '@/lib/rag/service';
import type { Chunk } from '@/lib/types';

const schema = z.object({
  queries: z
    .array(z.string())
    .describe('Up to 3 search queries for the saved Research Knowledge Base.'),
  collection: z
    .string()
    .optional()
    .describe('Optional collection slug or ID filter.'),
});

const researchKbSearchAction: ResearchAction<typeof schema> = {
  name: 'research_kb_search',
  enabled: (config) =>
    config.sources.includes('research_kb') &&
    config.classification.classification.skipSearch === false,
  schema,
  getToolDescription: () =>
    'Hybrid vector + keyword search over saved Research Knowledge Base documents (reports, crawled URLs, files, notes). Up to 3 queries.',
  getDescription: () =>
    'Search the saved Research Knowledge Base (prior reports, crawled pages, uploaded files, notes) using up to 3 concise queries. Optionally filter by collection slug/ID.',
  execute: async (input, additionalConfig) => {
    const queries = (input.queries || []).slice(0, 3).filter(Boolean);
    if (queries.length === 0) {
      return { type: 'search_results', results: [] };
    }

    const researchBlock = additionalConfig.session.getBlock(
      additionalConfig.researchBlockId,
    );

    if (researchBlock && researchBlock.type === 'research') {
      researchBlock.data.subSteps.push({
        id: crypto.randomUUID(),
        type: 'searching',
        searching: queries,
      });
      additionalConfig.session.updateBlock(additionalConfig.researchBlockId, [
        {
          op: 'replace',
          path: '/data/subSteps',
          value: researchBlock.data.subSteps,
        },
      ]);
    }

    const actor = additionalConfig.ragActor || SYSTEM_ADMIN_ACTOR;
    const collectionFilter = input.collection || additionalConfig.ragCollection;

    const hitLists = await Promise.all(
      queries.map((q) =>
        searchRag(
          {
            query: q,
            collectionSlug: collectionFilter,
            topK: 8,
            overrideEmbedding: additionalConfig.embedding,
          },
          actor,
        ).catch(() => ({ hits: [], reranked: false })),
      ),
    );

    const seen = new Set<string>();
    const results: Chunk[] = [];

    for (const list of hitLists) {
      for (const hit of list.hits) {
        const key = `${hit.documentId}:${hit.headingPath}:${hit.content.slice(0, 80)}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const label = hit.headingPath
          ? `${hit.title} — ${hit.headingPath}`
          : hit.title;

        results.push({
          content: `[KB: ${hit.collectionName}] ${label}\n${hit.content}`,
          metadata: {
            title: label,
            url: hit.sourceUrl || `/research?doc=${hit.documentId}`,
            collection: hit.collectionSlug,
            documentId: hit.documentId,
            kind: hit.kind,
          },
        });
      }
    }

    if (researchBlock && researchBlock.type === 'research') {
      researchBlock.data.subSteps.push({
        id: crypto.randomUUID(),
        type: 'search_results',
        reading: results,
      });
      additionalConfig.session.updateBlock(additionalConfig.researchBlockId, [
        {
          op: 'replace',
          path: '/data/subSteps',
          value: researchBlock.data.subSteps,
        },
      ]);
    }

    return {
      type: 'search_results',
      results,
    };
  },
};

export default researchKbSearchAction;

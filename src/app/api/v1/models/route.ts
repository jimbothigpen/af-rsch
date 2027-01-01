import { createModelsHandler } from '@agent-fabric/core/protocol';
import { authenticateProtocolRequest } from '@/lib/protocol/auth';
import { listAccessibleCollections } from '@/lib/rag/service';

export const dynamic = 'force-dynamic';

const BASE_MODELS = [
  { id: 'af-rsch-fast', owned_by: 'af-rsch' },
  { id: 'af-rsch-balanced', owned_by: 'af-rsch' },
  { id: 'af-rsch-quality', owned_by: 'af-rsch' },
  { id: 'af-rsch-deep', owned_by: 'af-rsch' },
  { id: 'af-rsch-rag', owned_by: 'af-rsch' },
];

export const GET = createModelsHandler({
  authenticate: authenticateProtocolRequest,
  listModels: async ({ actor }) => {
    const created = Math.floor(Date.now() / 1000);
    const collections = await listAccessibleCollections(actor).catch(() => []);
    return [
      ...BASE_MODELS,
      ...collections.map((collection) => ({
        id: `af-rsch-rag:${collection.slug}`,
        created: Math.floor(new Date(collection.createdAt).getTime() / 1000) || created,
        owned_by: 'af-rsch-rag',
      })),
    ];
  },
});

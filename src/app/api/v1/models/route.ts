import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { listAccessibleCollections } from '@/lib/rag/service';

export const dynamic = 'force-dynamic';

const BASE_MODELS = [
  { id: 'af-rsch-fast', owned_by: 'af-rsch' },
  { id: 'af-rsch-balanced', owned_by: 'af-rsch' },
  { id: 'af-rsch-quality', owned_by: 'af-rsch' },
  { id: 'af-rsch-deep', owned_by: 'af-rsch' },
  { id: 'af-rsch-rag', owned_by: 'af-rsch' },
];

export async function GET(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['rsch:research:run']);
  if (!auth.ok) return auth.response;

  const created = Math.floor(Date.now() / 1000);
  const cols = await listAccessibleCollections(auth.actor).catch(() => []);

  const data = [
    ...BASE_MODELS.map((m) => ({
      id: m.id,
      object: 'model',
      created,
      owned_by: m.owned_by,
    })),
    ...cols.map((c) => ({
      id: `af-rsch-rag:${c.slug}`,
      object: 'model',
      created: Math.floor(new Date(c.createdAt).getTime() / 1000) || created,
      owned_by: 'af-rsch-rag',
    })),
  ];

  return NextResponse.json({
    object: 'list',
    data,
  });
}

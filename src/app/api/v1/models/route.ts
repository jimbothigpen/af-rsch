import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { listAccessibleCollections } from '@/lib/rag/service';

export const dynamic = 'force-dynamic';

const BASE_MODELS = [
  { id: 'vane-speed', owned_by: 'vane' },
  { id: 'vane-balanced', owned_by: 'vane' },
  { id: 'vane-quality', owned_by: 'vane' },
  { id: 'vane-rag', owned_by: 'vane' },
];

export async function GET(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['openai']);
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
      id: `vane-rag:${c.slug}`,
      object: 'model',
      created: Math.floor(new Date(c.createdAt).getTime() / 1000) || created,
      owned_by: 'vane-rag',
    })),
  ];

  return NextResponse.json({
    object: 'list',
    data,
  });
}

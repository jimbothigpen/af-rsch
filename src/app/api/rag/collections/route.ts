import { NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/session';
import {
  actorFromAuth,
  createCollection,
  ensureDefaultCollection,
  listAccessibleCollections,
} from '@/lib/rag/service';

export async function GET(req: Request) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const actor = actorFromAuth(auth);
  let collections = await listAccessibleCollections(actor);
  if (collections.length === 0) {
    await ensureDefaultCollection(actor);
    collections = await listAccessibleCollections(actor);
  }
  return NextResponse.json({ collections });
}

export async function POST(req: Request) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  try {
    const body = await req.json();
    const collection = await createCollection(
      {
        name: body?.name,
        slug: body?.slug,
        description: body?.description,
        visibility: body?.visibility,
        allowedGroups: Array.isArray(body?.allowedGroups)
          ? body.allowedGroups
          : typeof body?.allowedGroups === 'string'
            ? body.allowedGroups.split(',')
            : [],
      },
      actorFromAuth(auth),
    );
    return NextResponse.json({ collection }, { status: 201 });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to create collection' },
      { status: 400 },
    );
  }
}

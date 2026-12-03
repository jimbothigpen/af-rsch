import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { deleteCollection, updateCollection } from '@/lib/rag/service';

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireApiKeyOrSession(req, ['rag:write']);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;
    const body = await req.json();
    const collection = await updateCollection(
      id,
      {
        name: body?.name,
        description: body?.description,
        visibility: body?.visibility,
        allowedGroups: Array.isArray(body?.allowedGroups)
          ? body.allowedGroups
          : typeof body?.allowedGroups === 'string'
            ? body.allowedGroups.split(',')
            : undefined,
      },
      auth.actor,
    );
    return NextResponse.json({ collection });
  } catch (err: any) {
    const msg = err?.message || 'Failed to update collection';
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireApiKeyOrSession(req, ['rag:write']);
  if (!auth.ok) return auth.response;

  try {
    const { id } = await params;
    await deleteCollection(id, auth.actor);
    return NextResponse.json({ ok: true });
  } catch (err: any) {
    const msg = err?.message || 'Failed to delete collection';
    const status = msg.startsWith('Forbidden')
      ? 403
      : msg.includes('not found')
        ? 404
        : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

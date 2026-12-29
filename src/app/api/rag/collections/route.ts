import { enforceCsrf } from '@/lib/auth/session';
import { isPublicError, json, publicError } from '@agent-fabric/core/ops';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  createCollection,
  ensureDefaultCollection,
  listAccessibleCollections,
} from '@/lib/rag/service';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export async function GET(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['rsch:rag:read']);
  if (!auth.ok) return auth.response;

  const actor = auth.actor;
  let collections = await listAccessibleCollections(actor);
  if (collections.length === 0) {
    await ensureDefaultCollection(actor);
    collections = await listAccessibleCollections(actor);
  }
  return json({ collections });
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['rsch:rag:write']);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<
    Omit<Parameters<typeof createCollection>[0], 'allowedGroups'> & {
      allowedGroups?: string[] | string;
    }
  >(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data;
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
      auth.actor,
    );
    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/rag/collections',
      action: 'rag_collection.create',
      summary: `Created collection "${collection.name}"`,
      outcome: 'success',
    });
    return json({ collection }, 201);
  } catch (err: unknown) {
    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/rag/collections',
      action: 'rag_collection.create',
      summary: 'Failed to create collection',
      outcome: 'failure',
    });
    if (isPublicError(err)) {
      return publicError(err);
    }
    return publicError(err, { logMessage: 'Failed to create collection' });
  }
}

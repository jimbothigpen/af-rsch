import { NextResponse } from 'next/server';
import { z } from 'zod';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { decodeCursor, encodeCursor } from '@agent-fabric/core/db';
import { apiError, isPublicError, PublicError, publicError } from '@agent-fabric/core/ops';
import { requireAuth, enforceCsrf } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { actorFromAuth } from '@/lib/rag/service';
import { API_KEY_SCOPES, createApiKey, listApiKeys } from '@/lib/auth/apiKeys';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

const createKeyBodySchema = z.object({
  name: z.string({ error: 'name required' }).trim().min(1, 'name required'),
  scopes: z.array(z.string()).optional(),
  rateLimitRpm: z.number().finite().optional(),
  expiresInDays: z.number().finite().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
});

type Keyed = { id: string; createdAt: string };

/** Newest first; the id breaks ties so the order is total. */
function newestFirst(a: Keyed, b: Keyed): number {
  return (
    Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id)
  );
}

/** One keyset page. Without `limit` the whole rest is returned. */
function pageKeys<T extends Keyed>(keys: T[], params: URLSearchParams) {
  const rawLimit = params.get('limit')?.trim();
  if (rawLimit && !/^[1-9]\d*$/.test(rawLimit)) {
    throw new PublicError(400, 'invalid_limit', 'limit must be a positive integer');
  }
  const cursor = params.get('cursor')?.trim();
  const after = cursor ? decodeCursor(cursor) : null;
  const rest = keys
    .filter((key) => !after || newestFirst(after, key) < 0)
    .sort(newestFirst);
  const items = rawLimit ? rest.slice(0, Number(rawLimit)) : rest;
  const nextCursor =
    items.length < rest.length ? encodeCursor(items[items.length - 1]!) : null;
  return { items, nextCursor };
}

export async function GET(req: Request) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const actor = actorFromAuth(auth);
  const url = new URL(req.url);
  const includeAll = url.searchParams.get('all') === 'true';
  const keys = await listApiKeys(actor, includeAll);

  try {
    const { items, nextCursor } = pageKeys(keys, url.searchParams);
    return NextResponse.json({
      items,
      nextCursor,
      keys: items,
      availableScopes: API_KEY_SCOPES,
      isAdmin: auth.openDev || actor.role === 'admin',
    });
  } catch (err) {
    if (isPublicError(err)) return publicError(err);
    throw err;
  }
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<unknown>(req);
  if (!parsed.ok) return parsed.response;

  const validated = createKeyBodySchema.safeParse(parsed.data);
  if (!validated.success) {
    const msg = validated.error.issues[0]?.message || 'Invalid request body';
    return apiError(400, 'invalid_request', msg);
  }

  try {
    const body = validated.data;
    const result = await createApiKey(
      {
        name: body.name,
        scopes: body.scopes,
        rateLimitRpm: body.rateLimitRpm,
        expiresInDays: body.expiresInDays,
        expiresAt: body.expiresAt,
      },
      actorFromAuth(auth),
    );
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/keys',
      action: 'api_key.create',
      summary: `Created API key "${body.name}"`,
      outcome: 'success',
      tenantId: normalizeTenantId(auth.user?.tenantId),
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    const msg = (err as Error)?.message || 'Failed to create API key';
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/keys',
      action: 'api_key.create',
      summary: 'Failed to create API key',
      outcome: 'failure',
      tenantId: normalizeTenantId(auth.user?.tenantId),
    });
    if (msg.startsWith('Forbidden')) {
      return apiError(403, 'forbidden', 'Forbidden');
    }
    if (
      msg === 'name required' ||
      msg === 'at least one valid scope required' ||
      msg === 'invalid expiresAt'
    ) {
      return apiError(400, 'invalid_request', msg);
    }
    return apiError(500, 'internal_error', 'Failed to create API key');
  }
}

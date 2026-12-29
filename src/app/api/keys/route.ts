import { NextResponse } from 'next/server';
import { z } from 'zod';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { decodeCursor, encodeCursor } from '@agent-fabric/core/db';
import { apiError, isPublicError, publicError } from '@agent-fabric/core/ops';
import { requireAuth, enforceCsrf } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { actorFromAuth } from '@/lib/rag/service';
import {
  createApiKey,
  listApiKeys,
  type PublicApiKey,
} from '@/lib/auth/apiKeys';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

const createKeyBody = z.object({
  name: z.string().nullish(),
  scopes: z.array(z.string()).nullish(),
  rateLimitRpm: z.number().nullish(),
  expiresInDays: z.number().nullish(),
  expiresAt: z.string().nullish(),
});

type Position = { createdAt: string; id: string };

/** Newest first, by id within one instant: the order the cursor walks. */
const newestFirst = (a: Position, b: Position) =>
  Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id);

/** One keyset page of the keys. Without `limit` it is the whole rest. */
function pageKeys(keys: PublicApiKey[], params: URLSearchParams) {
  const rawLimit = params.get('limit')?.trim();
  if (rawLimit && !/^[1-9]\d*$/.test(rawLimit)) return null;
  const cursor = params.get('cursor')?.trim();
  const after = cursor ? decodeCursor(cursor) : null;
  const rest = keys
    .sort(newestFirst)
    .filter((key) => !after || newestFirst(after, key) < 0);
  const items = rawLimit ? rest.slice(0, Number(rawLimit)) : rest;
  const last = items.at(-1);
  return {
    items,
    nextCursor: last && items.length < rest.length ? encodeCursor(last) : null,
  };
}

export async function GET(req: Request) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const actor = actorFromAuth(auth);
  const params = new URL(req.url).searchParams;

  try {
    const keys = await listApiKeys(actor, params.get('all') === 'true');
    const page = pageKeys(keys, params);
    return page
      ? NextResponse.json(page)
      : apiError(400, 'invalid_limit', 'limit must be a positive integer');
  } catch (err) {
    if (isPublicError(err)) return publicError(err);
    return apiError(500, 'internal_error', 'Failed to list API keys');
  }
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;

  const checked = createKeyBody.safeParse(parsed.data);
  if (!checked.success) {
    const field = checked.error.issues[0]?.path[0];
    return apiError(
      400,
      'invalid_request',
      field === undefined
        ? 'body must be a JSON object'
        : `invalid ${String(field)}`,
    );
  }
  const body = checked.data;

  try {
    const result = await createApiKey(
      {
        name: body.name ?? '',
        scopes: body.scopes ?? undefined,
        rateLimitRpm: body.rateLimitRpm ?? undefined,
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
      summary: `Created API key "${body.name || 'unnamed'}"`,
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

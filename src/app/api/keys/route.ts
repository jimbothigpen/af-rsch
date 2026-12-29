import { NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { apiError, publicError } from '@agent-fabric/core/ops';
import { paginateList } from '@agent-fabric/core/contract';
import { z } from 'zod';

const createKeyBody = z.object({
  name: z.string(),
  scopes: z.array(z.string()).optional(),
  rateLimitRpm: z.number().finite().optional(),
  expiresInDays: z.number().finite().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
});
import { requireAuth, enforceCsrf } from '@/lib/auth/session';
import { logAuditEvent } from '@/lib/audit/logger';
import { actorFromAuth } from '@/lib/rag/service';
import { createApiKey, listApiKeys } from '@/lib/auth/apiKeys';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export async function GET(req: Request) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const actor = actorFromAuth(auth);
  const url = new URL(req.url);
  const includeAll = url.searchParams.get('all') === 'true';
  try {
    const keys = await listApiKeys(actor, includeAll);
    return NextResponse.json(paginateList(keys, url.searchParams));
  } catch (err) {
    return publicError(err);
  }
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAuth(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<unknown>(req);
  if (!parsed.ok) return parsed.response;
  const validated = createKeyBody.safeParse(parsed.data);
  if (!validated.success) return apiError(400, 'invalid_request', 'Invalid API key fields');

  try {
    const body = validated.data;
    const result = await createApiKey(
      {
        name: body?.name,
        scopes: body?.scopes,
        rateLimitRpm: body?.rateLimitRpm,
        expiresInDays: body?.expiresInDays,
        expiresAt: body?.expiresAt,
      },
      actorFromAuth(auth),
    );
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/keys',
      action: 'api_key.create',
      summary: `Created API key "${body?.name || 'unnamed'}"`,
      outcome: 'success',
      tenantId: normalizeTenantId(auth.user?.tenantId),
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err: any) {
    const msg = err?.message || 'Failed to create API key';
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

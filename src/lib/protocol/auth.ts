import { apiError } from '@agent-fabric/core/ops';
import { authorizeAgUiRequest } from '@/lib/agui';
import { authenticateApiKey, extractApiKeyFromRequest, requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import type { RagActor } from '@/lib/rag/types';

export type ProtocolServiceActor = RagActor & { authMethod?: string };

export async function authenticateProtocolRequest(req: Request): Promise<ProtocolServiceActor | Response> {
  const auth = await requireApiKeyOrSession(req, [
    'rsch:research:run',
    'rsch:data:read',
  ]);
  if (!auth.ok) return auth.response;
  return { ...auth.actor, ...(auth.apiKey ? { authMethod: 'api_key' } : {}) };
}

export async function authenticateAgUiRequest(req: Request): Promise<ProtocolServiceActor | Response> {
  if (req.method !== 'GET') {
    const auth = await authorizeAgUiRequest(req);
    if (!auth.ok) return auth.response;
    return { ...auth.actor, ...(auth.apiKey ? { authMethod: 'api_key' } : {}) };
  }
  if (!extractApiKeyFromRequest(req)) return nullActor(req);
  const check = await authenticateApiKey(req);
  if (check.ok) return { ...check.actor, authMethod: check.authMethod };
  if (check.fromIntrospection && (check.status === 503 || check.status === 429)) {
    return apiError(check.status, check.status === 503 ? 'auth_unavailable' : 'rate_limited', check.error, { headers: check.headers, retryAfter: check.status === 429 ? Number(check.headers?.['Retry-After']) || 1 : undefined });
  }
  const code = check.status === 403 ? check.error === 'user account is disabled' ? 'account_disabled' : 'forbidden' : check.error === 'missing api key' ? 'missing_token' : check.error === 'api key expired' ? 'expired' : check.error === 'api key revoked' ? 'revoked' : check.error === 'invalid api key' ? 'invalid_token' : 'unauthorized';
  return apiError(check.status, code, check.error, { headers: check.headers });
}

async function nullActor(req: Request): Promise<ProtocolServiceActor | Response> {
  const auth = await requireApiKeyOrSession(req);
  return auth.ok ? auth.actor : auth.response;
}

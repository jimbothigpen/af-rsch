import type {
  ProtocolAction,
  ProtocolActor,
  ProtocolAuditEvent,
} from '@agent-fabric/core/protocol';
import { apiError } from '@agent-fabric/core/ops';
import {
  requireApiKeyOrSession,
  type ApiKeyScope,
  type PublicApiKey,
} from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import type { RagActor } from '@/lib/rag/types';

export interface ProtocolRagActor extends ProtocolActor {
  ragActor: RagActor;
  apiKey?: PublicApiKey;
}

const PROTOCOL_AUDIT_ACTIONS: Record<ProtocolAction, string> = {
  'chat.completions': 'chat.run',
  'models.list': 'models.read',
  'agui.discover': 'agui.read',
  'agui.run': 'agui.run',
};

/**
 * Authenticates a protocol route request via API key (with optional required scopes)
 * or browser session, returning either the protocol actor or a refusal Response.
 */
export async function authenticateProtocolActor(
  request: Request,
  options?: {
    requiredScopes?: ApiKeyScope[];
    map503ToAuthUnavailable?: boolean;
  },
): Promise<ProtocolRagActor | Response> {
  const auth = await requireApiKeyOrSession(request, options?.requiredScopes);
  if (!auth.ok) {
    if (options?.map503ToAuthUnavailable && auth.response.status === 503) {
      const body = await auth.response.clone().json().catch(() => null);
      const message =
        typeof body?.message === 'string' && body.message
          ? body.message
          : 'Authentication unavailable';
      const retryAfter = Number(auth.response.headers.get('Retry-After')) || 1;
      return apiError(503, 'auth_unavailable', message, { retryAfter });
    }
    return auth.response;
  }

  return {
    subject: auth.actor.subject ?? undefined,
    tenantId: auth.actor.tenantId,
    authMethod: auth.apiKey ? 'api_key' : 'session',
    roles: auth.actor.role === 'admin' ? ['admin'] : [],
    scopes: auth.apiKey ? auth.actor.scopes : undefined,
    ragActor: auth.actor,
    apiKey: auth.apiKey,
  };
}

/** Records a protocol handler audit event through the service audit logger. */
export function recordProtocolAudit(event: ProtocolAuditEvent): void {
  logAuditEvent({
    actor: event.subject ?? 'anonymous',
    authMethod: event.authMethod ?? 'unknown',
    resource: 'protocol',
    action: PROTOCOL_AUDIT_ACTIONS[event.action],
    summary: `${event.action} (${event.status}, ${event.durationMs}ms${event.error ? `, ${event.error}` : ''})`,
    outcome: event.ok
      ? 'success'
      : event.status === 401 || event.status === 403
        ? 'denied'
        : 'failure',
    tenantId: event.tenantId,
  });
}

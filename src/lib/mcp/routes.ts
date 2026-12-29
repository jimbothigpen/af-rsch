/** Core's handlers for `/api/mcp-servers`, with this service's sign-in, CSRF rule and audit log. */

import { normalizeTenantId } from '@agent-fabric/core/auth';
import { createMcpServerHandlers, createMcpServerRegistry } from '@agent-fabric/core/mcp';
import { apiError } from '@agent-fabric/core/ops';
import { logAuditEvent } from '@/lib/audit/logger';
import { hasScopes, requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { getOidcConfig } from '@/lib/auth/config';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { connectDb, getCoreDbClient } from '@/lib/db/client';
import { errorFields, logger } from '@/lib/logger';

/** An API key needs one of these; sessions are left to core's rules. */
const API_KEY_SCOPES = ['rsch:search:read', 'rsch:config:write', 'rsch:admin'] as const;

/** Generic 503 response returned when the MCP server store cannot connect. */
export function mcpServerUnavailable(): Response {
  return apiError(503, 'service_unavailable', 'MCP server service unavailable', {
    headers: { 'cache-control': 'no-store' },
  });
}

export async function mcpServerHandlers() {
  try {
    await connectDb();
  } catch (error) {
    logger.error('MCP server database connection failed', errorFields(error));
    return null;
  }
  return createMcpServerHandlers({
    store: createMcpServerRegistry(getCoreDbClient()),
    service: 'rsch',
    authorize: async (req) => {
      const auth = await requireApiKeyOrSession(req);
      if (!auth.ok) return auth.response;
      const { userId, tenantId, role, groups, scopes } = auth.actor;
      if (auth.apiKey && !API_KEY_SCOPES.some((scope) => hasScopes(scopes ?? [], [scope]).ok)) {
        return apiError(403, 'forbidden', `Requires one of the scopes: ${API_KEY_SCOPES.join(', ')}`);
      }
      return {
        subject: userId ?? undefined,
        tenantId: normalizeTenantId(tenantId),
        roles: [role],
        scopes: scopes ? [...scopes] : undefined,
        groups,
        authMethod: auth.apiKey ? 'api_key' : auth.actor.oidcEnabled ? 'oidc_session' : 'local',
      };
    },
    csrf: {
      sessionCookieName: SESSION_COOKIE_NAME,
      publicUrl: getOidcConfig().publicUrl || undefined,
      prefersBearer: false,
    },
    audit: async (entry) =>
      logAuditEvent({
        actor: entry.actor ?? null,
        authMethod: entry.authMethod ?? 'local',
        resource: '/api/mcp-servers',
        action: entry.action,
        summary: entry.summary ?? entry.action,
        outcome: 'success',
        tenantId: entry.tenantId ?? undefined,
      }),
    onError: (error, { step }) =>
      logger.warn('MCP server request failed', { step, ...errorFields(error) }),
  });
}

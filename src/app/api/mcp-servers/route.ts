import { normalizeTenantId } from '@agent-fabric/core/auth';
import { enforceCsrf } from '@/lib/auth/session';
import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import { dbRepo } from '@/lib/db';
import {
  createMcpClientServer,
  isMcpServerAccessibleToActor,
  listMcpClientServers,
  McpClientServerRecord,
  normalizeMcpScope,
  redactMcpServer,
} from '@/lib/mcp/client';
import { validateScrapeUrl } from '@/lib/utils/urlSecurity';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

function isActorAdmin(actor: { role: string }): boolean {
  return actor.role === 'admin';
}

function serializeServerForActor(
  srv: McpClientServerRecord,
  actor: { userId?: string | null; role: string },
  userOverrides: Record<string, boolean>,
) {
  const admin = isActorAdmin(actor);
  const isOwner =
    srv.scope === 'user' &&
    Boolean(actor.userId && srv.ownerUserId === actor.userId);
  const canEdit = admin || isOwner;
  const redacted = redactMcpServer(srv);

  const hasUserOverride = Object.prototype.hasOwnProperty.call(
    userOverrides,
    srv.id,
  );
  const userDefaultEnabled =
    srv.scope === 'global_required'
      ? true
      : hasUserOverride
        ? Boolean(userOverrides[srv.id])
        : srv.defaultEnabled;

  return {
    id: redacted.id,
    name: redacted.name,
    url: canEdit ? redacted.url : '',
    enabled: redacted.enabled,
    scope: redacted.scope,
    ownerUserId: canEdit ? redacted.ownerUserId : null,
    defaultEnabled: redacted.defaultEnabled,
    userDefaultEnabled,
    effectiveDefault:
      redacted.scope === 'global_required' ? true : userDefaultEnabled,
    authHeaderName: canEdit ? redacted.authHeaderName : '',
    authHeader: canEdit ? redacted.authHeader : '',
    hasAuthHeader: canEdit ? redacted.hasAuthHeader : false,
    allowedTools: redacted.allowedTools,
    allowedGroups: admin ? redacted.allowedGroups : [],
    timeoutMs: redacted.timeoutMs,
    isOwner,
    canEdit,
    createdAt: redacted.createdAt,
    updatedAt: redacted.updatedAt,
  };
}

export async function GET(req: Request) {
  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  const admin = isActorAdmin(auth.actor);
  const callerTenantId = normalizeTenantId(auth.actor.tenantId);
  const all = await listMcpClientServers();

  let userOverrides: Record<string, boolean> = {};
  if (auth.actor.userId) {
    const user = await dbRepo.findUserById(auth.actor.userId);
    const raw = user?.preferences?.mcpDefaultServerIds;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      userOverrides = raw as Record<string, boolean>;
    }
  }

  const visible = all.filter((srv) => {
    if (normalizeTenantId(srv.tenantId) !== callerTenantId) return false;
    if (admin) {
      // Admins see all global servers in their tenant + their own personal servers
      if (srv.scope !== 'user') return true;
      return isMcpServerAccessibleToActor(srv, auth.actor, true);
    }
    // Regular users see enabled accessible global servers + all their own personal servers
    if (srv.scope === 'user') {
      return isMcpServerAccessibleToActor(srv, auth.actor, true);
    }
    return isMcpServerAccessibleToActor(srv, auth.actor, false);
  });

  return NextResponse.json({
    servers: visible.map((srv) =>
      serializeServerForActor(srv, auth.actor, userOverrides),
    ),
    isAdmin: admin,
  });
}

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<any>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data || {};
    const admin = isActorAdmin(auth.actor);
    const requestedScope = normalizeMcpScope(body.scope);
    const scope = admin ? requestedScope : 'user';

    if (scope === 'user' && !auth.actor.userId) {
      return NextResponse.json(
        { error: 'Authenticated user required to add personal MCP servers' },
        { status: 401 },
      );
    }

    const urlCheck = await validateScrapeUrl(String(body.url ?? '').trim());
    if (!urlCheck.allowed) {
      return NextResponse.json(
        { error: urlCheck.reason || 'MCP server URL is not allowed' },
        { status: 400 },
      );
    }

    const created = await createMcpClientServer({
      name: body.name,
      url: body.url,
      enabled: body.enabled,
      authHeaderName: body.authHeaderName,
      authHeader: body.authHeader,
      allowedTools: body.allowedTools,
      allowedGroups: admin && scope !== 'user' ? body.allowedGroups : [],
      timeoutMs: body.timeoutMs,
      scope,
      ownerUserId: scope === 'user' ? (auth.actor.userId ?? null) : null,
      defaultEnabled: body.defaultEnabled,
      tenantId: normalizeTenantId(auth.actor.tenantId),
    });

    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/mcp-servers',
      action: 'create',
      summary: `Created MCP server "${created.name}" (scope: ${scope})`,
      outcome: 'success',
      tenantId: auth.actor.tenantId,
    });

    return NextResponse.json(
      { server: serializeServerForActor(created, auth.actor, {}) },
      { status: 201 },
    );
  } catch (err: any) {
    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/mcp-servers',
      action: 'create',
      summary: 'Failed to create MCP server',
      outcome: 'failure',
      tenantId: auth.actor.tenantId,
    });
    return NextResponse.json(
      { error: err?.message || 'Failed to add MCP server' },
      { status: 400 },
    );
  }
}

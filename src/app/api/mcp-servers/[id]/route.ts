import { normalizeTenantId } from '@agent-fabric/core/auth';
import { enforceCsrf } from '@/lib/auth/session';
import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { logAuditEvent } from '@/lib/audit/logger';
import { dbRepo } from '@/lib/db';
import {
  deleteMcpClientServer,
  getMcpClientServerById,
  isMcpServerAccessibleToActor,
  normalizeMcpScope,
  redactMcpServer,
  updateMcpClientServer,
} from '@/lib/mcp/client';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

function isActorAdmin(actor: { role: string }): boolean {
  return actor.role === 'admin';
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const parsed = await parseJsonBody<any>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const existing = await getMcpClientServerById(id);
    if (
      !existing ||
      normalizeTenantId(existing.tenantId) !== normalizeTenantId(auth.actor.tenantId)
    ) {
      return NextResponse.json(
        { error: 'MCP server not found' },
        { status: 404 },
      );
    }

    const body = parsed.data || {};
    const admin = isActorAdmin(auth.actor);
    const isOwner =
      existing.scope === 'user' &&
      Boolean(
        auth.actor.userId && existing.ownerUserId === auth.actor.userId,
      );
    const canEdit = admin || isOwner;

    // Personal default preference toggle on an accessible global_optional server
    if (
      body.userDefaultEnabled !== undefined &&
      existing.scope === 'global_optional' &&
      isMcpServerAccessibleToActor(existing, auth.actor, false)
    ) {
      if (auth.actor.userId) {
        const user = await dbRepo.findUserById(auth.actor.userId);
        const prevMap =
          user?.preferences?.mcpDefaultServerIds &&
          typeof user.preferences.mcpDefaultServerIds === 'object'
            ? {
                ...(user.preferences.mcpDefaultServerIds as Record<
                  string,
                  boolean
                >),
              }
            : {};
        prevMap[id] = Boolean(body.userDefaultEnabled);
        await dbRepo.updateUserSettings(auth.actor.userId, {
          preferences: { mcpDefaultServerIds: prevMap },
        });
      } else if (admin) {
        await updateMcpClientServer(id, {
          defaultEnabled: Boolean(body.userDefaultEnabled),
        });
      }

      const keys = Object.keys(body).filter((k) => k !== 'userDefaultEnabled');
      if (keys.length === 0) {
        logAuditEvent({
          actor: auth.actor.userId,
          authMethod: auth.apiKey
            ? 'api_key'
            : auth.actor.oidcEnabled
              ? 'oidc_session'
              : 'local',
          resource: '/api/mcp-servers/[id]',
          action: 'update',
          summary: `Updated userDefaultEnabled=${Boolean(body.userDefaultEnabled)} for MCP server "${id}"`,
          outcome: 'success',
          tenantId: auth.actor.tenantId,
        });
        return NextResponse.json({
          ok: true,
          id,
          userDefaultEnabled: Boolean(body.userDefaultEnabled),
        });
      }
    }

    if (!canEdit) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const patch: Record<string, any> = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.url !== undefined) patch.url = body.url;
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    if (body.authHeaderName !== undefined)
      patch.authHeaderName = body.authHeaderName;
    if (body.authHeader !== undefined) patch.authHeader = body.authHeader;
    if (body.allowedTools !== undefined) patch.allowedTools = body.allowedTools;
    if (body.timeoutMs !== undefined) patch.timeoutMs = body.timeoutMs;
    if (body.defaultEnabled !== undefined)
      patch.defaultEnabled = body.defaultEnabled;

    if (admin) {
      if (body.scope !== undefined && existing.scope !== 'user') {
        const nextScope = normalizeMcpScope(body.scope);
        if (nextScope !== 'user') {
          patch.scope = nextScope;
        }
      }
      if (body.allowedGroups !== undefined && existing.scope !== 'user') {
        patch.allowedGroups = body.allowedGroups;
      }
    }

    const updated = await updateMcpClientServer(id, patch);
    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/mcp-servers/[id]',
      action: 'update',
      summary: `Updated MCP server "${id}"`,
      outcome: 'success',
      tenantId: auth.actor.tenantId,
    });
    return NextResponse.json({ server: redactMcpServer(updated) });
  } catch (err: any) {
    logAuditEvent({
      actor: auth.actor.userId,
      authMethod: auth.apiKey
        ? 'api_key'
        : auth.actor.oidcEnabled
          ? 'oidc_session'
          : 'local',
      resource: '/api/mcp-servers/[id]',
      action: 'update',
      summary: `Failed to update MCP server "${id}"`,
      outcome: 'failure',
      tenantId: auth.actor.tenantId,
    });
    return NextResponse.json(
      { error: err?.message || 'Failed to update MCP server' },
      { status: 400 },
    );
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireApiKeyOrSession(req, ['search']);
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const existing = await getMcpClientServerById(id);
  if (
    !existing ||
    normalizeTenantId(existing.tenantId) !== normalizeTenantId(auth.actor.tenantId)
  ) {
    return NextResponse.json(
      { error: 'MCP server not found' },
      { status: 404 },
    );
  }

  const admin = isActorAdmin(auth.actor);
  const isOwner =
    existing.scope === 'user' &&
    Boolean(auth.actor.userId && existing.ownerUserId === auth.actor.userId);

  if (!admin && !isOwner) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  await deleteMcpClientServer(id);
  logAuditEvent({
    actor: auth.actor.userId,
    authMethod: auth.apiKey
      ? 'api_key'
      : auth.actor.oidcEnabled
        ? 'oidc_session'
        : 'local',
    resource: '/api/mcp-servers/[id]',
    action: 'delete',
    summary: `Deleted MCP server "${id}"`,
    outcome: 'success',
    tenantId: auth.actor.tenantId,
  });
  return NextResponse.json({ ok: true });
}

import { normalizeTenantId } from '@agent-fabric/core/auth';
import { enforceCsrf } from '@/lib/auth/session';
import { NextResponse } from 'next/server';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { isRedactedSecret } from '@/lib/config/secrets';
import {
  getMcpClientServerById,
  testExternalMcpServer,
} from '@/lib/mcp/client';
import { validateScrapeUrl } from '@/lib/utils/urlSecurity';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

function isActorAdmin(actor: { role: string }): boolean {
  return actor.role === 'admin';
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
    let authHeader = body.authHeader;
    let url = body.url;
    let authHeaderName = body.authHeaderName;
    let timeoutMs = body.timeoutMs;
    const serverId = body.id ? String(body.id) : undefined;

    if (serverId) {
      const existing = await getMcpClientServerById(serverId);
      if (
        !existing ||
        normalizeTenantId(existing.tenantId) !== normalizeTenantId(auth.actor.tenantId)
      ) {
        return NextResponse.json(
          { ok: false, error: 'MCP server not found' },
          { status: 404 },
        );
      }
      const admin = isActorAdmin(auth.actor);
      const isOwner =
        existing.scope === 'user' &&
        Boolean(
          auth.actor.userId && existing.ownerUserId === auth.actor.userId,
        );
      if (!admin && !isOwner) {
        return NextResponse.json(
          { ok: false, error: 'Forbidden' },
          { status: 403 },
        );
      }
      const callerUrl = url ? String(url).trim() : '';
      const urlChanged = Boolean(callerUrl && callerUrl !== existing.url);
      url = callerUrl || existing.url;
      authHeaderName = authHeaderName || existing.authHeaderName;
      timeoutMs = timeoutMs || existing.timeoutMs;
      if (!authHeader || isRedactedSecret(authHeader)) {
        authHeader = urlChanged ? '' : existing.authHeader;
      }
    }

    if (!url || !/^https?:\/\//i.test(String(url))) {
      return NextResponse.json(
        { ok: false, error: 'Valid http(s) URL required' },
        { status: 400 },
      );
    }

    const urlCheck = await validateScrapeUrl(String(url));
    if (!urlCheck.allowed) {
      return NextResponse.json(
        { ok: false, error: urlCheck.reason || 'MCP server URL is not allowed' },
        { status: 400 },
      );
    }

    const result = await testExternalMcpServer({
      id: serverId,
      url: String(url),
      authHeaderName,
      authHeader,
      timeoutMs,
    });
    return NextResponse.json(result, { status: result.ok ? 200 : 400 });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Test failed' },
      { status: 400 },
    );
  }
}

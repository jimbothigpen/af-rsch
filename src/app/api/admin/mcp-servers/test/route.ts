import { NextResponse } from 'next/server';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { requireAdmin, enforceCsrf } from '@/lib/auth/session';
import {
  getMcpClientServerById,
  testExternalMcpServer,
} from '@/lib/mcp/client';
import { isRedactedSecret } from '@/lib/config/secrets';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export async function POST(req: Request) {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<any>(req);
  if (!parsed.ok) return parsed.response;

  try {
    const body = parsed.data || {};
    let authHeader = typeof body.authHeader === 'string' ? body.authHeader : '';
    let url = typeof body.url === 'string' ? body.url : '';
    let authHeaderName = body.authHeaderName || 'Authorization';
    let timeoutMs = Number(body.timeoutMs) || 10000;
    const serverId = body.id ? String(body.id) : undefined;

    if (serverId) {
      const existing = await getMcpClientServerById(serverId);
      if (
        !existing ||
        normalizeTenantId(existing.tenantId) !==
          normalizeTenantId(auth.user?.tenantId)
      ) {
        return NextResponse.json(
          { ok: false, error: 'MCP server not found' },
          { status: 404 },
        );
      }

      const callerUrl = url.trim();
      const urlChanged = Boolean(callerUrl && callerUrl !== existing.url);
      url = callerUrl || existing.url;
      authHeaderName =
        body.authHeaderName || existing.authHeaderName || 'Authorization';
      timeoutMs = Number(body.timeoutMs) || existing.timeoutMs || 10000;
      if (!authHeader || isRedactedSecret(authHeader)) {
        authHeader = urlChanged ? '' : existing.authHeader || '';
      }
    }

    const res = await testExternalMcpServer({
      url: String(url || ''),
      authHeaderName,
      authHeader,
      timeoutMs,
    });
    return NextResponse.json(res, { status: res.ok ? 200 : 502 });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Test failed' },
      { status: 500 },
    );
  }
}

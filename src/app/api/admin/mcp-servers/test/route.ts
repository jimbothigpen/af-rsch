import { NextResponse } from 'next/server';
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
    const body = parsed.data;
    let authHeader = typeof body?.authHeader === 'string' ? body.authHeader : '';
    if (body?.id && isRedactedSecret(authHeader)) {
      const existing = await getMcpClientServerById(body.id);
      authHeader = existing?.authHeader || '';
    }

    const res = await testExternalMcpServer({
      url: String(body?.url || ''),
      authHeaderName: body?.authHeaderName || 'Authorization',
      authHeader,
      timeoutMs: Number(body?.timeoutMs) || 10000,
    });
    return NextResponse.json(res, { status: res.ok ? 200 : 502 });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Test failed' },
      { status: 500 },
    );
  }
}

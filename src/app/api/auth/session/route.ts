import { NextResponse } from 'next/server';
import { apiError } from '@agent-fabric/core/ops';
import {
  normalizeTenantId,
  toPublicLocalUser,
} from '@agent-fabric/core/auth';
import {
  getLocalUserStore,
  resolveLocalUserBySubject,
} from '@/lib/auth/local';
import { handleLogoutRequest } from '@/lib/auth/logout';
import {
  authenticateLocalSession,
  getAuthContext,
  getSessionManager,
} from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store, max-age=0' } as const;

function noStore(json: Record<string, unknown>, status = 200, extra?: HeadersInit) {
  const headers = new Headers(NO_STORE_HEADERS);
  if (extra) {
    new Headers(extra).forEach((v, k) => headers.append(k, v));
  }
  return NextResponse.json(json, { status, headers });
}

export async function GET(req: Request): Promise<Response> {
  const manager = getSessionManager();
  const payload = await manager.get(req);
  if (payload?.data?.authMethod === 'local') {
    const localActor = await authenticateLocalSession(req);
    if (!localActor?.subject) {
      const headers = new Headers(NO_STORE_HEADERS);
      headers.append('set-cookie', await manager.destroy(req));
      const base = apiError(401, 'unauthorized', 'Authentication required', {
        headers,
      });
      const body = (await base.json()) as Record<string, unknown>;
      return NextResponse.json(
        { authenticated: false, ...body },
        { status: base.status, headers: base.headers },
      );
    }
    const store = await getLocalUserStore();
    const record = store
      ? await resolveLocalUserBySubject(
          store,
          localActor.subject,
          localActor.tenantId,
          process.env,
          { authMethod: localActor.authMethod },
        )
      : null;
    return noStore({
      authenticated: true,
      user: record ? toPublicLocalUser(record) : null,
      actor: {
        subject: localActor.subject,
        tenantId: normalizeTenantId(localActor.tenantId),
        authMethod: 'local',
        roles: localActor.roles ?? ['user'],
      },
    });
  }

  const ctx = await getAuthContext(req);
  if (!ctx.authenticated || !ctx.user) {
    return noStore({ authenticated: false, openDev: ctx.openDev });
  }
  return noStore({
    authenticated: true,
    user: ctx.user,
    actor: {
      subject: ctx.user.id,
      tenantId: ctx.user.tenantId,
      authMethod: 'oidc',
      roles: [ctx.user.role],
    },
  });
}

export async function DELETE(req: Request): Promise<Response> {
  const postReq =
    req.method === 'POST'
      ? req
      : new Request(req.url, { method: 'POST', headers: req.headers });
  return handleLogoutRequest(postReq);
}

import { createLogoutHandler } from '@agent-fabric/core/auth';
import { getOidcConfig } from '@/lib/auth/config';
import { getLocalUserStore } from '@/lib/auth/local';
import {
  SESSION_COOKIE_NAME,
  destroyAuthSession,
  enforceCsrf,
  getSessionManager,
} from '@/lib/auth/session';

export async function handleLogoutRequest(req: Request): Promise<Response> {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  // Destroy OIDC opaque session if present
  const cookieHeader = req.headers.get('cookie') ?? '';
  const prefix = `${SESSION_COOKIE_NAME}=`;
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const rawToken = decodeURIComponent(trimmed.slice(prefix.length));
      if (rawToken) {
        await destroyAuthSession(rawToken);
      }
      break;
    }
  }

  const publicUrl =
    getOidcConfig().publicUrl || process.env.PUBLIC_URL || undefined;
  const manager = getSessionManager();
  let store = null;
  try {
    store = await getLocalUserStore();
  } catch {
    // ignore store init errors during logout; cookie is still cleared
  }

  const handler = store
    ? createLogoutHandler({
        service: 'af-rsch',
        publicUrl,
        revokeSession: {
          sessionManager: manager,
          store,
        },
      })
    : createLogoutHandler({
        service: 'af-rsch',
        publicUrl,
      });

  return handler(req);
}

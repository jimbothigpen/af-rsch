import { createLogoutHandler } from '@agent-fabric/core/auth';
import { getOidcConfig } from '@/lib/auth/config';
import { getLocalUserStore } from '@/lib/auth/local';
import {
  enforceCsrf,
  getSessionManager,
} from '@/lib/auth/session';
import { getEnvOrFile } from '@/lib/config/env';

export async function handleLogoutRequest(req: Request): Promise<Response> {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const publicUrl =
    getOidcConfig().publicUrl || getEnvOrFile('PUBLIC_URL') || undefined;
  const manager = getSessionManager();
  let store = null;
  try {
    store = await getLocalUserStore();
  } catch {
    // ignore store init errors during logout; cookie is still cleared
  }

  // Revokes this session in the store. For a DB-backed local user core also
  // ends their other sessions.
  const handler = createLogoutHandler({
    service: 'af-rsch',
    publicUrl,
    sessionManager: manager,
    revokeSession: store ? { sessionManager: manager, store } : undefined,
  });

  return handler(req);
}

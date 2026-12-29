import {
  authenticateLocalUser,
  createLocalLoginHandler,
  createLocalLoginThrottler,
} from '@agent-fabric/core/auth';
import { getEnvOrFile } from '@agent-fabric/core/config';
import { getOidcConfig } from '@/lib/auth/config';
import { dummyVerifyParams, getLocalUserStore } from '@/lib/auth/local';
import { getSessionManager } from '@/lib/auth/session';
import { errorFields, logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

/**
 * Shared brute-force guard. Without a trusted client IP, attempts are counted
 * per username.
 */
const localLoginThrottler = createLocalLoginThrottler();

export async function POST(req: Request): Promise<Response> {
  return createLocalLoginHandler({
    sessions: getSessionManager(),
    throttle: localLoginThrottler,
    publicUrl: getOidcConfig().publicUrl || getEnvOrFile('PUBLIC_URL') || null,
    verify: async ({ username, password, tenantId }) => {
      const store = await getLocalUserStore();
      if (!store) return null;
      return authenticateLocalUser(
        store,
        { username: username.trim(), password, tenantId },
        { tenantId, dummyParams: dummyVerifyParams() },
      );
    },
    onError: (err) => logger.error('Local sign-in failed', errorFields(err)),
  })(req);
}

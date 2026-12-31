import { createOidcTestHandler } from '@agent-fabric/core/auth';
import { requireSessionOrAdminKey } from '@/lib/auth/apiKeys';
import { getOidcConfig } from '@/lib/auth/config';
import { requireAdmin, SESSION_COOKIE_NAME } from '@/lib/auth/session';
import { errorFields, logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export const POST = (request: Request) =>
  createOidcTestHandler({
    // Admin session or `rsch:admin` key; other keys are refused.
    authorize: async (req) => {
      const auth = await requireSessionOrAdminKey(req, requireAdmin);
      return auth.ok ? true : auth.response;
    },
    csrf: {
      sessionCookieName: SESSION_COOKIE_NAME,
      publicUrl: getOidcConfig().publicUrl || undefined,
      prefersBearer: false,
    },
    onError: (error) => logger.warn('OIDC discovery test failed', errorFields(error)),
  })(request);

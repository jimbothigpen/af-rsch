import { createActor } from '@agent-fabric/core/auth';
import { createModelRoleRoutes } from '@agent-fabric/models';
import { requireApiKeyOrSession } from '@/lib/auth/apiKeys';
import { getOidcConfig } from '@/lib/auth/config';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import configManager from '@/lib/config';
import ModelRegistry from '@/lib/models/registry';
import { roleCatalogue } from '@/lib/models/roles';

export const dynamic = 'force-dynamic';

function handler() {
  return createModelRoleRoutes({
    roles: roleCatalogue,
    registry: new ModelRegistry(),
    service: 'rsch',
    authorize: async (req) => {
      const auth = await requireApiKeyOrSession(req);
      if (!auth.ok) return auth.response;
      const { actor } = auth;
      return createActor({
        subject: actor.subject ?? undefined,
        tenantId: actor.tenantId,
        roles: [actor.role],
        scopes: actor.scopes ? [...actor.scopes] : undefined,
        authMethod: auth.apiKey ? 'api_key' : 'session',
      });
    },
    csrf: {
      sessionCookieName: SESSION_COOKIE_NAME,
      publicUrl: getOidcConfig().publicUrl || undefined,
      prefersBearer: false,
    },
  });
}

export const POST = async (req: Request) => {
  await configManager.hydrateFromDatabase(true);
  roleCatalogue.invalidate();
  return handler()(req);
};

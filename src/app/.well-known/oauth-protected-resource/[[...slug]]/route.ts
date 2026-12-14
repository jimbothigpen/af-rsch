import {
  createProtectedResourceMetadataHandler,
  resolveOAuthAuthorizationServer,
} from '@agent-fabric/core/mcp';
import { API_KEY_SCOPES } from '@/lib/auth/apiKeys';

export const dynamic = 'force-dynamic';

function buildHandler() {
  const authorizationServer = resolveOAuthAuthorizationServer();
  const publicBase = (
    process.env.PUBLIC_URL?.trim() ||
    process.env.AF_RSCH_PUBLIC_URL?.trim() ||
    ''
  ).replace(/\/+$/, '');
  return createProtectedResourceMetadataHandler({
    resourceName: 'af-rsch',
    scopesSupported: [...API_KEY_SCOPES],
    ...(publicBase ? { resource: `${publicBase}/api/mcp` } : {}),
    ...(authorizationServer ? { authorizationServer } : {}),
  });
}

export function GET(request: Request): Response {
  return buildHandler()(request);
}

export function HEAD(request: Request): Response {
  return buildHandler()(request);
}

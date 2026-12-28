import {
  createProtectedResourceMetadataHandler,
  resolveOAuthAuthorizationServer,
} from '@agent-fabric/core/mcp';
import { apiError } from '@agent-fabric/core/ops';
import { API_KEY_SCOPES } from '@/lib/auth/apiKeys';
import { getEnvOrFile } from '@/lib/config/env';

export const dynamic = 'force-dynamic';

function isValidResourceSlug(slug: string[] | undefined): boolean {
  const parts = slug ?? [];
  return (
    parts.length === 0 ||
    (parts.length === 2 && parts[0] === 'api' && parts[1] === 'mcp')
  );
}

function buildHandler() {
  const authorizationServer = resolveOAuthAuthorizationServer();
  const publicBase = (
    getEnvOrFile('PUBLIC_URL', '') ||
    getEnvOrFile('AF_RSCH_PUBLIC_URL', '') ||
    ''
  ).replace(/\/+$/, '');
  return createProtectedResourceMetadataHandler({
    resourceName: 'af-rsch',
    scopesSupported: [...API_KEY_SCOPES],
    ...(publicBase ? { resource: `${publicBase}/api/mcp` } : {}),
    ...(authorizationServer ? { authorizationServer } : {}),
  });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ slug?: string[] }> },
): Promise<Response> {
  const { slug } = await context.params;
  if (!isValidResourceSlug(slug)) {
    return apiError(404, 'not_found', 'Not found');
  }
  return buildHandler()(request);
}

export async function HEAD(
  request: Request,
  context: { params: Promise<{ slug?: string[] }> },
): Promise<Response> {
  const { slug } = await context.params;
  if (!isValidResourceSlug(slug)) {
    const res = apiError(404, 'not_found', 'Not found');
    return new Response(null, { status: res.status, headers: res.headers });
  }
  return buildHandler()(request);
}

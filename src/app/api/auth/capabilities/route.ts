import { NextResponse } from 'next/server';
import {
  createLoginCapabilitiesHandler,
  getLoginCapabilities,
  type RouteLoginCapabilities,
} from '@agent-fabric/core/auth';
import { getAuthMode, getOidcConfig } from '@/lib/auth/config';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store, max-age=0' };

/**
 * Core's `{ local, oidc, bootstrap }`. OIDC follows the saved settings. The
 * service has no first-run sign-up, so there is no user store for `bootstrap`.
 */
const coreCapabilities = createLoginCapabilitiesHandler({
  oidc: () => getOidcConfig().enabled,
});

export async function GET(req: Request): Promise<Response> {
  // Core refuses HEAD, which Next hands to this function too.
  const res = await coreCapabilities(new Request(req.url));
  if (!res.ok) return res;
  const capabilities = (await res.json()) as RouteLoginCapabilities;
  return NextResponse.json(
    {
      ...capabilities,
      // The names the settings page reads.
      ...getLoginCapabilities(capabilities.oidc),
      openDev: (await getAuthMode(process.env.HOSTNAME)).mode === 'open-dev',
    },
    { status: 200, headers: NO_STORE },
  );
}

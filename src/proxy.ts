import { NextResponse, type NextRequest } from 'next/server';
import { applySecurityHeaders, createUiGate } from '@agent-fabric/core/ops';

const uiGate = createUiGate();

/**
 * Next.js 16 Node-runtime request proxy:
 * - Enforces `UI_ENABLED=false` (`404 { error: 'ui_disabled' }` on UI routes,
 *   while keeping `/api/*` and `/.well-known/*` active).
 * - Forwards `x-pathname` on allowed requests so server components can read it.
 * - Applies suite baseline security headers on both UI pages and API routes.
 */
export function proxy(request: NextRequest | Request): Response {
  const blocked = uiGate(request);
  let response: Response;
  if (blocked) {
    response = blocked;
  } else {
    const requestHeaders = new Headers(request.headers);
    const pathname =
      'nextUrl' in request
        ? request.nextUrl.pathname
        : new URL(request.url).pathname;
    requestHeaders.set('x-pathname', pathname);
    response = NextResponse.next({ request: { headers: requestHeaders } });
  }
  return applySecurityHeaders(response, {
    hsts: process.env.NODE_ENV === 'production',
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
  });
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon\\.ico|icon\\.svg).*)'],
};

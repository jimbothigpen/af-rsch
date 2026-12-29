import { createLogoutHandler } from '@agent-fabric/core/auth';
import { getOidcConfig } from '@/lib/auth/config';
import { getEnvOrFile } from '@/lib/config/env';

export const dynamic = 'force-dynamic';

export { handleLogoutRequest as POST } from '@/lib/auth/logout';

function methodNotAllowedHandler(req: Request): Response {
  const publicUrl =
    getOidcConfig().publicUrl || getEnvOrFile('PUBLIC_URL') || undefined;
  return createLogoutHandler({
    service: 'af-rsch',
    publicUrl,
  })(req);
}

export function GET(req: Request): Response {
  return methodNotAllowedHandler(req);
}

export function DELETE(req: Request): Response {
  return methodNotAllowedHandler(req);
}

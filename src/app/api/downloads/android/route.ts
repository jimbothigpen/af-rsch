import { dispatchRoute } from '@/lib/routeTable';

export const dynamic = 'force-dynamic';

export function HEAD(req: Request): Promise<Response> {
  return dispatchRoute('/api/downloads/android', req, 'HEAD');
}

export function GET(req: Request): Promise<Response> {
  return dispatchRoute('/api/downloads/android', req, 'GET');
}

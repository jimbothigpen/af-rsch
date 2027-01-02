import { dispatchRoute } from '@/lib/routeTable';

export function POST(req: Request): Promise<Response> {
  return dispatchRoute('/api/scraping-settings/test', req, 'POST');
}

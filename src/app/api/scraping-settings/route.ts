import { dispatchRoute } from '@/lib/routeTable';

export function GET(req: Request): Promise<Response> {
  return dispatchRoute('/api/scraping-settings', req, 'GET');
}

export function POST(req: Request): Promise<Response> {
  return dispatchRoute('/api/scraping-settings', req, 'POST');
}

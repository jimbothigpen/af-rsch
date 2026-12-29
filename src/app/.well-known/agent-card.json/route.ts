import { serveAgentCard } from '@/lib/a2a';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  return serveAgentCard(req);
}

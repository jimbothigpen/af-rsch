import { mcpServerHandlers } from '@/lib/mcp/routes';

export async function POST(req: Request) {
  return (await mcpServerHandlers()).test(req);
}

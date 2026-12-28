import { mcpServerHandlers } from '@/lib/mcp/routes';

export async function GET(req: Request) {
  return (await mcpServerHandlers()).list(req);
}

export async function POST(req: Request) {
  return (await mcpServerHandlers()).create(req);
}

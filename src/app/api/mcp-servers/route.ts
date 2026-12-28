import { mcpServerHandlers, mcpServerUnavailable } from '@/lib/mcp/routes';

export async function GET(req: Request) {
  const handlers = await mcpServerHandlers();
  if (!handlers) return mcpServerUnavailable();
  return handlers.list(req);
}

export async function POST(req: Request) {
  const handlers = await mcpServerHandlers();
  if (!handlers) return mcpServerUnavailable();
  return handlers.create(req);
}

import { mcpServerHandlers, mcpServerUnavailable } from '@/lib/mcp/routes';

type Context = { params: Promise<{ id: string }> };

export async function PATCH(req: Request, { params }: Context) {
  const handlers = await mcpServerHandlers();
  if (!handlers) return mcpServerUnavailable();
  return handlers.update(req, (await params).id);
}

export async function DELETE(req: Request, { params }: Context) {
  const handlers = await mcpServerHandlers();
  if (!handlers) return mcpServerUnavailable();
  return handlers.remove(req, (await params).id);
}

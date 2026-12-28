import { mcpServerHandlers } from '@/lib/mcp/routes';

type Context = { params: Promise<{ id: string }> };

export async function PATCH(req: Request, { params }: Context) {
  return (await mcpServerHandlers()).update(req, (await params).id);
}

export async function DELETE(req: Request, { params }: Context) {
  return (await mcpServerHandlers()).remove(req, (await params).id);
}

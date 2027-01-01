import { createAgUiHandler } from '@agent-fabric/core/protocol';
import { agUiOptions } from '@/lib/protocol/agui';

export const dynamic = 'force-dynamic';

const handler = createAgUiHandler(agUiOptions);

export async function GET(req: Request, context: { params: Promise<{ mode: string }> }) {
  const { mode } = await context.params;
  const url = new URL(req.url);
  url.pathname = `/api/ag-ui/${mode}`;
  return handler(new Request(url, req));
}

export const POST = GET;

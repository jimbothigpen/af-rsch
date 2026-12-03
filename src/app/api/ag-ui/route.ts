import {
  handleAgUiCapabilitiesGet,
  handleAgUiRunPost,
} from '@/lib/agui';

export const dynamic = 'force-dynamic';

/**
 * GET /api/ag-ui
 * Returns AG-UI v1.0 AgentCapabilities discovery metadata.
 */
export async function GET(req: Request) {
  return handleAgUiCapabilitiesGet(req);
}

/**
 * POST /api/ag-ui
 * Executes an AG-UI v1.0 RunAgentInput request and streams typed SSE events.
 */
export async function POST(req: Request) {
  return handleAgUiRunPost(req);
}

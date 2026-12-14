import { createCapabilitiesHandler } from '@agent-fabric/core/ops';
import { getCapabilitiesOptions } from '@/lib/capabilities';

export const dynamic = 'force-dynamic';

/** `GET /api/capabilities` — af-rsch runtime flags, scope catalog, MCP tools, and config schema. */
export function GET(): Response {
  return createCapabilitiesHandler(getCapabilitiesOptions())();
}

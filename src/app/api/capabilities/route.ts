import { capabilitiesHandler } from '@/lib/capabilities';

export const dynamic = 'force-dynamic';

/** `GET /api/capabilities` — runtime flags, scopes, MCP tools, config schema and core's capability catalogue. */
export function GET(): Response {
  return capabilitiesHandler();
}

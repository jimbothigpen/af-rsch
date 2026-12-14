import { createOpenApiHandler } from '@agent-fabric/core/ops';
import { getOpenApiOptions } from '@/lib/openapi';

export const dynamic = 'force-dynamic';

/** `GET /api/openapi.json` — serves the generated OpenAPI 3.1.0 document. */
export function GET(): Response {
  return createOpenApiHandler(getOpenApiOptions())();
}

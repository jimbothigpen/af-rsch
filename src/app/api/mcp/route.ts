import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { authenticateApiKey, hasScopes } from '@/lib/auth/apiKeys';
import { createAfRschMcpServer, MCP_TOOL_SCOPES } from '@/lib/mcp/server';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const auth = await authenticateApiKey(req);
  if (!auth.ok) {
    return Response.json(
      { error: auth.error },
      { status: auth.status, headers: auth.headers },
    );
  }

  let parsedBody: any;
  try {
    parsedBody = await req.json();
  } catch {
    return Response.json({ error: 'invalid json' }, { status: 400 });
  }

  // Enforce per-tool scopes at HTTP level before dispatching tools/call
  const calls = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  for (const rpc of calls) {
    if (rpc?.method === 'tools/call') {
      const toolName = String(rpc?.params?.name || '');
      const required = MCP_TOOL_SCOPES[toolName];
      if (required) {
        const extra =
          toolName === 'af_rsch_search' && rpc?.params?.arguments?.saveToCollection
            ? (['rag:write'] as const)
            : [];
        const check = hasScopes(auth.apiKey.scopes, [...required, ...extra]);
        if (!check.ok) {
          return Response.json(
            { error: `missing scope: ${check.missing}` },
            { status: 403 },
          );
        }
      }
    }
  }

  const server = createAfRschMcpServer({
    apiKey: auth.apiKey,
    actor: auth.actor,
  });

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    const response = await transport.handleRequest(req, { parsedBody });
    return response;
  } finally {
    await server.close().catch(() => undefined);
  }
}

export async function GET(req: Request) {
  const auth = await authenticateApiKey(req);
  if (!auth.ok) {
    return Response.json(
      { error: auth.error },
      { status: auth.status, headers: auth.headers },
    );
  }
  return Response.json(
    { error: 'stateless endpoint; use POST' },
    { status: 405, headers: { Allow: 'POST' } },
  );
}

export async function DELETE(req: Request) {
  const auth = await authenticateApiKey(req);
  if (!auth.ok) {
    return Response.json(
      { error: auth.error },
      { status: auth.status, headers: auth.headers },
    );
  }
  return Response.json(
    { error: 'stateless endpoint; no sessions' },
    { status: 405, headers: { Allow: 'POST' } },
  );
}

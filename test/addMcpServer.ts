/** A stored MCP server for tests, written the way core's routes write it. */
import { createMcpServerRegistry, type NewMcpServer } from '@agent-fabric/core/mcp';
import { connectDb, getCoreDbClient } from '../src/lib/db/client';

export async function addMcpServer(
  input: Partial<NewMcpServer> & { name: string; url: string; authHeader?: string },
) {
  await connectDb();
  const store = createMcpServerRegistry(getCoreDbClient());
  const { authHeader, ...server } = input;
  return store.insert({
    tenantId: 'default',
    scope: 'global_optional',
    ownerSubject: null,
    enabled: true,
    defaultEnabled: false,
    authHeaderName: 'Authorization',
    encryptedAuthHeaderValue: authHeader ? store.encrypt(authHeader) : null,
    allowedTools: [],
    allowedGroups: [],
    timeoutMs: 10000,
    ...server,
  });
}

export async function removeMcpServer(id: string, tenantId = 'default') {
  await createMcpServerRegistry(getCoreDbClient()).remove(tenantId, id);
}

import crypto from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import {
  getDbBackend,
  getPgDb,
  getPgReadDb,
  getSqliteDb,
} from '../db/client';
import { mcpClientServers } from '../db/schema.sqlite';
import { mcpClientServersPg } from '../db/schema.pg';
import { decryptString, encryptString } from '../config/crypto';
import { isRedactedSecret, REDACTED_SECRET } from '../config/secrets';
import type { RagActor } from '../rag/types';
import type { Chunk } from '../types';
import { withTelemetrySpan } from '../telemetry/otel';

export type McpClientServerRecord = {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  authHeaderName: string;
  authHeader: string;
  allowedTools: string[];
  allowedGroups: string[];
  timeoutMs: number;
  createdAt: string;
  updatedAt: string;
};

export type RedactedMcpClientServer = Omit<McpClientServerRecord, 'authHeader'> & {
  authHeader: string;
  hasAuthHeader: boolean;
};

function mapRow(row: any): McpClientServerRecord {
  const enc = row.authHeaderEnc || '';
  const decrypted = enc ? decryptString(enc) : '';
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    enabled: Boolean(row.enabled),
    authHeaderName: row.authHeaderName || 'Authorization',
    authHeader: decrypted,
    allowedTools: Array.isArray(row.allowedTools) ? row.allowedTools : [],
    allowedGroups: Array.isArray(row.allowedGroups) ? row.allowedGroups : [],
    timeoutMs: Number(row.timeoutMs ?? 10000),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function redactMcpServer(
  rec: McpClientServerRecord,
): RedactedMcpClientServer {
  return {
    ...rec,
    authHeader: rec.authHeader ? REDACTED_SECRET : '',
    hasAuthHeader: Boolean(rec.authHeader),
  };
}

export async function listMcpClientServers(): Promise<McpClientServerRecord[]> {
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const rows = await db
      .select()
      .from(mcpClientServersPg)
      .orderBy(desc(mcpClientServersPg.updatedAt));
    return rows.map(mapRow);
  }
  const db = getSqliteDb();
  const rows = await db
    .select()
    .from(mcpClientServers)
    .orderBy(desc(mcpClientServers.updatedAt));
  return rows.map(mapRow);
}

export async function getMcpClientServerById(
  id: string,
): Promise<McpClientServerRecord | null> {
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const rows = await db
      .select()
      .from(mcpClientServersPg)
      .where(eq(mcpClientServersPg.id, id))
      .limit(1);
    return rows[0] ? mapRow(rows[0]) : null;
  }
  const db = getSqliteDb();
  const rows = await db
    .select()
    .from(mcpClientServers)
    .where(eq(mcpClientServers.id, id))
    .limit(1);
  return rows[0] ? mapRow(rows[0]) : null;
}

function parseList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(new Set(raw.map((s) => String(s).trim()).filter(Boolean)));
  }
  if (typeof raw === 'string') {
    return Array.from(
      new Set(
        raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );
  }
  return [];
}

export async function createMcpClientServer(input: {
  name: string;
  url: string;
  enabled?: boolean;
  authHeaderName?: string;
  authHeader?: string;
  allowedTools?: string[] | string;
  allowedGroups?: string[] | string;
  timeoutMs?: number;
}): Promise<McpClientServerRecord> {
  const name = (input.name || '').trim();
  const url = (input.url || '').trim();
  if (!name) throw new Error('name required');
  if (!/^https?:\/\//i.test(url)) throw new Error('valid http(s) url required');

  const now = new Date().toISOString();
  const authHeader = (input.authHeader || '').trim();
  const authHeaderEnc = authHeader ? encryptString(authHeader) : null;
  const record = {
    id: crypto.randomUUID(),
    name,
    url,
    enabled: input.enabled !== false,
    authHeaderName: (input.authHeaderName || 'Authorization').trim(),
    authHeaderEnc,
    allowedTools: parseList(input.allowedTools),
    allowedGroups: parseList(input.allowedGroups),
    timeoutMs: Math.max(
      1000,
      Math.min(60000, Math.round(Number(input.timeoutMs) || 10000)),
    ),
    createdAt: now,
    updatedAt: now,
  };

  if (getDbBackend() === 'postgres') {
    const db = getPgDb();
    await db.insert(mcpClientServersPg).values(record);
  } else {
    const db = getSqliteDb();
    await db.insert(mcpClientServers).values(record);
  }

  return mapRow(record);
}

export async function updateMcpClientServer(
  id: string,
  patch: {
    name?: string;
    url?: string;
    enabled?: boolean;
    authHeaderName?: string;
    authHeader?: string;
    allowedTools?: string[] | string;
    allowedGroups?: string[] | string;
    timeoutMs?: number;
  },
): Promise<McpClientServerRecord> {
  const existing = await getMcpClientServerById(id);
  if (!existing) throw new Error('MCP server not found');

  let authHeader = existing.authHeader;
  if (patch.authHeader !== undefined && !isRedactedSecret(patch.authHeader)) {
    authHeader = patch.authHeader.trim();
  }

  const next = {
    name: patch.name?.trim() || existing.name,
    url: patch.url?.trim() || existing.url,
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
    authHeaderName: patch.authHeaderName?.trim() || existing.authHeaderName,
    authHeaderEnc: authHeader ? encryptString(authHeader) : null,
    allowedTools:
      patch.allowedTools !== undefined
        ? parseList(patch.allowedTools)
        : existing.allowedTools,
    allowedGroups:
      patch.allowedGroups !== undefined
        ? parseList(patch.allowedGroups)
        : existing.allowedGroups,
    timeoutMs:
      patch.timeoutMs !== undefined
        ? Math.max(1000, Math.min(60000, Math.round(Number(patch.timeoutMs) || 10000)))
        : existing.timeoutMs,
    updatedAt: new Date().toISOString(),
  };

  if (getDbBackend() === 'postgres') {
    const db = getPgDb();
    await db
      .update(mcpClientServersPg)
      .set(next)
      .where(eq(mcpClientServersPg.id, id));
  } else {
    const db = getSqliteDb();
    await db
      .update(mcpClientServers)
      .set(next)
      .where(eq(mcpClientServers.id, id));
  }

  return (await getMcpClientServerById(id))!;
}

export async function deleteMcpClientServer(id: string): Promise<void> {
  if (getDbBackend() === 'postgres') {
    const db = getPgDb();
    await db.delete(mcpClientServersPg).where(eq(mcpClientServersPg.id, id));
    return;
  }
  const db = getSqliteDb();
  await db.delete(mcpClientServers).where(eq(mcpClientServers.id, id));
}

export async function listAccessibleMcpServers(
  actor: RagActor,
): Promise<McpClientServerRecord[]> {
  const all = await listMcpClientServers();
  return all.filter((s) => {
    if (!s.enabled) return false;
    if (!actor.oidcEnabled || actor.role === 'admin') return true;
    if (s.allowedGroups.length === 0) return true;
    const allowed = new Set(s.allowedGroups);
    return (actor.groups || []).some((g) => allowed.has(g));
  });
}

async function parseMcpHttpResponse(res: Response): Promise<any> {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const text = await res.text();
  if (ct.includes('text/event-stream')) {
    const dataLines = text
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(dataLines[i]);
      } catch {
        // continue
      }
    }
    throw new Error('empty SSE MCP response');
  }
  return JSON.parse(text);
}

async function mcpJsonRpcCall(
  server: {
    url: string;
    authHeaderName?: string;
    authHeader?: string;
    timeoutMs?: number;
  },
  payload: Record<string, any>,
  sessionId?: string | null,
): Promise<{ json: any; sessionId: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    server.timeoutMs || 10000,
  );
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (server.authHeader) {
      headers[server.authHeaderName || 'Authorization'] = server.authHeader;
    }
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }

    const res = await fetch(server.url, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${body.slice(0, 160)}`);
    }
    const nextSession = res.headers.get('mcp-session-id') || sessionId || null;
    const json = await parseMcpHttpResponse(res);
    return { json, sessionId: nextSession };
  } finally {
    clearTimeout(timer);
  }
}

export async function testExternalMcpServer(server: {
  url: string;
  authHeaderName?: string;
  authHeader?: string;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  latencyMs: number;
  tools?: Array<{ name: string; description?: string }>;
  error?: string;
}> {
  const started = Date.now();
  try {
    const init = await mcpJsonRpcCall(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'af-rsch-client', version: '1.0.0' },
      },
    });

    const list = await mcpJsonRpcCall(
      server,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      init.sessionId,
    );

    const tools = Array.isArray(list.json?.result?.tools)
      ? list.json.result.tools.map((t: any) => ({
          name: String(t.name),
          description: t.description ? String(t.description) : undefined,
        }))
      : [];

    return {
      ok: true,
      latencyMs: Date.now() - started,
      tools,
    };
  } catch (err: any) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err?.message || 'MCP connection failed',
    };
  }
}

function buildToolArguments(tool: any, query: string): Record<string, any> {
  const props = tool?.inputSchema?.properties || {};
  const keys = Object.keys(props);
  for (const candidate of ['query', 'q', 'search', 'keyword', 'text', 'prompt']) {
    if (candidate in props) {
      return { [candidate]: query };
    }
  }
  const firstStringKey = keys.find((k) => props[k]?.type === 'string');
  if (firstStringKey) {
    return { [firstStringKey]: query };
  }
  return { query };
}

export async function queryExternalMcpServers(
  query: string,
  actor: RagActor,
  serverNameFilter?: string,
): Promise<{
  chunks: Chunk[];
  errors: Array<{ server: string; error: string }>;
}> {
  const servers = await listAccessibleMcpServers(actor);
  const targetServers = serverNameFilter
    ? servers.filter(
        (s) => s.name.toLowerCase() === serverNameFilter.toLowerCase(),
      )
    : servers;

  if (targetServers.length === 0) {
    return { chunks: [], errors: [] };
  }

  const chunks: Chunk[] = [];
  const errors: Array<{ server: string; error: string }> = [];

  await Promise.all(
    targetServers.map((srv) =>
      withTelemetrySpan(
        'mcp.client.query',
        { 'mcp.server': srv.name, 'mcp.url': srv.url },
        async () => {
          try {
            const init = await mcpJsonRpcCall(srv, {
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: {
                protocolVersion: '2025-03-26',
                capabilities: {},
                clientInfo: { name: 'af-rsch-client', version: '1.0.0' },
              },
            });
            const list = await mcpJsonRpcCall(
              srv,
              { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
              init.sessionId,
            );
            const allTools: any[] = Array.isArray(list.json?.result?.tools)
              ? list.json.result.tools
              : [];
            const allowSet =
              srv.allowedTools.length > 0 ? new Set(srv.allowedTools) : null;
            const selected = allTools
              .filter((t) => {
                if (allowSet) return allowSet.has(t.name);
                return /(search|query|find|lookup|list|read|get)/i.test(
                  String(t.name),
                );
              })
              .slice(0, 2);

            for (const tool of selected) {
              const callRes = await mcpJsonRpcCall(
                srv,
                {
                  jsonrpc: '2.0',
                  id: 3,
                  method: 'tools/call',
                  params: {
                    name: tool.name,
                    arguments: buildToolArguments(tool, query),
                  },
                },
                init.sessionId,
              );
              const contentItems: any[] = Array.isArray(
                callRes.json?.result?.content,
              )
                ? callRes.json.result.content
                : [];
              const text = contentItems
                .filter((c) => c?.type === 'text' && typeof c.text === 'string')
                .map((c) => c.text)
                .join('\n')
                .trim();

              if (text) {
                chunks.push({
                  content: `[MCP:${srv.name}/${tool.name}]\n${text.slice(0, 3500)}`,
                  metadata: {
                    title: `${srv.name}: ${tool.name}`,
                    url: srv.url,
                    mcpServer: srv.name,
                    mcpTool: tool.name,
                  },
                });
              }
            }
          } catch (err: any) {
            // Strictly fail-open: record error and continue with other sources
            errors.push({
              server: srv.name,
              error: err?.message || String(err),
            });
          }
        },
      ),
    ),
  );

  return { chunks, errors };
}

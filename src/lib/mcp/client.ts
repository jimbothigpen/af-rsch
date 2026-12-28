import crypto from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import {
  connectDb,
  getDbBackend,
  getPgDb,
  getPgReadDb,
  getSqliteDb,
} from '../db/client';
import { mcpClientServers } from '../db/schema.sqlite';
import { mcpClientServersPg } from '../db/schema.pg';
import {
  decryptString,
  encryptString,
  isRedactedSecret,
  REDACTED_SECRET,
} from '../config/secrets';
import { cacheDel, cacheGet, cacheSet } from '../cache';
import type { RagActor } from '../rag/types';
import type { Chunk } from '../types';
import type { Tool } from '../models/types';
import { withTelemetrySpan } from '../telemetry/otel';
import { jsonSchemaToZodObject } from './schemaToZod';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { validateScrapeUrl } from '../utils/urlSecurity';
import { SafeFetchError, safeFetch } from '@agent-fabric/core/net';
import { getScraperJsonMaxBytes } from '../utils/httpBody';

export type McpServerScope = 'global_required' | 'global_optional' | 'user';

/**
 * Guard every outbound MCP server request against SSRF. Delegates to
 * `validateScrapeUrl`, which enforces the http/https allowlist, private /
 * loopback / link-local / metadata IP blocklist, and the operator
 * `SCRAPER_ALLOW_INTERNAL_URLS` / `SCRAPER_ALLOWED_INTERNAL_HOSTS` allowlist.
 *
 * Throws a `SafeFetchError`-shaped error (a plain `Error` carrying the same
 * message) when the URL is not safe, so callers can surface the block reason.
 */
export async function assertMcpServerUrlSafe(url: string): Promise<void> {
  const result = await validateScrapeUrl(url);
  if (!result.allowed) {
    throw new SafeFetchError('blocked_address', result.reason || 'URL is not allowed.');
  }
}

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
  scope: McpServerScope;
  ownerUserId: string | null;
  defaultEnabled: boolean;
  tenantId: string;
  createdAt: string;
  updatedAt: string;
};

export type RedactedMcpClientServer = Omit<McpClientServerRecord, 'authHeader'> & {
  authHeader: string;
  hasAuthHeader: boolean;
};

export type McpDiscoveredTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, any>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  isReadOnly: boolean;
};

export type NativeMcpToolResult = {
  content: string;
  chunks: Chunk[];
  serverName: string;
  serverUrl: string;
  remoteToolName: string;
  error?: string;
};

export type NativeMcpToolset = {
  servers: McpClientServerRecord[];
  tools: Tool[];
  descriptions: string;
  hasTool: (toolName: string) => boolean;
  executeTool: (
    toolName: string,
    args: Record<string, any>,
  ) => Promise<NativeMcpToolResult>;
};

const MCP_TOOLS_CACHE_TTL_SECONDS = 300;
const MAX_TOOLS_PER_SERVER = 25;
const MAX_TOTAL_NATIVE_MCP_TOOLS = 50;

const READ_TOOL_REGEX =
  /(get|list|search|find|query|read|fetch|lookup|describe|inspect|show|count|check|status|stats|history|summary|view|resolve|tree|lint|sources|whoami|roster|inbox|outbox|guide|deps)/i;
const WRITE_TOOL_REGEX =
  /(create|update|delete|remove|add|set|put|post|patch|write|edit|modify|send|schedule|book|cancel|reset|drop|clear|trigger|exec|upsert|toggle|register|claim|release|close|open|revise|decide|withdraw|depend|undepend|rescope|store|handle|join|leave)/i;

export function normalizeMcpScope(raw: unknown): McpServerScope {
  if (raw === 'global_required' || raw === 'global_optional' || raw === 'user') {
    return raw;
  }
  return 'global_optional';
}

export function isReadOnlyMcpTool(tool: {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}): boolean {
  if (tool.annotations?.readOnlyHint === true) return true;
  if (tool.annotations?.readOnlyHint === false) return false;
  if (tool.annotations?.destructiveHint === true) return false;
  const name = String(tool.name || '');
  if (WRITE_TOOL_REGEX.test(name)) return false;
  return READ_TOOL_REGEX.test(name);
}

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
    scope: normalizeMcpScope(row.scope),
    ownerUserId: row.ownerUserId ? String(row.ownerUserId) : null,
    defaultEnabled: Boolean(row.defaultEnabled),
    tenantId: normalizeTenantId(row.tenantId),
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

export async function listMcpClientServers(
  tenantId?: string,
): Promise<McpClientServerRecord[]> {
  await connectDb();
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const base = db.select().from(mcpClientServersPg);
    const rows = tenantId
      ? await base
          .where(eq(mcpClientServersPg.tenantId, normalizeTenantId(tenantId)))
          .orderBy(desc(mcpClientServersPg.updatedAt))
      : await base.orderBy(desc(mcpClientServersPg.updatedAt));
    return rows.map(mapRow);
  }
  const db = getSqliteDb();
  const base = db.select().from(mcpClientServers);
  const rows = tenantId
    ? await base
        .where(eq(mcpClientServers.tenantId, normalizeTenantId(tenantId)))
        .orderBy(desc(mcpClientServers.updatedAt))
    : await base.orderBy(desc(mcpClientServers.updatedAt));
  return rows.map(mapRow);
}

export async function getMcpClientServerById(
  id: string,
): Promise<McpClientServerRecord | null> {
  await connectDb();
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
  scope?: McpServerScope;
  ownerUserId?: string | null;
  defaultEnabled?: boolean;
  tenantId?: string;
}): Promise<McpClientServerRecord> {
  await connectDb();
  const name = (input.name || '').trim();
  const url = (input.url || '').trim();
  if (!name) throw new Error('name required');
  if (!/^https?:\/\//i.test(url)) throw new Error('valid http(s) url required');
  await assertMcpServerUrlSafe(url);

  const now = new Date().toISOString();
  const authHeader = (input.authHeader || '').trim();
  const authHeaderEnc = authHeader ? encryptString(authHeader) : null;
  const scope = normalizeMcpScope(input.scope);
  const record = {
    id: crypto.randomUUID(),
    name,
    url,
    enabled: input.enabled !== false,
    authHeaderName: (input.authHeaderName || 'Authorization').trim(),
    authHeaderEnc,
    allowedTools: parseList(input.allowedTools),
    allowedGroups: scope === 'user' ? [] : parseList(input.allowedGroups),
    timeoutMs: Math.max(
      1000,
      Math.min(60000, Math.round(Number(input.timeoutMs) || 10000)),
    ),
    scope,
    ownerUserId: scope === 'user' ? input.ownerUserId ?? null : null,
    defaultEnabled:
      scope === 'global_required' ? true : Boolean(input.defaultEnabled),
    tenantId: normalizeTenantId(input.tenantId),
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
    scope?: McpServerScope;
    defaultEnabled?: boolean;
  },
  tenantId?: string,
): Promise<McpClientServerRecord> {
  await connectDb();
  const existing = await getMcpClientServerById(id);
  if (
    !existing ||
    (tenantId !== undefined &&
      normalizeTenantId(existing.tenantId) !== normalizeTenantId(tenantId))
  ) {
    throw new Error('MCP server not found');
  }

  if (patch.url !== undefined && patch.url.trim()) {
    await assertMcpServerUrlSafe(patch.url.trim());
  }

  const nextUrl = patch.url?.trim() || existing.url;
  const urlChanged = nextUrl !== existing.url;

  let authHeader = existing.authHeader;
  if (patch.authHeader !== undefined && !isRedactedSecret(patch.authHeader)) {
    authHeader = patch.authHeader.trim();
  } else if (urlChanged) {
    // Drop stored auth headers when the URL changes without a newly supplied secret
    // to prevent repointing a server at an attacker-controlled endpoint.
    authHeader = '';
  }

  const nextScope =
    patch.scope !== undefined ? normalizeMcpScope(patch.scope) : existing.scope;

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
      nextScope === 'user'
        ? []
        : patch.allowedGroups !== undefined
          ? parseList(patch.allowedGroups)
          : existing.allowedGroups,
    timeoutMs:
      patch.timeoutMs !== undefined
        ? Math.max(1000, Math.min(60000, Math.round(Number(patch.timeoutMs) || 10000)))
        : existing.timeoutMs,
    scope: nextScope,
    ownerUserId: nextScope === 'user' ? existing.ownerUserId : null,
    defaultEnabled:
      nextScope === 'global_required'
        ? true
        : patch.defaultEnabled !== undefined
          ? Boolean(patch.defaultEnabled)
          : existing.defaultEnabled,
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

  await cacheDel(`mcp:tools:${id}`).catch(() => undefined);
  return (await getMcpClientServerById(id))!;
}

export async function deleteMcpClientServer(
  id: string,
  tenantId?: string,
): Promise<void> {
  await connectDb();
  if (tenantId !== undefined) {
    const existing = await getMcpClientServerById(id);
    if (
      !existing ||
      normalizeTenantId(existing.tenantId) !== normalizeTenantId(tenantId)
    ) {
      throw new Error('MCP server not found');
    }
  }
  if (getDbBackend() === 'postgres') {
    const db = getPgDb();
    await db.delete(mcpClientServersPg).where(eq(mcpClientServersPg.id, id));
  } else {
    const db = getSqliteDb();
    await db.delete(mcpClientServers).where(eq(mcpClientServers.id, id));
  }
  await cacheDel(`mcp:tools:${id}`).catch(() => undefined);
}

function matchesActorGroups(
  srv: McpClientServerRecord,
  actor: RagActor,
): boolean {
  if (actor.role === 'admin') return true;
  if (srv.allowedGroups.length === 0) return true;
  const allowed = new Set(srv.allowedGroups);
  return (actor.groups || []).some((g) => allowed.has(g));
}

export function isMcpServerAccessibleToActor(
  srv: McpClientServerRecord,
  actor: RagActor,
  includeDisabled = false,
): boolean {
  if (normalizeTenantId(srv.tenantId) !== normalizeTenantId(actor.tenantId)) {
    return false;
  }
  if (!includeDisabled && !srv.enabled) return false;
  if (srv.scope === 'user') {
    return Boolean(actor.userId && srv.ownerUserId === actor.userId);
  }
  return matchesActorGroups(srv, actor);
}

export async function listAccessibleMcpServers(
  actor: RagActor,
  includeDisabled = false,
): Promise<McpClientServerRecord[]> {
  const all = await listMcpClientServers();
  return all.filter((s) =>
    isMcpServerAccessibleToActor(s, actor, includeDisabled),
  );
}

export async function resolveEffectiveMcpServers(
  actor: RagActor,
  selectedServerIds?: string[],
  includeAllFallback = false,
): Promise<McpClientServerRecord[]> {
  const accessible = await listAccessibleMcpServers(actor, false);
  if (accessible.length === 0) return [];

  const selectedSet = Array.isArray(selectedServerIds)
    ? new Set(selectedServerIds.map((id) => String(id).trim()).filter(Boolean))
    : null;

  const effective: McpClientServerRecord[] = [];
  for (const srv of accessible) {
    if (srv.scope === 'global_required') {
      effective.push(srv);
      continue;
    }
    if (selectedSet !== null) {
      if (selectedSet.has(srv.id)) {
        effective.push(srv);
      }
      continue;
    }
    if (includeAllFallback && srv.defaultEnabled) {
      effective.push(srv);
    }
  }

  // Legacy fallback: caller passed sources:['mcp'] without mcpServerIds and no servers were marked defaultEnabled
  if (effective.length === 0 && selectedSet === null && includeAllFallback) {
    return accessible;
  }

  return effective;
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
  await assertMcpServerUrlSafe(server.url);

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

  let explicitPort: string | undefined;
  try {
    explicitPort = new URL(server.url).port || undefined;
  } catch {
    explicitPort = undefined;
  }
  const allowedPorts = explicitPort ? ['80', '443', explicitPort] : ['80', '443'];

  const res = await safeFetch(server.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    timeoutMs: server.timeoutMs || 10000,
    maxBytes: getScraperJsonMaxBytes(),
    allowPrivate: false,
    allowedPorts,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 160)}`);
  }
  const nextSession = res.headers.get('mcp-session-id') || sessionId || null;
  const json = await parseMcpHttpResponse(res);
  return { json, sessionId: nextSession };
}

export async function discoverMcpServerTools(
  server: {
    id?: string;
    url: string;
    authHeaderName?: string;
    authHeader?: string;
    timeoutMs?: number;
  },
  forceRefresh = false,
): Promise<McpDiscoveredTool[]> {
  const cacheKey = server.id ? `mcp:tools:${server.id}` : null;
  if (cacheKey && !forceRefresh) {
    const cached = await cacheGet<McpDiscoveredTool[]>(cacheKey);
    if (Array.isArray(cached)) {
      return cached;
    }
  }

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

  const rawTools: any[] = Array.isArray(list.json?.result?.tools)
    ? list.json.result.tools
    : [];

  const discovered: McpDiscoveredTool[] = rawTools.map((t: any) => {
    const annotations =
      t?.annotations && typeof t.annotations === 'object'
        ? {
            readOnlyHint:
              typeof t.annotations.readOnlyHint === 'boolean'
                ? t.annotations.readOnlyHint
                : undefined,
            destructiveHint:
              typeof t.annotations.destructiveHint === 'boolean'
                ? t.annotations.destructiveHint
                : undefined,
            idempotentHint:
              typeof t.annotations.idempotentHint === 'boolean'
                ? t.annotations.idempotentHint
                : undefined,
            openWorldHint:
              typeof t.annotations.openWorldHint === 'boolean'
                ? t.annotations.openWorldHint
                : undefined,
          }
        : undefined;
    const name = String(t.name);
    return {
      name,
      description: t.description ? String(t.description) : undefined,
      inputSchema:
        t.inputSchema && typeof t.inputSchema === 'object'
          ? t.inputSchema
          : undefined,
      annotations,
      isReadOnly: isReadOnlyMcpTool({ name, annotations }),
    };
  });

  if (cacheKey) {
    await cacheSet(cacheKey, discovered, MCP_TOOLS_CACHE_TTL_SECONDS).catch(
      () => undefined,
    );
  }

  return discovered;
}

export async function testExternalMcpServer(server: {
  id?: string;
  url: string;
  authHeaderName?: string;
  authHeader?: string;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  latencyMs: number;
  tools?: McpDiscoveredTool[];
  error?: string;
}> {
  const started = Date.now();
  try {
    await assertMcpServerUrlSafe(server.url);
    const tools = await discoverMcpServerTools(server, true);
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

function sanitizeToolSlug(input: string, maxLen: number): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (cleaned || 'tool').slice(0, maxLen);
}

function pruneJsonBoilerplate(val: any): any {
  if (val === null || val === undefined || val === '' || val === false) {
    return undefined;
  }
  if (Array.isArray(val)) {
    const cleaned = val
      .map(pruneJsonBoilerplate)
      .filter((item) => item !== undefined);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (typeof val === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      const pruned = pruneJsonBoilerplate(v);
      if (pruned !== undefined) {
        out[k] = pruned;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return val;
}

function compactMcpOutputText(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      const pruned = pruneJsonBoilerplate(parsed);
      if (pruned !== undefined) {
        return JSON.stringify(pruned);
      }
    } catch {
      // Not valid JSON; return original text
    }
  }
  return trimmed;
}

function extractMcpCallText(result: any): string {
  const contentItems: any[] = Array.isArray(result?.content)
    ? result.content
    : [];
  const parts: string[] = [];
  for (const item of contentItems) {
    if (item?.type === 'text' && typeof item.text === 'string') {
      parts.push(compactMcpOutputText(item.text));
    } else if (item?.type === 'resource' && item?.resource?.text) {
      parts.push(compactMcpOutputText(String(item.resource.text)));
    }
  }
  if (parts.length > 0) {
    return parts.join('\n').trim();
  }
  if (result?.structuredContent) {
    try {
      const pruned = pruneJsonBoilerplate(result.structuredContent);
      return JSON.stringify(pruned ?? result.structuredContent);
    } catch {
      return String(result.structuredContent);
    }
  }
  return '';
}

export async function buildNativeMcpTools(
  actor: RagActor,
  selectedServerIds?: string[],
  includeAllFallback = false,
): Promise<NativeMcpToolset> {
  const empty: NativeMcpToolset = {
    servers: [],
    tools: [],
    descriptions: '',
    hasTool: () => false,
    executeTool: async (toolName) => ({
      content: `MCP tool ${toolName} not available`,
      chunks: [],
      serverName: '',
      serverUrl: '',
      remoteToolName: toolName,
      error: 'not_found',
    }),
  };

  const servers = await resolveEffectiveMcpServers(
    actor,
    selectedServerIds,
    includeAllFallback,
  );
  if (servers.length === 0) return empty;

  const discoveredPerServer = await Promise.all(
    servers.map(async (srv) => {
      try {
        const discovered = await discoverMcpServerTools(srv, false);
        return { srv, discovered };
      } catch (err) {
        console.warn(
          `[mcp] Tool discovery failed for "${srv.name}" (fail-open):`,
          err instanceof Error ? err.message : err,
        );
        return { srv, discovered: [] as McpDiscoveredTool[] };
      }
    }),
  );

  const tools: Tool[] = [];
  const descLines: string[] = [];
  const registry = new Map<
    string,
    { srv: McpClientServerRecord; remoteTool: McpDiscoveredTool }
  >();

  for (const { srv, discovered } of discoveredPerServer) {
    if (discovered.length === 0) continue;
    const allowSet =
      srv.allowedTools.length > 0 ? new Set(srv.allowedTools) : null;
    const permitted = discovered
      .filter((t) => (allowSet ? allowSet.has(t.name) : t.isReadOnly))
      .slice(0, MAX_TOOLS_PER_SERVER);

    const serverSlug = sanitizeToolSlug(srv.name, 16);
    for (const remoteTool of permitted) {
      if (tools.length >= MAX_TOTAL_NATIVE_MCP_TOOLS) break;
      const toolSlug = sanitizeToolSlug(remoteTool.name, 38);
      let fnName = `mcp__${serverSlug}__${toolSlug}`.slice(0, 64);
      let suffix = 2;
      while (registry.has(fnName)) {
        fnName = `${fnName.slice(0, 60)}_${suffix++}`;
      }

      const description = `[MCP: ${srv.name}] ${
        remoteTool.description || remoteTool.name
      }`.slice(0, 500);

      tools.push({
        name: fnName,
        description,
        schema: jsonSchemaToZodObject(remoteTool.inputSchema),
      });
      descLines.push(`- ${fnName}: ${description}`);
      registry.set(fnName, { srv, remoteTool });
    }
  }

  const executeTool = async (
    toolName: string,
    args: Record<string, any>,
  ): Promise<NativeMcpToolResult> => {
    const entry = registry.get(toolName);
    if (!entry) {
      return {
        content: `MCP tool "${toolName}" is not registered.`,
        chunks: [],
        serverName: '',
        serverUrl: '',
        remoteToolName: toolName,
        error: 'not_found',
      };
    }

    const { srv, remoteTool } = entry;
    // Sanitize LLM arguments: strip empty strings / null on optional fields so MCP servers use their defaults
    const requiredSet = new Set<string>(
      Array.isArray(remoteTool.inputSchema?.required)
        ? remoteTool.inputSchema!.required.map((r: any) => String(r))
        : [],
    );
    const sanitizedArgs: Record<string, any> = {};
    if (args && typeof args === 'object') {
      for (const [k, v] of Object.entries(args)) {
        if (v === undefined || v === null) continue;
        if (v === '' && !requiredSet.has(k)) continue;
        sanitizedArgs[k] = v;
      }
    }

    return withTelemetrySpan(
      'mcp.client.call',
      {
        'mcp.server': srv.name,
        'mcp.tool': remoteTool.name,
        'mcp.url': srv.url,
      },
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

          const callRes = await mcpJsonRpcCall(
            srv,
            {
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: {
                name: remoteTool.name,
                arguments: sanitizedArgs,
              },
            },
            init.sessionId,
          );

          if (callRes.json?.error) {
            const errMsg =
              callRes.json.error?.message ||
              JSON.stringify(callRes.json.error);
            return {
              content: `MCP error from ${srv.name}/${remoteTool.name}: ${errMsg}`,
              chunks: [],
              serverName: srv.name,
              serverUrl: srv.url,
              remoteToolName: remoteTool.name,
              error: errMsg,
            };
          }

          const rawText = extractMcpCallText(callRes.json?.result);
          const trimmed = rawText.slice(0, 18000);
          const chunks: Chunk[] = trimmed
            ? [
                {
                  content: `[MCP:${srv.name}/${remoteTool.name}]\n${trimmed.slice(0, 8000)}`,
                  metadata: {
                    title: `${srv.name}: ${remoteTool.name}`,
                    url: srv.url,
                    mcpServer: srv.name,
                    mcpTool: remoteTool.name,
                  },
                },
              ]
            : [];

          return {
            content:
              trimmed ||
              `Tool ${srv.name}/${remoteTool.name} returned empty output.`,
            chunks,
            serverName: srv.name,
            serverUrl: srv.url,
            remoteToolName: remoteTool.name,
          };
        } catch (err: any) {
          const errMsg = err?.message || String(err);
          return {
            content: `MCP call to ${srv.name}/${remoteTool.name} failed: ${errMsg}`,
            chunks: [],
            serverName: srv.name,
            serverUrl: srv.url,
            remoteToolName: remoteTool.name,
            error: errMsg,
          };
        }
      },
    );
  };

  return {
    servers,
    tools,
    descriptions: descLines.join('\n'),
    hasTool: (name: string) => registry.has(name),
    executeTool,
  };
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
  selectedServerIds?: string[],
): Promise<{
  chunks: Chunk[];
  errors: Array<{ server: string; error: string }>;
}> {
  const servers = await resolveEffectiveMcpServers(
    actor,
    selectedServerIds,
    true,
  );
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
            const discovered = await discoverMcpServerTools(srv, false);
            const allowSet =
              srv.allowedTools.length > 0 ? new Set(srv.allowedTools) : null;
            const selected = discovered
              .filter((t) => (allowSet ? allowSet.has(t.name) : t.isReadOnly))
              .slice(0, 2);

            if (selected.length === 0) return;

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
              const text = extractMcpCallText(callRes.json?.result);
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

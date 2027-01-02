import { AsyncLocalStorage } from 'node:async_hooks';
import {
  A2A_JSONRPC_ERROR_CODES,
  A2aError,
  type A2aSkillInput,
} from '@agent-fabric/core/a2a';
import {
  createServiceAgents,
  type AgentSkill,
  type AgentTool,
  type ServiceA2aActor,
  type ServiceA2aMethod,
  type ServiceA2aOptions,
  type ServiceAgents,
} from '@agent-fabric/core/agent';
import { createActor, normalizeTenantId } from '@agent-fabric/core/auth';
import { createMcpServerRegistry, type McpToolDefinition } from '@agent-fabric/core/mcp';
import { apiError, PublicError } from '@agent-fabric/core/ops';
import {
  A2A_SKILLS,
  parseA2AMessageParams,
  snapshotToA2ATask,
} from '@/lib/a2a';
import {
  getResearchJobSnapshot,
  startAsyncResearchJob,
  waitForResearchJobTerminal,
} from '@/lib/agents/deep';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  DEFAULT_USER_SCOPES,
  hasScopes,
  requireApiKeyOrSession,
  type ApiKeyScope,
} from '@/lib/auth/apiKeys';
import { getOidcConfig } from '@/lib/auth/config';
import { SESSION_COOKIE_NAME } from '@/lib/auth/session';
import configManager, { SETTINGS_SCHEMA } from '@/lib/config';
import { getCoreDbClient } from '@/lib/db/client';
import { runMigrations } from '@/lib/db/migrate';
import { createAfRschMcpTools } from '@/lib/mcp/server';
import { agentModelRoles } from '@/lib/models/agentModelRoles';
import { getActorOwnerSubject } from '@/lib/rag/service';
import type { RagActor } from '@/lib/rag/types';

const toolActorStorage = new AsyncLocalStorage<RagActor>();
const auditResourceStorage = new AsyncLocalStorage<string>();

const DATA_TOOL_RIGHTS: Record<string, string> = {
  rsch_research_search: 'rsch:data:read',
  rsch_web_fetch: 'rsch:data:read',
  rsch_web_search: 'rsch:data:read',
  rsch_rag_search: 'rsch:data:read',
  rsch_rag_list_collections: 'rsch:data:read',
  rsch_rag_get_document: 'rsch:data:read',
  rsch_research_status: 'rsch:data:read',
  rsch_research_result: 'rsch:data:read',
  rsch_rag_store: 'rsch:data:write',
  rsch_rag_ingest_url: 'rsch:data:write',
  rsch_rag_create_collection: 'rsch:data:write',
  rsch_research_start: 'rsch:data:write',
  rsch_research_cancel: 'rsch:data:write',
  rsch_rag_delete_document: 'rsch:data:delete',
};

/**
 * Tools that start research also need `rsch:research:run`. A signed-in person
 * holds it through `DEFAULT_USER_SCOPES`; an API key only if it was granted.
 */
const RESEARCH_RUN_TOOLS = new Set(['rsch_research_search', 'rsch_research_start']);

function currentToolActor(): RagActor {
  return (
    toolActorStorage.getStore() ?? {
      userId: null,
      role: 'user',
      tenantId: 'default',
      groups: [],
      oidcEnabled: false,
    }
  );
}

function fromMcpTool(mcpTool: McpToolDefinition, right: string): AgentTool {
  const isRead =
    Boolean(mcpTool.annotations.readOnlyHint) &&
    !mcpTool.annotations.destructiveHint;
  return {
    name: mcpTool.name,
    description: mcpTool.description,
    inputSchema: mcpTool.inputSchema,
    right,
    ...(isRead ? { readOnly: true } : {}),
    ...(mcpTool.annotations.destructiveHint ? { destructive: true } : {}),
    execute: (args, { signal, toolCallId, tenantId, actor }) => {
      if (!isRead && !actor?.subject) {
        throw new Error('Signed-in subject required');
      }
      const role: 'admin' | 'user' =
        actor?.roles?.includes('admin') || actor?.roles?.includes('*')
          ? 'admin'
          : 'user';
      const scopes = [...(actor?.scopes ?? []), ...(actor?.grants ?? [])];
      if (
        RESEARCH_RUN_TOOLS.has(mcpTool.name) &&
        !hasScopes(scopes, ['rsch:research:run']).ok
      ) {
        throw new PublicError(403, 'forbidden', 'Requires "rsch:research:run" scope');
      }
      const normalizedTenant = normalizeTenantId(tenantId);
      const ragActor: RagActor = {
        userId: actor?.subject ?? null,
        subject: actor?.subject,
        role,
        tenantId: normalizedTenant,
        groups: [],
        oidcEnabled: false,
        scopes: scopes.length > 0 ? (scopes as ApiKeyScope[]) : undefined,
      };
      return toolActorStorage.run(ragActor, () =>
        mcpTool.handler(args as Record<string, unknown>, {
          signal,
          requestId: toolCallId,
          tenantId: normalizedTenant,
          auth: {
            subject: actor?.subject,
            scopes,
            tenantId: normalizedTenant,
          },
        }),
      );
    },
  };
}

export const RSCH_AGENT_TOOLS: readonly AgentTool[] = createAfRschMcpTools({
  actor: currentToolActor,
})
  .filter((tool) => Boolean(DATA_TOOL_RIGHTS[tool.name]))
  .map((tool) => fromMcpTool(tool, DATA_TOOL_RIGHTS[tool.name]!));

export const RSCH_AGENT_KNOWLEDGE: readonly AgentSkill[] = [
  {
    name: 'research-kb',
    description: 'Search, read, store, ingest, and delete documents in the Research KB.',
    body: [
      '# Research KB',
      '',
      '- List accessible collections with `rsch_rag_list_collections`.',
      '- Search documents with `rsch_rag_search` and read full contents with `rsch_rag_get_document`.',
      '- Store Markdown notes with `rsch_rag_store` or ingest web pages with `rsch_rag_ingest_url`.',
      '- Deleting a document with `rsch_rag_delete_document` requires confirmation.',
    ].join('\n'),
  },
  {
    name: 'web-and-deep-research',
    description: 'Run web lookups, synthesized research searches, and async deep-research jobs.',
    body: [
      '# Web & Deep Research',
      '',
      '- Use `rsch_web_search` for raw web results and `rsch_web_fetch` to extract page Markdown.',
      '- Use `rsch_research_search` for a synthesized cited answer.',
      '- Use `rsch_research_start`, `rsch_research_status`, `rsch_research_result`, and `rsch_research_cancel` for async deep-research jobs.',
    ].join('\n'),
  },
];

function serviceA2aActorToRagActor(actor: ServiceA2aActor): RagActor {
  const isAdmin =
    actor.rights.includes('*') || actor.rights.includes('rsch:admin');
  return {
    userId: actor.subject ?? null,
    subject: actor.subject,
    role: isAdmin ? 'admin' : 'user',
    tenantId: normalizeTenantId(actor.tenantId),
    groups: [],
    oidcEnabled: false,
  };
}

function canAccessResearchJob(
  snap: { userId?: string | null; createdBy?: string | null; tenantId: string },
  actor: RagActor,
): boolean {
  if (normalizeTenantId(snap.tenantId) !== normalizeTenantId(actor.tenantId)) {
    return false;
  }
  if (actor.role === 'admin') return true;
  const callerSubject = getActorOwnerSubject(actor);
  const ownerSubject = snap.createdBy ?? snap.userId ?? null;
  return Boolean(callerSubject && ownerSubject === callerSubject);
}

const getTaskMethod: ServiceA2aMethod = {
  description: 'Returns one research task by id.',
  right: 'rsch:research:run',
  handler: async (params, { actor }) => {
    const taskId = String(params?.id || '').trim();
    if (!taskId) {
      throw new A2aError(
        A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
        'Invalid params: task id required',
      );
    }
    const snap = await getResearchJobSnapshot(taskId);
    const ragActor = serviceA2aActorToRagActor(actor);
    if (!snap || !canAccessResearchJob(snap, ragActor)) {
      throw new A2aError(
        A2A_JSONRPC_ERROR_CODES.TASK_NOT_FOUND,
        'Task not found',
      );
    }
    return snapshotToA2ATask(snap);
  },
};

const RSCH_A2A_OPTIONS: ServiceA2aOptions = {
  skills: A2A_SKILLS.map((skill) => ({
    ...skill,
    right: 'rsch:research:run',
    usesModel: true,
    handler: async (input: A2aSkillInput, { actor }) => {
      const parsed = parseA2AMessageParams({ ...input });
      if (!parsed.query) {
        throw new A2aError(
          A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
          'Invalid params: message text is required',
        );
      }
      if (
        parsed.saveToCollection &&
        !actor.rights.includes('*') &&
        !actor.rights.includes('rsch:admin') &&
        !actor.rights.includes('rsch:rag:write')
      ) {
        throw new A2aError(
          A2A_JSONRPC_ERROR_CODES.INVALID_PARAMS,
          'Requires "rsch:rag:write" scope for saveToCollection',
        );
      }
      const ragActor = serviceA2aActorToRagActor(actor);
      const started = await startAsyncResearchJob({
        query: parsed.query,
        mode: parsed.effort,
        sources: parsed.sources,
        reviewPlanFirst: parsed.reviewPlanFirst,
        disableTimeouts: parsed.disableTimeouts,
        maxDurationSeconds: parsed.maxDurationSeconds,
        saveToCollection: parsed.saveToCollection,
        ragActor,
        userId: getActorOwnerSubject(ragActor),
      });
      const snapshot = parsed.blocking
        ? await waitForResearchJobTerminal(
            started.jobId,
            parsed.disableTimeouts
              ? 0
              : (parsed.maxDurationSeconds ?? 300) * 1000,
          )
        : await getResearchJobSnapshot(started.jobId);
      if (!snapshot) {
        throw new A2aError(
          A2A_JSONRPC_ERROR_CODES.INTERNAL_ERROR,
          'Failed to load created task',
        );
      }
      return { task: snapshotToA2ATask(snapshot) };
    },
  })),
  methods: {
    GetTask: getTaskMethod,
  },
};

const ADDRESS_AUDIT_RESOURCE: Record<keyof ServiceAgents, string> = {
  assistant: '/api/assistant',
  agents: '/api/agents',
  chatCompletions: '/api/v1/chat/completions',
  models: '/api/v1/models',
  agui: '/api/ag-ui',
  a2a: '/api/a2a',
  agentCard: '/.well-known/agent-card.json',
};

const authorizedActors = new WeakMap<Request, RagActor>();

/** The signed-in actor of a request `handleAgentRequest` has authenticated. */
export function authorizedRagActor(req: Request): RagActor | undefined {
  return authorizedActors.get(req);
}

async function authorizeServiceAgentRequest(req: Request) {
  const auth = await requireApiKeyOrSession(req);
  if (!auth.ok) {
    // AG-UI clients read `auth_unavailable`, as on `/api/ag-ui/{mode}`.
    if (
      auth.response.status === 503 &&
      auditResourceStorage.getStore() === ADDRESS_AUDIT_RESOURCE.agui
    ) {
      const { message } = (await auth.response.json()) as { message: string };
      return apiError(503, 'auth_unavailable', message, {
        retryAfter: Number(auth.response.headers.get('Retry-After')) || 1,
      });
    }
    return auth.response;
  }
  authorizedActors.set(req, auth.actor);
  const subject =
    auth.actor.userId ??
    auth.actor.subject ??
    (auth.apiKey ? `key:${auth.apiKey.id}` : undefined);
  const scopes = auth.apiKey
    ? auth.actor.scopes
      ? [...auth.actor.scopes]
      : undefined
    : [
        ...new Set([
          ...DEFAULT_USER_SCOPES,
          ...(auth.actor.scopes ?? []),
        ]),
      ];
  return createActor({
    subject,
    tenantId: auth.actor.tenantId,
    roles: [auth.actor.role],
    scopes,
    authMethod: auth.apiKey ? 'api_key' : 'session',
  });
}

function lazyByDb<T>(init: (env: NodeJS.ProcessEnv) => Promise<T>) {
  let cached: { db: ReturnType<typeof getCoreDbClient>; promise: Promise<T> } | undefined;
  return (env: NodeJS.ProcessEnv = process.env): Promise<T> => {
    const db = getCoreDbClient();
    if (!cached || cached.db !== db) {
      const promise = init(env).catch((err) => {
        if (cached?.promise === promise) cached = undefined;
        throw err;
      });
      cached = { db, promise };
    }
    return cached.promise;
  };
}

const getAgents = lazyByDb(async (env: NodeJS.ProcessEnv) => {
  await runMigrations();
  await configManager.hydrateFromDatabase(true);
  const manager = configManager.providerSettings;
  if (!manager) throw new Error('Settings could not be read');
  const db = getCoreDbClient();
  const agents = createServiceAgents({
    service: 'af-rsch',
    tools: RSCH_AGENT_TOOLS,
    knowledge: RSCH_AGENT_KNOWLEDGE,
    db,
    mcpServers: createMcpServerRegistry(db),
    settings: { schema: SETTINGS_SCHEMA, manager },
    auth: {
      authorize: authorizeServiceAgentRequest,
      csrf: {
        sessionCookieName: SESSION_COOKIE_NAME,
        publicUrl: getOidcConfig().publicUrl || undefined,
        prefersBearer: false,
      },
    },
    audit: (entry) =>
      logAuditEvent({
        actor: entry.actor ?? null,
        authMethod:
          (entry.authMethod as Parameters<
            typeof logAuditEvent
          >[0]['authMethod']) ?? 'local',
        resource: auditResourceStorage.getStore() ?? '/api/assistant',
        action: entry.action,
        summary: entry.summary ?? entry.action,
        outcome: 'success',
        tenantId: entry.tenantId ?? undefined,
      }),
    modelRoles: agentModelRoles,
    a2a: RSCH_A2A_OPTIONS,
    env,
  });
  return { manager, agents };
});

export async function handleAgentRequest(
  address: keyof ServiceAgents,
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Response> {
  try {
    const { manager, agents } = await getAgents(env);
    if (address !== 'agentCard') {
      await configManager.hydrateFromDatabase(true);
      await manager.load();
    }
    return await auditResourceStorage.run(
      ADDRESS_AUDIT_RESOURCE[address],
      () => agents[address](request),
    );
  } catch {
    return apiError(503, 'service_unavailable', 'Assistant unavailable', {
      headers: { 'cache-control': 'no-store' },
    });
  }
}

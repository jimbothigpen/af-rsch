import { NextRequest } from 'next/server';
import { z } from 'zod';
import {
buildConfigAssistantSystemPrompt,
CONFIG_DIFF_TOOL,
CONFIG_ESCALATION_TOOL,
type ConfigAssistantEntry,
} from '@agent-fabric/core/ui';
import {
createAgentRunner,
type AgentTool,
} from '@agent-fabric/core/agent';
import { REDACTED } from '@agent-fabric/core/config';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { enforceCsrf, requireAdmin } from '@/lib/auth/session';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';
import { getModelRolesConfig, resolveRoleLLM } from '@/lib/models/roles';
import { toChatModel } from '@/lib/models/chatModel';
import configManager from '@/lib/config';
import ModelRegistry from '@/lib/models/registry';
import { logAuditEvent } from '@/lib/audit/logger';
import { resolveDefaultModels } from '@/lib/search/executeSearch';

export const dynamic = 'force-dynamic';

const CONFIG_SCHEMA = [
  {
    key: 'search.searxngURL',
    label: 'SearXNG URL',
    description: 'Base URL of the SearXNG instance used for web search.',
    type: 'string' as const,
  },
  {
    key: 'preferences.theme',
    label: 'Theme',
    description: 'UI theme (light or dark).',
    type: 'enum' as const,
    enumValues: ['light', 'dark'],
  },
  {
    key: 'personalization.measurementUnits',
    label: 'Measurement units',
    description: 'Unit system for answers and tool results.',
    type: 'enum' as const,
    enumValues: ['auto', 'imperial', 'metric'],
  },
  {
    key: 'modelRoles',
    label: 'Model roles',
    description: 'Per-role model target bindings.',
    type: 'string' as const,
  },
];

function redactedEntries(): ConfigAssistantEntry[] {
  const redacted = configManager.getRedactedConfig() as Record<string, any>;
  const out: ConfigAssistantEntry[] = [];
  for (const [key, value] of Object.entries(redacted)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'object') {
      out.push({
        key,
        value: JSON.stringify(value),
        isSecret: false,
        updatedAt: null,
      });
      continue;
    }
    out.push({
      key,
      value: String(value),
      isSecret: value === REDACTED,
      updatedAt: null,
    });
  }
  return out;
}

const proposeConfigDiff: AgentTool = {
  name: CONFIG_DIFF_TOOL,
  description:
    'Propose exact configuration setting changes for the operator to confirm.',
  readOnly: true,
  inputSchema: z
    .object({
      summary: z.string().optional().describe('Short rationale for the change'),
      diffs: z
        .array(
          z.object({
            key: z.string().min(1).describe('Dotted config key'),
            before: z.string().nullable().optional(),
            after: z.string().describe('Proposed value'),
            secret: z.boolean().optional(),
            action: z.enum(['set', 'delete']).optional(),
          }),
        )
        .min(1),
    })
    .strict(),
  execute: (args) => ({ ok: true, proposal: args }),
};

const requestFeature: AgentTool = {
  name: CONFIG_ESCALATION_TOOL,
  description:
    'Request a code change that cannot be expressed as configuration.',
  readOnly: true,
  inputSchema: z
    .object({
      title: z.string().min(1),
      summary: z.string().min(1),
      details: z.unknown().optional(),
    })
    .strict(),
  execute: (args) => ({ ok: true, escalation: args }),
};

async function resolveAssistantModel() {
  const registry = new ModelRegistry();
  const { llm } = await resolveDefaultModels();
  const roles = getModelRolesConfig();
  const preferred = roles.writerBalanced?.enabled
    ? resolveRoleLLM('writerBalanced', llm, registry)
    : llm;
  return toChatModel(preferred, 'af-rsch-config-assistant');
}

export async function POST(req: NextRequest): Promise<Response> {
  const csrf = enforceCsrf(req);
  if (csrf) return csrf;

  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  const parsed = await parseJsonBody<{ message?: unknown; messages?: unknown }>(req);
  if (!parsed.ok) return parsed.response;

  let input = '';
  const body = parsed.data;
  if (typeof body?.message === 'string') {
    input = body.message;
  } else if (Array.isArray(body?.messages)) {
    input = (body.messages as Array<{ content?: unknown }>)
      .map((m) => (typeof m?.content === 'string' ? m.content : ''))
      .filter(Boolean)
      .join('\n');
  }

  if (!input.trim()) {
    return Response.json({ error: 'message required' }, { status: 400 });
  }

  const tenantId = normalizeTenantId(
    (auth.user as { tenantId?: string | null } | null)?.tenantId,
  );

  try {
    const model = await resolveAssistantModel();
    const runner = createAgentRunner({
      modelRole: 'writerBalanced',
      tenantId,
      resolveModel: () => model,
      systemPrompt: buildConfigAssistantSystemPrompt(
        redactedEntries(),
        CONFIG_SCHEMA,
      ),
      tools: [proposeConfigDiff, requestFeature],
      maxSteps: 4,
      timeoutMs: 60_000,
      onAudit: (summary) => {
        logAuditEvent({
          actor: auth.user,
          authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
          resource: '/api/admin/config-assistant',
          action: 'run',
          summary: `Config assistant run (${summary.finishReason}, ${summary.steps} steps)`,
          outcome: summary.error ? 'failure' : 'success',
          tenantId,
        });
      },
    });

    return runner.stream(input).toSseResponse();
  } catch (err) {
    logAuditEvent({
      actor: auth.user,
      authMethod: auth.oidcEnabled ? 'oidc_session' : 'local',
      resource: '/api/admin/config-assistant',
      action: 'run',
      summary: 'Config assistant run failed',
      outcome: 'failure',
      tenantId,
    });
    return Response.json(
      {
        error: 'config_assistant_unavailable',
        message: err instanceof Error ? err.message : 'Assistant unavailable',
      },
      { status: 503 },
    );
  }
}

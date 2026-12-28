import crypto from 'crypto';
import z from 'zod';
import type { AgentTool } from '@agent-fabric/core/agent';
import type SessionManager from '@/lib/session';
import type { ResearchPlanStep, UIBlock } from '@/lib/types';
import type { SourceRegistry } from './sourceRegistry';
import type { JobScratchpad } from './scratchpad';
import type { SubagentCoordinator } from './subagentCoordinator';
import { publishJobEvent } from './jobEvents';
import { richUIBlockSchema, validateRichUIBlock } from './uiSchemas';
import type { EffortProfile, ResearchJobStatus, ResearchPlan } from './types';

export const createPlanSchema = z.object({
  title: z.string().describe('Short descriptive title for this research plan.'),
  steps: z
    .array(
      z.object({
        id: z.string().describe('Short step ID like s1, s2.'),
        title: z.string().describe('Concise action title for this research step.'),
        specialist: z
          .enum(['web_researcher', 'academic_analyst', 'kb_and_mcp', 'fact_verifier'])
          .optional(),
        status: z
          .enum(['pending', 'running', 'completed', 'skipped', 'failed'])
          .optional(),
        note: z.string().optional(),
      }),
    )
    .min(1)
    .max(10),
});

export const spawnSubagentSchema = z.object({
  specialist: z
    .enum(['web_researcher', 'academic_analyst', 'kb_and_mcp', 'fact_verifier'])
    .describe('Specialist toolset preset for this subagent.'),
  goal: z
    .string()
    .describe('Specific, self-contained research question or verification task.'),
  maxSteps: z.number().int().min(1).max(12).optional(),
  planStepId: z.string().optional().describe('Optional plan step ID linked to this subagent.'),
});

export const checkSubagentsSchema = z.object({});

export const waitSubagentsSchema = z.object({
  ids: z.array(z.string()).optional().describe('Optional specific subagent IDs to await.'),
  mode: z
    .enum(['any', 'all'])
    .default('all')
    .describe('"any" returns as soon as the first finishes (reactive steering); "all" waits for all.'),
  timeoutMs: z.number().int().min(500).max(180000).optional(),
});

export const cancelSubagentSchema = z.object({
  id: z.string().describe('Subagent ID to cancel.'),
  reason: z.string().optional(),
});

export const listScratchpadSchema = z.object({});

export const readScratchpadSchema = z.object({
  key: z.string().describe('Scratchpad note key to read.'),
});

export const writeScratchpadSchema = z.object({
  key: z.string().describe('Scratchpad note key.'),
  content: z.string().describe('Markdown content to save.'),
});

export const renderUiBlockSchema = z.object({
  block: richUIBlockSchema.describe(
    'Validated UI block object with kind: comparison_table | chart | diagram | artifact.',
  ),
});

export const finishResearchSchema = z.object({
  synthesisOutline: z
    .string()
    .describe('Concise section outline and key takeaways for the final Writer.'),
});

export function buildOrchestratorTools(
  profile: EffortProfile,
  context: OrchestratorToolContext,
): AgentTool[] {
  return [
    {
      name: 'create_plan',
      description:
        'Create or update the live research plan shown to the user. Call this first with 2-6 focused steps.',
      inputSchema: createPlanSchema,
      execute: async (args) => (await createPlan(args, context)).content,
    },
    {
      name: 'spawn_subagent',
      description: `Launch a specialist research subagent asynchronously (non-blocking). Returns subagentId immediately. Budget: up to ${profile.maxSubagents} subagents total, ${profile.maxConcurrency} running concurrently.`,
      inputSchema: spawnSubagentSchema,
      execute: (args) => spawnSubagent(args, context).content,
    },
    {
      name: 'check_subagents',
      description: 'Non-blocking status check of all spawned subagents.',
      inputSchema: checkSubagentsSchema,
      execute: (args) => checkSubagents(args, context).content,
    },
    {
      name: 'wait_subagents',
      description:
        'Wait for spawned subagents to finish ("any" for reactive steering when the first finishes, or "all").',
      inputSchema: waitSubagentsSchema,
      execute: async (args) => (await waitSubagents(args, context)).content,
    },
    {
      name: 'cancel_subagent',
      description: 'Cancel a slow or redundant running subagent.',
      inputSchema: cancelSubagentSchema,
      execute: (args) => cancelSubagent(args, context).content,
    },
    {
      name: 'list_scratchpad',
      description: 'List notes saved by subagents in the shared job scratchpad.',
      inputSchema: listScratchpadSchema,
      execute: (args) => listScratchpad(args, context).content,
    },
    {
      name: 'read_scratchpad',
      description: 'Read a distilled subagent note from the scratchpad by key.',
      inputSchema: readScratchpadSchema,
      execute: async (args) => (await readScratchpad(args, context)).content,
    },
    {
      name: 'write_scratchpad',
      description: 'Save a synthesis note or gap analysis to the scratchpad.',
      inputSchema: writeScratchpadSchema,
      execute: async (args) => (await writeScratchpad(args, context)).content,
    },
    {
      name: 'render_ui_block',
      description:
        'Emit an interactive Generative UI block (comparison_table, chart, diagram, or artifact) directly into the answer stream when a visual meaningfully improves clarity.',
      inputSchema: renderUiBlockSchema,
      execute: (args) => renderUiBlock(args, context).content,
    },
    {
      name: 'finish_research',
      description:
        'Finish research orchestration and hand curated findings + [1..N] sources to the final Writer.',
      inputSchema: finishResearchSchema,
      execute: (args) => finishResearch(args, context).content,
    },
  ];
}

export interface OrchestratorToolContext {
  jobId: string;
  session: SessionManager;
  coordinator: SubagentCoordinator;
  sourceRegistry: SourceRegistry;
  scratchpad: JobScratchpad;
  getStatus: () => ResearchJobStatus;
  setStatus: (status: ResearchJobStatus) => void;
  getPlan: () => ResearchPlan | undefined;
  setPlan: (plan: ResearchPlan) => void;
  emitOrUpdatePlanBlock: (awaitingApproval?: boolean) => void;
  persistJob: (
    patch?: Partial<{
      status: ResearchJobStatus;
      planJson: Record<string, any> | null;
      sourceRegistryJson: Record<string, any>[];
      error: string | null;
      completedAt: string | null;
    }>,
  ) => Promise<void>;
  waitForPlanApproval: () => Promise<boolean>;
  getCleanText: () => string;
  setSynthesisOutline: (outline: string | undefined) => void;
  setFinished: (finished: boolean) => void;
}

export interface OrchestratorToolResult {
  content: string;
  breakLoop?: boolean;
}

export type OrchestratorToolHandler = (
  args: unknown,
  context: OrchestratorToolContext,
) => Promise<OrchestratorToolResult> | OrchestratorToolResult;

export async function createPlan(
  args: unknown,
  context: OrchestratorToolContext,
): Promise<OrchestratorToolResult> {
  const parsed = createPlanSchema.safeParse(args || {});
  if (!parsed.success) {
    return {
      content: JSON.stringify({ error: 'Invalid plan format' }),
    };
  }
  const steps: ResearchPlanStep[] = parsed.data.steps.map((s, idx) => ({
    id: s.id || `s${idx + 1}`,
    title: s.title,
    specialist: s.specialist,
    status: s.status || 'pending',
    note: s.note,
  }));
  const plan: ResearchPlan = { title: parsed.data.title, steps };
  context.setPlan(plan);
  context.setStatus('running');
  context.emitOrUpdatePlanBlock(false);
  await context.persistJob({ status: 'running', planJson: plan });

  // Optional interactive Plan Approval Gate (Deep mode + toggle on)
  const approved = await context.waitForPlanApproval();
  if (!approved) {
    return {
      content: JSON.stringify({ approved: false, cancelled: true }),
      breakLoop: true,
    };
  }

  return {
    content: JSON.stringify({
      ok: true,
      plan: context.getPlan(),
    }),
  };
}

export function spawnSubagent(
  args: unknown,
  context: OrchestratorToolContext,
): OrchestratorToolResult {
  const parsed = spawnSubagentSchema.safeParse(args || {});
  if (!parsed.success) {
    return {
      content: JSON.stringify({ error: 'Invalid spawn_subagent arguments' }),
    };
  }
  if (context.getStatus() === 'planning') {
    context.setStatus('running');
    context.emitOrUpdatePlanBlock(false);
  }
  const res = context.coordinator.spawn({
    specialist: parsed.data.specialist,
    goal: parsed.data.goal,
    maxSteps: parsed.data.maxSteps,
    planStepId: parsed.data.planStepId,
  });
  return {
    content: JSON.stringify({
      ...res,
      activeCount: context.coordinator.getActiveCount(),
      remainingBudget: context.coordinator.getRemainingBudget(),
    }),
  };
}

export function checkSubagents(
  _args: unknown,
  context: OrchestratorToolContext,
): OrchestratorToolResult {
  return {
    content: JSON.stringify({
      subagents: context.coordinator.check(),
      remainingBudget: context.coordinator.getRemainingBudget(),
      sourceCount: context.sourceRegistry.size(),
    }),
  };
}

export async function waitSubagents(
  args: unknown,
  context: OrchestratorToolContext,
): Promise<OrchestratorToolResult> {
  const parsed = waitSubagentsSchema.safeParse(args || {});
  const waitRes = await context.coordinator.wait(
    parsed.success ? parsed.data : { mode: 'all' },
  );
  return {
    content: JSON.stringify({
      timedOut: waitRes.timedOut,
      completedIds: waitRes.completedIds,
      subagents: waitRes.subagents,
      sourceCount: context.sourceRegistry.size(),
    }),
  };
}

export function cancelSubagent(
  args: unknown,
  context: OrchestratorToolContext,
): OrchestratorToolResult {
  const parsed = cancelSubagentSchema.safeParse(args || {});
  const ok = parsed.success
    ? context.coordinator.cancel(parsed.data.id, parsed.data.reason)
    : false;
  return {
    content: JSON.stringify({ cancelled: ok }),
  };
}

export function listScratchpad(
  _args: unknown,
  context: OrchestratorToolContext,
): OrchestratorToolResult {
  return {
    content: JSON.stringify(context.scratchpad.listNotes()),
  };
}

export async function readScratchpad(
  args: unknown,
  context: OrchestratorToolContext,
): Promise<OrchestratorToolResult> {
  const parsed = readScratchpadSchema.safeParse(args || {});
  const entry = parsed.success
    ? await context.scratchpad.readNote(parsed.data.key)
    : null;
  return {
    content: entry
      ? entry.content.slice(0, 8000)
      : JSON.stringify({ error: 'Scratchpad note not found' }),
  };
}

export async function writeScratchpad(
  args: unknown,
  context: OrchestratorToolContext,
): Promise<OrchestratorToolResult> {
  const parsed = writeScratchpadSchema.safeParse(args || {});
  if (parsed.success) {
    const saved = await context.scratchpad.writeNote(
      parsed.data.key,
      parsed.data.content,
      'orchestrator',
      'draft',
    );
    return {
      content: JSON.stringify({ ok: true, key: saved.key }),
    };
  }
  return {
    content: JSON.stringify({ error: 'Invalid write_scratchpad arguments' }),
  };
}

export function renderUiBlock(
  args: unknown,
  context: OrchestratorToolContext,
): OrchestratorToolResult {
  const candidate =
    args && typeof args === 'object' && 'block' in args
      ? (args as Record<string, unknown>).block
      : args;
  const validated = validateRichUIBlock(candidate);
  if (validated.ok) {
    const uiBlock: UIBlock = {
      id: `ui_${validated.data.kind}_${crypto.randomBytes(4).toString('hex')}`,
      type: 'ui',
      data: validated.data,
    };
    context.session.emitBlock(uiBlock);
    publishJobEvent(context.jobId, 'ui_block', { block: uiBlock });
    return {
      content: JSON.stringify({ ok: true, id: uiBlock.id, kind: validated.data.kind }),
    };
  }
  return {
    content: JSON.stringify({ ok: false, error: validated.error }),
  };
}

export function finishResearch(
  args: unknown,
  context: OrchestratorToolContext,
): OrchestratorToolResult {
  const parsed = finishResearchSchema.safeParse(args || {});
  context.setSynthesisOutline(
    parsed.success ? parsed.data.synthesisOutline : context.getCleanText(),
  );
  context.setFinished(true);
  return {
    content: JSON.stringify({ ok: true }),
  };
}

export const ORCHESTRATOR_TOOL_HANDLERS: Record<string, OrchestratorToolHandler> = {
  create_plan: createPlan,
  spawn_subagent: spawnSubagent,
  check_subagents: checkSubagents,
  wait_subagents: waitSubagents,
  cancel_subagent: cancelSubagent,
  list_scratchpad: listScratchpad,
  read_scratchpad: readScratchpad,
  write_scratchpad: writeScratchpad,
  render_ui_block: renderUiBlock,
  finish_research: finishResearch,
};

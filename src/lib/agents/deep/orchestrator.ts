import crypto from 'crypto';
import z from 'zod';
import type SessionManager from '@/lib/session';
import type {
  ResearchPlanBlockData,
  ResearchPlanStep,
  UIBlock,
} from '@/lib/types';
import type { Tool } from '@/lib/models/types';
import dbRepo from '@/lib/db/repository';
import formatChatHistoryAsString from '@/lib/utils/formatHistory';
import { buildNativeMcpTools } from '@/lib/mcp/client';
import { getActorOwnerSubject, SYSTEM_ADMIN_ACTOR } from '@/lib/rag/service';
import { createAgentRunner } from '@agent-fabric/core/agent';
import type { AgentControl, AgentTool, ChatMessage } from '@agent-fabric/core/agent';
import { SourceRegistry } from './sourceRegistry';
import { JobScratchpad } from './scratchpad';
import { SubagentCoordinator } from './subagentCoordinator';
import { runWithCheckpoints, toAgentTool, toChatModel } from './agentRunner';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { registerActiveJob, unregisterActiveJob } from './jobControl';
import { publishJobEvent } from './jobEvents';
import { richUIBlockSchema, validateRichUIBlock } from './uiSchemas';
import {
  getEffortProfile,
  type DeepResearchOrchestratorInput,
  type DeepResearchResult,
  type EffortProfile,
  type ResearchJobStatus,
  type ResearchPlan,
  type SubagentSpecialist,
} from './types';

const createPlanSchema = z.object({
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

const spawnSubagentSchema = z.object({
  specialist: z
    .enum(['web_researcher', 'academic_analyst', 'kb_and_mcp', 'fact_verifier'])
    .describe('Specialist toolset preset for this subagent.'),
  goal: z
    .string()
    .describe('Specific, self-contained research question or verification task.'),
  maxSteps: z.number().int().min(1).max(12).optional(),
  planStepId: z.string().optional().describe('Optional plan step ID linked to this subagent.'),
});

const checkSubagentsSchema = z.object({});

const waitSubagentsSchema = z.object({
  ids: z.array(z.string()).optional().describe('Optional specific subagent IDs to await.'),
  mode: z
    .enum(['any', 'all'])
    .default('all')
    .describe('"any" returns as soon as the first finishes (reactive steering); "all" waits for all.'),
  timeoutMs: z.number().int().min(500).max(180000).optional(),
});

const cancelSubagentSchema = z.object({
  id: z.string().describe('Subagent ID to cancel.'),
  reason: z.string().optional(),
});

const listScratchpadSchema = z.object({});

const readScratchpadSchema = z.object({
  key: z.string().describe('Scratchpad note key to read.'),
});

const writeScratchpadSchema = z.object({
  key: z.string().describe('Scratchpad note key.'),
  content: z.string().describe('Markdown content to save.'),
});

const finishResearchSchema = z.object({
  synthesisOutline: z
    .string()
    .describe('Concise section outline and key takeaways for the final Writer.'),
});

const renderUIBlockSchema = z.object({
  block: richUIBlockSchema.describe(
    'Validated UI block object with kind: comparison_table | chart | diagram | artifact.',
  ),
});

function buildOrchestratorTools(profile: EffortProfile): Tool[] {
  return [
    {
      name: 'create_plan',
      description:
        'Create or update the live research plan shown to the user. Call this first with 2-6 focused steps.',
      schema: createPlanSchema,
    },
    {
      name: 'spawn_subagent',
      description: `Launch a specialist research subagent asynchronously (non-blocking). Returns subagentId immediately. Budget: up to ${profile.maxSubagents} subagents total, ${profile.maxConcurrency} running concurrently.`,
      schema: spawnSubagentSchema,
    },
    {
      name: 'check_subagents',
      description: 'Non-blocking status check of all spawned subagents.',
      schema: checkSubagentsSchema,
    },
    {
      name: 'wait_subagents',
      description:
        'Wait for spawned subagents to finish ("any" for reactive steering when the first finishes, or "all").',
      schema: waitSubagentsSchema,
    },
    {
      name: 'cancel_subagent',
      description: 'Cancel a slow or redundant running subagent.',
      schema: cancelSubagentSchema,
    },
    {
      name: 'list_scratchpad',
      description: 'List notes saved by subagents in the shared job scratchpad.',
      schema: listScratchpadSchema,
    },
    {
      name: 'read_scratchpad',
      description: 'Read a distilled subagent note from the scratchpad by key.',
      schema: readScratchpadSchema,
    },
    {
      name: 'write_scratchpad',
      description: 'Save a synthesis note or gap analysis to the scratchpad.',
      schema: writeScratchpadSchema,
    },
    {
      name: 'render_ui_block',
      description:
        'Emit an interactive Generative UI block (comparison_table, chart, diagram, or artifact) directly into the answer stream when a visual meaningfully improves clarity.',
      schema: renderUIBlockSchema,
    },
    {
      name: 'finish_research',
      description:
        'Finish research orchestration and hand curated findings + [1..N] sources to the final Writer.',
      schema: finishResearchSchema,
    },
  ];
}

/**
 * Unified, effort-driven Lead Research Orchestrator powering Balanced, Quality, and Deep modes.
 * Coordinates non-blocking async subagents, shared SourceRegistry, JobScratchpad, optional
 * Plan Approval Gate, live steering, and optional fact-verification pass.
 */
export class DeepResearchOrchestrator {
  async run(
    session: SessionManager,
    input: DeepResearchOrchestratorInput,
  ): Promise<DeepResearchResult> {
    const profile = getEffortProfile(input.effort, input.maxConcurrency);
    const timeoutsDisabled =
      Boolean(input.disableTimeouts) || input.maxDurationSeconds === 0;
    const effectiveTotalDurationMs = timeoutsDisabled
      ? Number.POSITIVE_INFINITY
      : typeof input.maxDurationSeconds === 'number' && input.maxDurationSeconds > 0
        ? Math.max(15_000, input.maxDurationSeconds * 1000)
        : profile.maxTotalDurationMs;
    const effectiveSubagentTimeoutMs = timeoutsDisabled
      ? 0
      : typeof input.maxDurationSeconds === 'number' && input.maxDurationSeconds > 0
        ? Math.min(profile.defaultSubagentTimeoutMs, effectiveTotalDurationMs)
        : profile.defaultSubagentTimeoutMs;

    const jobId = input.jobId || `job_${crypto.randomBytes(6).toString('hex')}`;
    const persistToDb = input.persistToDb ?? true;
    const nowIso = new Date().toISOString();

    const sourceRegistry = new SourceRegistry();
    const scratchpad = new JobScratchpad(jobId, { persistToDb });

    let status: ResearchJobStatus = 'planning';
    let currentPlan: ResearchPlan | undefined;
    let planBlockId: string | null = null;
    let synthesisOutline: string | undefined;
    let cancelled = false;
    let approvalResolved = false;
    const steeringQueue: string[] = [];

    let approvalResolver:
      | ((decision: { approved: boolean; editedPlan?: ResearchPlan }) => void)
      | null = null;

    const persistJob = async (
      patch?: Partial<{
        status: ResearchJobStatus;
        planJson: Record<string, any> | null;
        sourceRegistryJson: Record<string, any>[];
        error: string | null;
        completedAt: string | null;
      }>,
    ) => {
      if (!persistToDb) return;
      await dbRepo
        .updateResearchJob(jobId, {
          status: patch?.status ?? status,
          planJson: patch?.planJson !== undefined ? patch.planJson : currentPlan ?? null,
          sourceRegistryJson:
            patch?.sourceRegistryJson ?? sourceRegistry.toJSON(),
          error: patch?.error,
          completedAt: patch?.completedAt,
        })
        .catch((err) => {
          console.warn(
            `[DeepResearchOrchestrator] Failed to update job ${jobId}:`,
            err instanceof Error ? err.message : err,
          );
        });
    };

    const emitOrUpdatePlanBlock = (awaitingApproval = false) => {
      if (!profile.emitPlanBlock || !currentPlan) return;
      const data: ResearchPlanBlockData = {
        kind: 'plan',
        jobId,
        title: currentPlan.title,
        effort: profile.effort,
        status:
          status === 'queued' ? 'planning' : status,
        awaitingApproval,
        steps: currentPlan.steps,
      };
      if (!planBlockId) {
        planBlockId = `ui_plan_${crypto.randomBytes(5).toString('hex')}`;
        const block: UIBlock = {
          id: planBlockId,
          type: 'ui',
          data,
        };
        session.emitBlock(block);
      } else {
        session.updateBlock(planBlockId, [
          { op: 'replace', path: '/data', value: data },
        ]);
      }
      publishJobEvent(jobId, 'plan', {
        status,
        awaitingApproval,
        plan: currentPlan,
      });
    };

    const syncPlanStepFromSubagent = (
      planStepId: string | undefined,
      subStatus: string,
    ) => {
      if (!planStepId || !currentPlan) return;
      const step = currentPlan.steps.find((s) => s.id === planStepId);
      if (!step) return;
      if (subStatus === 'running') step.status = 'running';
      else if (subStatus === 'completed') step.status = 'completed';
      else if (subStatus === 'failed') step.status = 'failed';
      else if (subStatus === 'cancelled') step.status = 'skipped';
      emitOrUpdatePlanBlock(false);
    };

    const nativeMcp = await buildNativeMcpTools(
      input.ragActor || SYSTEM_ADMIN_ACTOR,
      input.mcpServerIds,
      input.sources.includes('mcp'),
    );

    const coordinator = new SubagentCoordinator({
      jobId,
      effort: profile.effort,
      maxConcurrency: profile.maxConcurrency,
      maxSubagents: profile.maxSubagents,
      defaultMaxSteps: profile.maxSubagentSteps,
      defaultTimeoutMs: effectiveSubagentTimeoutMs,
      session,
      sourceRegistry,
      scratchpad,
      subagentLlm: input.subagentLlm,
      verifierLlm: input.verifierLlm,
      embedding: input.embedding,
      sources: input.sources,
      nativeMcp,
      fileIds: input.fileIds,
      classification: input.classification,
      ragActor: input.ragActor,
      ragCollection: input.ragCollection,
      persistToDb,
      subagentRunnerOverride: input.subagentRunnerOverride,
      domains: input.domains,
      onStateChange: (s) => {
        syncPlanStepFromSubagent(s.planStepId, s.status);
      },
    });

    const ownerSubject =
      input.userId ?? getActorOwnerSubject(input.ragActor);
    const tenantId = normalizeTenantId(input.ragActor?.tenantId);

    if (persistToDb) {
      await dbRepo
        .createResearchJob({
          id: jobId,
          chatId: input.chatId ?? null,
          messageId: input.messageId ?? null,
          userId: ownerSubject,
          createdBy: ownerSubject ?? '',
          tenantId,
          status: 'planning',
          effort: profile.effort,
          query: input.query,
          configJson: {
            sources: input.sources,
            maxConcurrency: profile.maxConcurrency,
            maxSubagents: profile.maxSubagents,
            reviewPlanFirst: Boolean(input.reviewPlanFirst),
            domains: input.domains ?? null,
          },
          planJson: null,
          sourceRegistryJson: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        })
        .catch((err) => {
          console.warn(
            `[DeepResearchOrchestrator] Failed to create job ${jobId}:`,
            err instanceof Error ? err.message : err,
          );
        });
    }

    registerActiveJob({
      jobId,
      userId: ownerSubject,
      createdBy: ownerSubject ?? '',
      tenantId,
      cancelJob: (reason) => {
        cancelled = true;
        status = 'cancelled';
        coordinator.cancelAll(reason || 'Cancelled by user');
        if (approvalResolver) {
          const r = approvalResolver;
          approvalResolver = null;
          r({ approved: false });
        }
        emitOrUpdatePlanBlock(false);
        void persistJob({
          status: 'cancelled',
          error: reason || 'Cancelled by user',
          completedAt: new Date().toISOString(),
        });
      },
      cancelSubagent: (subId, reason) => coordinator.cancel(subId, reason),
      retrySubagent: (subId) => coordinator.retry(subId),
      approvePlan: (editedPlan) => {
        if (!approvalResolver) return false;
        const r = approvalResolver;
        approvalResolver = null;
        r({ approved: true, editedPlan });
        return true;
      },
      steer: (instruction) => {
        if (instruction.trim()) {
          steeringQueue.push(instruction.trim());
        }
      },
    });

    const waitForPlanApproval = async (): Promise<boolean> => {
      if (approvalResolved || !input.reviewPlanFirst || !profile.allowApprovalGate) {
        return true;
      }
      status = 'awaiting_approval';
      emitOrUpdatePlanBlock(true);
      await persistJob({ status: 'awaiting_approval' });

      const decision = await new Promise<{
        approved: boolean;
        editedPlan?: ResearchPlan;
      }>((resolve) => {
        approvalResolver = resolve;
      });

      approvalResolved = true;
      if (!decision.approved || cancelled) {
        cancelled = true;
        status = 'cancelled';
        emitOrUpdatePlanBlock(false);
        return false;
      }

      if (decision.editedPlan && decision.editedPlan.steps?.length > 0) {
        currentPlan = decision.editedPlan;
      }
      status = 'running';
      emitOrUpdatePlanBlock(false);
      await persistJob({ status: 'running' });
      return true;
    };

    try {
      let finished = false;
      let approvalPending = false;
      const startTime = Date.now();

      const agentTools: AgentTool[] = buildOrchestratorTools(profile).map((tool) =>
        toAgentTool(tool, async (args) => {
          switch (tool.name) {
            case 'create_plan': {
              const parsed = createPlanSchema.parse(args);
              const steps: ResearchPlanStep[] = parsed.steps.map((s, idx) => ({
                id: s.id || `s${idx + 1}`,
                title: s.title,
                specialist: s.specialist,
                status: s.status || 'pending',
                note: s.note,
              }));
              currentPlan = { title: parsed.title, steps };
              status = 'running';
              emitOrUpdatePlanBlock(false);
              await persistJob({ status: 'running', planJson: currentPlan });
              if (input.reviewPlanFirst && profile.allowApprovalGate && !approvalResolved) {
                approvalPending = true;
              }
              return { ok: true, plan: currentPlan };
            }

            case 'spawn_subagent': {
              const parsed = spawnSubagentSchema.parse(args);
              if (status === 'planning') {
                status = 'running';
                emitOrUpdatePlanBlock(false);
              }
              const res = coordinator.spawn({
                specialist: parsed.specialist,
                goal: parsed.goal,
                maxSteps: parsed.maxSteps,
                planStepId: parsed.planStepId,
              });
              return {
                ...res,
                activeCount: coordinator.getActiveCount(),
                remainingBudget: coordinator.getRemainingBudget(),
              };
            }

            case 'check_subagents':
              return {
                subagents: coordinator.check(),
                remainingBudget: coordinator.getRemainingBudget(),
                sourceCount: sourceRegistry.size(),
              };

            case 'wait_subagents': {
              const parsed = waitSubagentsSchema.parse(args);
              const waitRes = await coordinator.wait(parsed);
              return {
                timedOut: waitRes.timedOut,
                completedIds: waitRes.completedIds,
                subagents: waitRes.subagents,
                sourceCount: sourceRegistry.size(),
              };
            }

            case 'cancel_subagent': {
              const parsed = cancelSubagentSchema.parse(args);
              return { cancelled: coordinator.cancel(parsed.id, parsed.reason) };
            }

            case 'list_scratchpad':
              return scratchpad.listNotes();

            case 'read_scratchpad': {
              const parsed = readScratchpadSchema.parse(args);
              const entry = await scratchpad.readNote(parsed.key);
              return entry ? entry.content.slice(0, 8000) : { error: 'Scratchpad note not found' };
            }

            case 'write_scratchpad': {
              const parsed = writeScratchpadSchema.parse(args);
              const saved = await scratchpad.writeNote(
                parsed.key,
                parsed.content,
                'orchestrator',
                'draft',
              );
              return { ok: true, key: saved.key };
            }

            case 'render_ui_block': {
              const parsed = renderUIBlockSchema.parse(args);
              const validated = validateRichUIBlock(parsed.block);
              if (!validated.ok) {
                return { ok: false, error: validated.error };
              }
              const uiBlock: UIBlock = {
                id: `ui_${validated.data.kind}_${crypto.randomBytes(4).toString('hex')}`,
                type: 'ui',
                data: validated.data,
              };
              session.emitBlock(uiBlock);
              publishJobEvent(jobId, 'ui_block', { block: uiBlock });
              return { ok: true, id: uiBlock.id, kind: validated.data.kind };
            }

            case 'finish_research': {
              const parsed = finishResearchSchema.parse(args);
              synthesisOutline = parsed.synthesisOutline;
              finished = true;
              return { ok: true };
            }

            default:
              return { error: `Unknown tool: ${tool.name}` };
          }
        }),
      );

      const today = new Date().toISOString().slice(0, 10);
      const enabledSourcesStr = input.sources.join(', ') || 'web';
      const mcpHint =
        nativeMcp.tools.length > 0
          ? `Active External MCP servers: ${nativeMcp.servers.map((s) => s.name).join(', ')} (${nativeMcp.tools.length} native tools available to the kb_and_mcp specialist — spawn kb_and_mcp when the user's question benefits from these servers).`
          : '';

      const systemPrompt = [
        `You are the Lead Research Orchestrator for Agent Fabric Research (effort=${profile.effort}, date=${today}).`,
        `Available sources: ${enabledSourcesStr}${input.fileIds.length > 0 ? ', uploaded_files' : ''}.`,
        ...(mcpHint ? [mcpHint] : []),
        `Subagent budget: up to ${profile.maxSubagents} subagents total (max ${profile.maxConcurrency} concurrent, ${profile.maxSubagentSteps} steps each).`,
        'Workflow:',
        '1. Call create_plan with 2-5 focused, non-overlapping research steps.',
        '2. Call spawn_subagent for independent angles in parallel (it is NON-BLOCKING and returns immediately). Choose the best specialist: web_researcher, academic_analyst, or kb_and_mcp. Do NOT spawn fact_verifier in the initial batch — run research subagents first so the scratchpad has notes to verify.',
        '3. Call wait_subagents (mode="any" for reactive steering or mode="all" to collect the batch).',
        '4. Read key scratchpad notes via read_scratchpad if needed, then optionally spawn a fact_verifier (or follow-up researcher) to verify claims and fill gaps.',
        '5. Call finish_research with a concise synthesisOutline once you have sufficient verified evidence.',
        '6. When <prior_conversation> is provided, treat this as a continuation of that thread: incorporate the user constraints, prior answers, and any errors/corrections they point out directly into your plan and subagent goals so subagents never forget or repeat earlier findings.',
        profile.effort === 'balanced'
          ? 'Balanced effort: keep it crisp — 1-2 targeted subagents and finish quickly.'
          : profile.effort === 'quality'
            ? 'Quality effort: cover multiple angles (2-4 subagents) and verify key claims.'
            : 'Deep effort: conduct thorough multi-angle investigation, cross-check contradictions with fact_verifier, and synthesize a comprehensive outline.',
      ].join('\n');

      const historyBlock =
        input.chatHistory && input.chatHistory.length > 0
          ? `<prior_conversation>\n${formatChatHistoryAsString(input.chatHistory, {
              maxTurns: 8,
              maxTurnChars: 2000,
              maxTotalChars: 8000,
            })}\n</prior_conversation>\n\n`
          : '';

      const userRequestContent = historyBlock
        ? `${historyBlock}User follow-up:\n${input.query}\n\nSelf-contained research goal:\n${input.standaloneQuery || input.query}`
        : `Research request:\n${input.standaloneQuery || input.query}`;

      const runner = createAgentRunner({
        modelRole: 'deepPlanner',
        resolveModel: () => toChatModel(input.plannerLlm, 'deepPlanner'),
        systemPrompt,
        tools: agentTools,
        maxSteps: profile.maxOrchestratorTurns,
        timeoutMs: 2_147_483_647,
        maxToolResultChars: 24_000,
        temperature: 0.2,
      });

      const drainSteering = (): ChatMessage[] =>
        steeringQueue.splice(0, steeringQueue.length).map((instruction) => ({
          role: 'user',
          content: `[User steering update]:\n${instruction}`,
        }));

      const control: AgentControl = {
        beforeStep: () => {
          if (cancelled) return { stop: true, reason: 'cancelled' };
          if (approvalPending) return { pause: true };
          if (Date.now() - startTime > effectiveTotalDurationMs) {
            return { stop: true, reason: 'timeout' };
          }
          const steering = drainSteering();
          return steering.length > 0 ? { addMessages: steering } : 'continue';
        },
        afterStep: () => (finished ? { stop: true, reason: 'finished' } : 'continue'),
      };

      const result = await runWithCheckpoints(runner, userRequestContent, {
        control,
        onPause: async () => {
          approvalPending = false;
          const approved = await waitForPlanApproval();
          return approved ? drainSteering() : null;
        },
      });

      if (result.finishReason === 'error') {
        throw new Error(result.audit.error || 'Planner agent run failed');
      }
      if (!synthesisOutline && coordinator.getTotalSpawned() > 0 && result.text) {
        synthesisOutline = result.text;
      }

      // Guardrail 1: If planner never spawned a single subagent and wasn't cancelled, run a clean fallback subagent
      if (!cancelled && coordinator.getTotalSpawned() === 0) {
        const hasKbOrMcp =
          input.sources.includes('research_kb') ||
          input.sources.includes('mcp') ||
          nativeMcp.tools.length > 0;
        const fallbackSpecialist: SubagentSpecialist =
          hasKbOrMcp && !input.sources.includes('web')
            ? 'kb_and_mcp'
            : input.sources.includes('academic') && !input.sources.includes('web')
              ? 'academic_analyst'
              : 'web_researcher';

        if (!currentPlan) {
          currentPlan = {
            title: `Research: ${(input.standaloneQuery || input.query).slice(0, 80)}`,
            steps: [
              {
                id: 's1',
                title: 'Gather primary sources and key facts',
                specialist: fallbackSpecialist,
                status: 'running',
              },
            ],
          };
          status = 'running';
          emitOrUpdatePlanBlock(false);
        }

        coordinator.spawn({
          specialist: fallbackSpecialist,
          goal: input.standaloneQuery || input.query,
          planStepId: currentPlan.steps[0]?.id,
        });
      }

      // Guardrail 2: Wait for any still-running subagents before verification/synthesis
      if (!cancelled && coordinator.getActiveCount() > 0) {
        await coordinator.wait({
          mode: 'all',
          timeoutMs: effectiveSubagentTimeoutMs,
        });
      }

      // Guardrail 3: Automatic Fact Verifier pass for Deep mode (mandatory) when not yet run
      const alreadyVerified = coordinator
        .getAllStates()
        .some((s) => s.specialist === 'fact_verifier');
      if (
        !cancelled &&
        profile.effort === 'deep' &&
        profile.runVerifier &&
        !alreadyVerified &&
        sourceRegistry.size() > 0 &&
        coordinator.getRemainingBudget() > 0
      ) {
        status = 'verifying';
        if (currentPlan) {
          currentPlan.steps.push({
            id: 'verify',
            title: 'Cross-check key claims and citations',
            specialist: 'fact_verifier',
            status: 'running',
          });
        }
        emitOrUpdatePlanBlock(false);
        await persistJob({ status: 'verifying' });

        const vRes = coordinator.spawn({
          specialist: 'fact_verifier',
          goal: `Verify the key factual claims and check for contradictions in the scratchpad notes for: ${input.standaloneQuery || input.query}`,
          maxSteps: Math.min(3, profile.maxSubagentSteps),
          planStepId: 'verify',
        });
        if (vRes.subagentId) {
          await coordinator.wait({
            ids: [vRes.subagentId],
            mode: 'all',
            timeoutMs:
              effectiveSubagentTimeoutMs === 0
                ? 0
                : Math.min(180_000, effectiveSubagentTimeoutMs),
          });
        }
      }

      // Mark plan steps accurately before synthesis: running -> completed, unstarted pending -> skipped
      if (!cancelled) {
        status = 'synthesizing';
        if (currentPlan) {
          for (const step of currentPlan.steps) {
            if (step.status === 'running') {
              step.status = 'completed';
            } else if (step.status === 'pending') {
              step.status = 'skipped';
            }
          }
        }
        emitOrUpdatePlanBlock(false);
        await persistJob({
          status: 'synthesizing',
          sourceRegistryJson: sourceRegistry.toJSON(),
        });
      }

      const finalStatus: ResearchJobStatus = cancelled ? 'cancelled' : 'completed';
      if (!cancelled) {
        status = 'completed';
        emitOrUpdatePlanBlock(false);
        await persistJob({
          status: 'completed',
          sourceRegistryJson: sourceRegistry.toJSON(),
          completedAt: new Date().toISOString(),
        });
        publishJobEvent(jobId, 'status', {
          status: 'synthesizing',
          sourceCount: sourceRegistry.size(),
        });
      } else {
        publishJobEvent(jobId, 'cancelled', { status: 'cancelled' });
      }

      return {
        jobId,
        status: finalStatus,
        plan: currentPlan,
        sources: sourceRegistry.toChunks(),
        scratchpadNotes: scratchpad.getAll(),
        synthesisOutline,
        subagents: coordinator.getAllStates(),
        cancelled,
      };
    } catch (err: any) {
      status = 'failed';
      emitOrUpdatePlanBlock(false);
      await persistJob({
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        completedAt: new Date().toISOString(),
      });
      throw err;
    } finally {
      coordinator.cancelAll('Timed out — moved to synthesis');
      unregisterActiveJob(jobId);
    }
  }
}

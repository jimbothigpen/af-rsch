import crypto from 'crypto';
import { errorFields, logger } from '@/lib/logger';
import type SessionManager from '@/lib/session';
import type {
  ResearchPlanBlockData,
  UIBlock,
} from '@/lib/types';
import dbRepo from '@/lib/db/repository';
import formatChatHistoryAsString, { stripThinkingBlocks } from '@/lib/utils/formatHistory';
import { buildNativeMcpTools } from '@/lib/mcp/client';
import { getActorOwnerSubject, SYSTEM_ADMIN_ACTOR } from '@/lib/rag/service';
import { SourceRegistry } from './sourceRegistry';
import { JobScratchpad } from './scratchpad';
import { SubagentCoordinator } from './subagentCoordinator';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { createAgentRunner } from '@agent-fabric/core/agent';
import { toCoreChatModel } from '@/lib/models/coreChatModel';
import { registerActiveJob, unregisterActiveJob } from './jobControl';
import { publishJobEvent } from './jobEvents';
import {
  buildOrchestratorTools,
  type OrchestratorToolContext,
} from './orchestratorTools';
import {
  getEffortProfile,
  type DeepResearchOrchestratorInput,
  type DeepResearchResult,
  type ResearchJobStatus,
  type ResearchPlan,
  type SubagentSpecialist,
} from './types';

const MAX_TIMER_MS = 2_147_483_647;

/** Calls `onExpire` once `limitMs` of unpaused time has passed. Starts paused. */
function createPausableTimeLimit(limitMs: number, onExpire: () => void) {
  let leftMs = Math.min(limitMs, MAX_TIMER_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let startedAt = 0;
  let isExpired = false;
  return {
    resume() {
      if (timer || isExpired || !Number.isFinite(limitMs)) return;
      startedAt = Date.now();
      timer = setTimeout(() => {
        isExpired = true;
        onExpire();
      }, leftMs);
    },
    pause() {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
      leftMs = Math.max(0, leftMs - (Date.now() - startedAt));
    },
    expired: () => isExpired,
  };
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
    // Aborts the planner run on cancel or when the time limit is reached.
    const runAbort = new AbortController();
    const timeLimit = createPausableTimeLimit(effectiveTotalDurationMs, () =>
      runAbort.abort(new Error('timeout')),
    );
    const steeringQueue: string[] = [];

    let approvalResolver:
      | ((decision: { approved: boolean; editedPlan?: ResearchPlan }) => void)
      | null = null;

    const persistJob = async (
      patch?: Partial<{
        status: ResearchJobStatus;
        planJson: ResearchPlan | Record<string, unknown> | null;
        sourceRegistryJson: Record<string, unknown>[];
        error: string | null;
        completedAt: string | null;
      }>,
    ) => {
      if (!persistToDb) return;
      await dbRepo
        .updateResearchJob(jobId, {
          status: patch?.status ?? status,
          planJson: (patch?.planJson !== undefined
            ? patch.planJson
            : currentPlan ?? null) as Record<string, unknown> | null,
          sourceRegistryJson:
            patch?.sourceRegistryJson ?? sourceRegistry.toJSON(),
          error: patch?.error,
          completedAt: patch?.completedAt,
        })
        .catch((err) => {
          logger.warn('failed to update research job', {
            jobId,
            ...errorFields(err),
          });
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
          instructions: input.systemInstructions,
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
          logger.warn('failed to create research job', {
            jobId,
            ...errorFields(err),
          });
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
        runAbort.abort(new Error('cancelled'));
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
      if (cancelled) return false;
      // A person's decision time does not count for the research time limit.
      timeLimit.pause();
      status = 'awaiting_approval';
      emitOrUpdatePlanBlock(true);
      await persistJob({ status: 'awaiting_approval' });
      // Cancelled while saving: nothing is left to resolve the decision.
      if (cancelled) return false;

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
      timeLimit.resume();
      status = 'running';
      emitOrUpdatePlanBlock(false);
      await persistJob({ status: 'running' });
      return true;
    };

    try {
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

      let finished = false;

      const toolContext: OrchestratorToolContext = {
        jobId,
        session,
        coordinator,
        sourceRegistry,
        scratchpad,
        getStatus: () => status,
        setStatus: (next) => {
          status = next;
        },
        getPlan: () => currentPlan,
        setPlan: (next) => {
          currentPlan = next;
        },
        emitOrUpdatePlanBlock,
        persistJob,
        waitForPlanApproval,
        setSynthesisOutline: (outline) => {
          synthesisOutline = outline;
        },
        setFinished: (next) => {
          finished = next;
        },
      };

      const tools = buildOrchestratorTools(profile, toolContext);
      const coreModel = toCoreChatModel(input.plannerLlm);

      const runner = createAgentRunner({
        modelRole: 'planner',
        tenantId,
        resolveModel: () => coreModel,
        systemPrompt,
        tools,
        maxSteps: profile.maxOrchestratorTurns,
        // The time limit is kept by `timeLimit`, which can pause; core's cannot.
        timeoutMs: MAX_TIMER_MS,
        temperature: 0.2,
      });

      timeLimit.resume();
      const runResult = await runner.run(userRequestContent, {
        signal: runAbort.signal,
        control: {
          beforeStep: () => {
            if (cancelled) {
              return { stop: true, reason: 'cancelled' };
            }
            if (finished) {
              return { stop: true, reason: 'finished' };
            }
            if (steeringQueue.length > 0) {
              const notes = steeringQueue.splice(0, steeringQueue.length);
              return {
                addMessages: [
                  {
                    role: 'user',
                    content: `[User steering update]:\n${notes.join('\n')}`,
                  },
                ],
              };
            }
            return 'continue';
          },
        },
      });

      timeLimit.pause();
      const timedOut = timeLimit.expired();
      if (runResult.finishReason === 'error') {
        throw new Error(runResult.audit.error || 'Orchestrator agent failed');
      }

      const lastAssistantText = stripThinkingBlocks(runResult.text || '').trim();
      if (
        !cancelled &&
        !finished &&
        coordinator.getTotalSpawned() > 0 &&
        !synthesisOutline &&
        lastAssistantText
      ) {
        synthesisOutline = lastAssistantText;
      }

      // Guardrail 1: If planner never spawned a single subagent and wasn't cancelled, run a clean fallback subagent
      if (!cancelled && !timedOut && coordinator.getTotalSpawned() === 0) {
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
      if (!cancelled && !timedOut && coordinator.getActiveCount() > 0) {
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
        !timedOut &&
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
    } catch (err) {
      logger.error('research orchestrator failed', { jobId, ...errorFields(err) });
      status = 'failed';
      emitOrUpdatePlanBlock(false);
      await persistJob({
        status: 'failed',
        error: 'Research job failed',
        completedAt: new Date().toISOString(),
      });
      throw err;
    } finally {
      timeLimit.pause();
      coordinator.cancelAll('Timed out — moved to synthesis');
      unregisterActiveJob(jobId);
    }
  }
}

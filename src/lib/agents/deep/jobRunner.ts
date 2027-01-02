import crypto from 'crypto';
import SessionManager from '@/lib/session';
import dbRepo from '@/lib/db/repository';
import { errorFields, logger } from '@/lib/logger';
import { getBlobStorage } from '@/lib/storage';
import { classify } from '@/lib/agents/search/classifier';
import Researcher from '@/lib/agents/search/researcher';
import { triggerAgenticDigestAsync } from '@/lib/agents/search/digest';
import { getWriterPrompt } from '@/lib/prompts/search/writer';
import {
  getWriterRoleForMode,
  resolveRoleLLM,
  resolveRoleLLMChain,
} from '@/lib/models/roles';
import {
  PipelineTraceCollector,
  runWithPipelineTrace,
} from '@/lib/telemetry/traceCollector';
import { stripThinkingBlocks } from '@/lib/utils/formatHistory';
import { resolveDefaultModels } from '@/lib/search/executeSearch';
import { getActorOwnerSubject, ingestReport } from '@/lib/rag/service';
import { hasScopes } from '@/lib/auth/apiKeys';
import type { RagActor } from '@/lib/rag/types';
import type { SearchSources } from '@/lib/agents/search/types';
import type { ChatTurnMessage, Chunk, RichUIBlockData } from '@/lib/types';
import { DeepResearchOrchestrator } from './orchestrator';
import { publishJobEvent, subscribeJobEvents } from './jobEvents';
import { extractRichUIBlocksFromMarkdown } from './uiSchemas';
import {
  normalizeEffortMode,
  type EffortMode,
  type InputOptimizationMode,
} from './types';

export interface StartAsyncResearchJobInput {
  /** Server-generated job id; A2A streaming needs it before the job starts. */
  jobId?: string;
  query: string;
  mode?: InputOptimizationMode | string;
  sources?: SearchSources[];
  history?: ChatTurnMessage[];
  systemInstructions?: string;
  userId?: string | null;
  ragActor?: RagActor;
  ragCollection?: string;
  saveToCollection?: string;
  reviewPlanFirst?: boolean;
  disableTimeouts?: boolean;
  maxDurationSeconds?: number;
  maxConcurrency?: number;
  /**
   * Domain allowlist/denylist applied to every SearXNG web search. Entries
   * prefixed with "-" are excluded (e.g. ["github.com", "-reddit.com"]).
   */
  domains?: string[];
}

export interface AsyncJobSnapshot {
  jobId: string;
  userId?: string | null;
  createdBy?: string | null;
  tenantId: string;
  status: string;
  effort: string;
  query: string;
  plan?: Record<string, unknown> | null;
  subagents: {
    id: string;
    specialist: string;
    goal: string;
    status: string;
    stepsUsed: number;
    maxSteps: number;
    summary?: string | null;
    error?: string | null;
    startedAt?: string | null;
    finishedAt?: string | null;
  }[];
  sources: { citationId?: number; title?: string; url?: string }[];
  report?: string | null;
  uiBlocks: RichUIBlockData[];
  savedDocumentId?: string | null;
  error?: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

/**
 * Starts a durable, non-blocking research & synthesis job (used by A2A and async MCP tools).
 * Persists immediately to `research_jobs` and returns `{ jobId, status: 'queued', effort }`
 * before any LLM or network call runs.
 */
export async function startAsyncResearchJob(
  input: StartAsyncResearchJobInput,
): Promise<{ jobId: string; status: 'queued'; effort: EffortMode }> {
  if (
    input.saveToCollection &&
    input.ragActor?.scopes &&
    !hasScopes(input.ragActor.scopes, ['rsch:rag:write']).ok
  ) {
    throw new Error('Forbidden: requires "rsch:rag:write" scope for saveToCollection');
  }

  const effort = normalizeEffortMode(input.mode || 'deep');
  const sources: SearchSources[] =
    Array.isArray(input.sources) && input.sources.length > 0
      ? input.sources
      : effort === 'deep'
        ? ['web', 'academic']
        : ['web'];
  const jobId = input.jobId ?? `job_${crypto.randomBytes(6).toString('hex')}`;
  const chatId: string | null = null;
  const messageId: string | null = null;
  const ownerSubject = input.userId ?? getActorOwnerSubject(input.ragActor);
  const now = new Date().toISOString();

  await dbRepo.createResearchJob({
    id: jobId,
    chatId,
    messageId,
    userId: ownerSubject,
    createdBy: ownerSubject ?? '',
    tenantId: input.ragActor?.tenantId ?? 'default',
    status: 'queued',
    effort,
    query: input.query,
    instructions: input.systemInstructions,
    configJson: {
      sources,
      reviewPlanFirst: Boolean(input.reviewPlanFirst),
      disableTimeouts: Boolean(input.disableTimeouts),
      maxDurationSeconds: input.maxDurationSeconds ?? null,
      saveToCollection: input.saveToCollection ?? null,
      domains: input.domains ?? null,
    },
    planJson: null,
    sourceRegistryJson: [],
    createdAt: now,
    updatedAt: now,
  });

  publishJobEvent(jobId, 'status', {
    status: 'queued',
    effort,
    query: input.query,
  });

  // Launch background execution without awaiting
  void runAsyncJobInBackground(jobId, chatId, messageId, effort, sources, input);

  return { jobId, status: 'queued', effort };
}

async function runAsyncJobInBackground(
  jobId: string,
  chatId: string | null,
  messageId: string | null,
  effort: EffortMode,
  sources: SearchSources[],
  input: StartAsyncResearchJobInput,
): Promise<void> {
  const session = SessionManager.createSession({
    userId: input.userId ?? getActorOwnerSubject(input.ragActor),
    tenantId: input.ragActor?.tenantId ?? 'default',
  });
  const trace = new PipelineTraceCollector({
    mode: effort,
    sources,
    piiScrub: false,
    thinkingLevel: 'auto',
  });

  await runWithPipelineTrace(trace, async () => {
    try {
      await dbRepo.updateResearchJob(jobId, { status: 'planning' });
      publishJobEvent(jobId, 'status', { status: 'planning', effort });

      const timeoutsDisabled =
        Boolean(input.disableTimeouts) || input.maxDurationSeconds === 0;
      const roleTimeoutOpts = timeoutsDisabled
        ? { disableTimeouts: true }
        : undefined;

      const { llm, embedding } = await resolveDefaultModels();
      const classifierLlm = resolveRoleLLM('decision', llm);
      const utilityLlm = resolveRoleLLM('utility', llm);
      const researcherLlm = resolveRoleLLM(
        'researcher',
        llm,
        undefined,
        roleTimeoutOpts,
      );
      const writerRole = getWriterRoleForMode(effort);
      const writerLlm = resolveRoleLLM(
        writerRole,
        llm,
        undefined,
        roleTimeoutOpts,
      );
      const cleanHistory = input.history || [];

      const classification = await classify({
        chatHistory: cleanHistory,
        enabledSources: sources,
        query: input.query,
        llm: classifierLlm,
        rewriteLlm: utilityLlm,
      });

      if (effort === 'deep') {
        classification.classification.skipSearch = false;
      }

      const autoLevel =
        effort === 'deep'
          ? classification.recommendedThinkingLevel === 'high'
            ? 'high'
            : 'medium'
          : classification.recommendedThinkingLevel ??
            (classification.classification.skipSearch ? 'off' : 'low');
      trace.setResolvedThinkingLevel(autoLevel);

      let findings: Chunk[] = [];
      let scratchpadNotes: { key: string; createdBy: string; content: string }[] =
        [];
      let synthesisOutline: string | undefined;
      let cancelled = false;
      const emittedUiBlocks: RichUIBlockData[] = [];

      if (!classification.classification.skipSearch) {
        if (effort === 'fast') {
          await dbRepo.updateResearchJob(jobId, { status: 'running' });
          publishJobEvent(jobId, 'status', { status: 'running', effort });
          const researcher = new Researcher();
          const res = await researcher.research(session, {
            chatHistory: cleanHistory,
            followUp: input.query,
            classification,
            config: {
              sources,
              fileIds: [],
              llm: researcherLlm,
              embedding,
              mode: 'fast',
              domains: input.domains,
              systemInstructions: input.systemInstructions || 'None',
              ragActor: input.ragActor,
              ragCollection: input.ragCollection,
            },
          });
          findings = res.searchFindings || [];
        } else {
          const plannerResolved = resolveRoleLLMChain(
            ['deepPlanner', 'writerBalanced', 'researcher'],
            llm,
            undefined,
            roleTimeoutOpts,
          );
          const subagentResolved = resolveRoleLLMChain(
            ['deepSubagent', 'researcher', 'extractor'],
            llm,
            undefined,
            roleTimeoutOpts,
          );
          const verifierResolved = resolveRoleLLMChain(
            ['deepVerifier', 'writerBalanced', 'researcher'],
            llm,
            undefined,
            roleTimeoutOpts,
          );

          const orchestrator = new DeepResearchOrchestrator();
          const deepRes = await orchestrator.run(session, {
            jobId,
            chatId,
            messageId,
            userId: input.userId ?? getActorOwnerSubject(input.ragActor),
            query: input.query,
            standaloneQuery: classification.standaloneFollowUp || input.query,
            systemInstructions: input.systemInstructions,
            chatHistory: cleanHistory,
            effort,
            sources,
            fileIds: [],
            classification,
            plannerLlm: plannerResolved.llm,
            subagentLlm: subagentResolved.llm,
            verifierLlm: verifierResolved.llm,
            embedding,
            ragActor: input.ragActor,
            ragCollection: input.ragCollection,
            reviewPlanFirst: Boolean(input.reviewPlanFirst),
            disableTimeouts: Boolean(input.disableTimeouts),
            maxDurationSeconds: input.maxDurationSeconds,
            maxConcurrency: input.maxConcurrency,
            domains: input.domains,
          });
          findings = deepRes.sources;
          scratchpadNotes = deepRes.scratchpadNotes;
          synthesisOutline = deepRes.synthesisOutline;
          cancelled = Boolean(deepRes.cancelled);

          // Collect any rich UI blocks emitted by orchestrator's render_ui_block tool
          for (const b of session.getAllBlocks()) {
            if (
              b.type === 'ui' &&
              b.data.kind !== 'plan' &&
              b.data.kind !== 'subagent_board'
            ) {
              emittedUiBlocks.push(b.data);
            }
          }
        }
      }

      if (cancelled) {
        await dbRepo.updateResearchJob(jobId, {
          status: 'cancelled',
          completedAt: new Date().toISOString(),
        });
        publishJobEvent(jobId, 'cancelled', { status: 'cancelled' });
        return;
      }

      await dbRepo.updateResearchJob(jobId, {
        status: 'synthesizing',
        sourceRegistryJson: findings.map((f, idx) => ({
          citationId: idx + 1,
          title: f.metadata?.title || f.metadata?.url || `Source ${idx + 1}`,
          url: f.metadata?.url || '',
        })),
      });
      publishJobEvent(jobId, 'status', {
        status: 'synthesizing',
        sourceCount: findings.length,
      });

      const finalContext = findings
        .map((f, index) => {
          const title = (f.metadata?.title || '').replace(/"/g, '&quot;');
          const url = (f.metadata?.url || '').replace(/"/g, '&quot;');
          return `<result index=${index + 1} title="${title}" url="${url}">${f.content}</result>`;
        })
        .join('\n');

      const notesCtx =
        scratchpadNotes.length > 0
          ? `\n<research_notes>\n${scratchpadNotes
              .map(
                (n) =>
                  `<note key="${n.key}" by="${n.createdBy}">\n${n.content.slice(0, 6000)}\n</note>`,
              )
              .join('\n')}\n</research_notes>`
          : '';

      const outlineCtx = synthesisOutline
        ? `\n<synthesis_outline>\n${synthesisOutline}\n</synthesis_outline>`
        : '';

      const fullContext = `<search_results>\n${finalContext}\n</search_results>${notesCtx}${outlineCtx}`;

      const writerPrompt = getWriterPrompt(
        fullContext,
        input.systemInstructions || 'None',
        effort,
        classification.classification.skipSearch,
      );

      let rawAnswer = '';
      const stream = writerLlm.streamText({
        messages: [
          { role: 'system', content: writerPrompt },
          ...cleanHistory,
          { role: 'user', content: input.query },
        ],
      });

      for await (const chunk of stream) {
        if (chunk.contentChunk) {
          rawAnswer += chunk.contentChunk;
          publishJobEvent(jobId, 'text_delta', { delta: chunk.contentChunk });
        }
      }

      const strippedThinking = stripThinkingBlocks(rawAnswer).trim();
      const { cleanedText, uiBlocks: parsedUiBlocks } =
        extractRichUIBlocksFromMarkdown(strippedThinking);
      const allUiBlocks = [...emittedUiBlocks, ...parsedUiBlocks];

      // Persist final report + UI blocks into research_job_artifacts
      const completedAt = new Date().toISOString();
      await dbRepo.putResearchJobArtifact({
        id: crypto
          .createHash('sha1')
          .update(`${jobId}:final_report`)
          .digest('hex')
          .slice(0, 24),
        jobId,
        key: 'final_report',
        kind: 'draft',
        contentText: cleanedText,
        s3Key: null,
        createdBy: 'writer',
        createdAt: completedAt,
      });

      if (allUiBlocks.length > 0) {
        await dbRepo.putResearchJobArtifact({
          id: crypto
            .createHash('sha1')
            .update(`${jobId}:ui_blocks`)
            .digest('hex')
            .slice(0, 24),
          jobId,
          key: 'ui_blocks',
          kind: 'table',
          contentText: JSON.stringify(allUiBlocks),
          s3Key: null,
          createdBy: 'writer',
          createdAt: completedAt,
        });
      }

      let savedDocumentId: string | null = null;
      const canWriteRag =
        !input.ragActor?.scopes ||
        hasScopes(input.ragActor.scopes, ['rsch:rag:write']).ok;
      if (input.saveToCollection && input.ragActor && cleanedText && canWriteRag) {
        try {
          const saved = await ingestReport(
            {
              collectionId: input.saveToCollection,
              title: input.query.slice(0, 140),
              query: input.query,
              markdown: cleanedText,
              citations: findings.map((f) => ({
                title: String(f.metadata?.title || ''),
                url: String(f.metadata?.url || ''),
              })),
            },
            input.ragActor,
          );
          savedDocumentId = saved.document.id;
        } catch (err) {
          logger.warn('failed to save research report to collection', {
            jobId,
            collectionId: input.saveToCollection,
            ...errorFields(err),
          });
        }
      }

      await dbRepo.updateResearchJob(jobId, {
        status: 'completed',
        completedAt,
      });

      publishJobEvent(jobId, 'completed', {
        status: 'completed',
        report: cleanedText,
        sources: findings.map((f, idx) => ({
          citationId: idx + 1,
          title: f.metadata?.title || '',
          url: f.metadata?.url || '',
        })),
        uiBlocks: allUiBlocks,
        savedDocumentId,
      });

      triggerAgenticDigestAsync({
        query: input.query,
        humanAnswer: cleanedText,
        sources: findings,
        llm,
        jobId,
      });
    } catch (err) {
      const errMsg = 'Research job failed';
      logger.error('research job failed', { jobId, ...errorFields(err) });
      await dbRepo
        .updateResearchJob(jobId, {
          status: 'failed',
          error: errMsg,
          completedAt: new Date().toISOString(),
        })
        .catch(() => undefined);
      publishJobEvent(jobId, 'failed', {
        status: 'failed',
        error: errMsg,
      });
    }
  });
}

export async function getResearchJobSnapshot(
  jobId: string,
): Promise<AsyncJobSnapshot | null> {
  const job = await dbRepo.getResearchJob(jobId);
  if (!job) return null;

  const [subagents, artifacts] = await Promise.all([
    dbRepo.listResearchJobSubagents(jobId),
    dbRepo.listResearchJobArtifacts(jobId),
  ]);

  let report: string | null = null;
  const reportArt = artifacts.find((a) => a.key === 'final_report');
  if (reportArt) {
    if (reportArt.s3Key) {
      const buf = await getBlobStorage().getObject(reportArt.s3Key).catch(() => null);
      report = buf ? buf.toString('utf8') : reportArt.contentText ?? null;
    } else {
      report = reportArt.contentText ?? null;
    }
  }

  let uiBlocks: RichUIBlockData[] = [];
  const uiArt = artifacts.find((a) => a.key === 'ui_blocks');
  if (uiArt?.contentText) {
    try {
      const parsed = JSON.parse(uiArt.contentText);
      if (Array.isArray(parsed)) uiBlocks = parsed;
    } catch {}
  }

  return {
    jobId: job.id,
    userId: job.userId ?? null,
    createdBy: job.createdBy ?? '',
    tenantId: job.tenantId ?? 'default',
    status: job.status,
    effort: job.effort,
    query: job.query,
    plan: job.planJson ?? null,
    subagents: subagents.map((s) => ({
      id: s.id,
      specialist: s.specialist,
      goal: s.goal,
      status: s.status,
      stepsUsed: s.stepsUsed,
      maxSteps: s.maxSteps,
      summary: s.summary,
      error: s.error ? 'Subagent failed' : s.error,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
    })),
    sources: (
      (job.sourceRegistryJson || []) as Array<{
        citationId: number;
        title: string;
        url: string;
      }>
    ).map((s) => ({
      citationId: s.citationId,
      title: s.title,
      url: s.url,
    })),
    report,
    uiBlocks,
    error: job.error ? 'Research job failed' : null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt ?? null,
  };
}

export async function waitForResearchJobTerminal(
  jobId: string,
  maxWaitMs = 300_000,
): Promise<AsyncJobSnapshot | null> {
  const initial = await getResearchJobSnapshot(jobId);
  if (
    !initial ||
    initial.status === 'completed' ||
    initial.status === 'failed' ||
    initial.status === 'cancelled' ||
    initial.status === 'awaiting_approval'
  ) {
    return initial;
  }

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      unsub();
      resolve();
    };
    const unsub = subscribeJobEvents(jobId, (env) => {
      if (
        env.type === 'completed' ||
        env.type === 'failed' ||
        env.type === 'cancelled' ||
        (env.type === 'plan' && env.data?.awaitingApproval)
      ) {
        finish();
      }
    });
    const timer = maxWaitMs > 0 ? setTimeout(finish, maxWaitMs) : null;
  });

  return getResearchJobSnapshot(jobId);
}

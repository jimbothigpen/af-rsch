import { ResearcherOutput, SearchAgentInput } from './types';
import { errorFields, logger } from '@/lib/logger';
import SessionManager from '@/lib/session';
import { classify } from './classifier';
import Researcher from './researcher';
import { getWriterPrompt } from '@/lib/prompts/search/writer';
import { WidgetExecutor } from './widgets';
import { dbRepo } from '@/lib/db';
import { SourceBlock, TextBlock, TraceBlock, UIBlock } from '@/lib/types';
import { getTokenCount } from '@agent-fabric/core/ai';
import {
  getWriterRoleForMode,
  resolveRoleLLM,
  resolveRoleLLMChain,
} from '@/lib/models/roles';
import FallbackLLM from '@/lib/models/fallbackLLM';
import { triggerAgenticDigestAsync } from './digest';

function describeUsedLlm(role: string, llm: unknown): string {
  if (llm instanceof FallbackLLM) {
    const used = llm.getLastUsedLabel();
    if (used) return `${role} (${used})`;
  }
  return role;
}
import { sanitizeChatHistory } from '@/lib/utils/formatHistory';
import {
  PipelineTraceCollector,
  runWithPipelineTrace,
} from '@/lib/telemetry/traceCollector';
import {
  DeepResearchOrchestrator,
  extractRichUIBlocksWithPlaceholders,
  normalizeEffortMode,
  type DeepResearchResult,
} from '@/lib/agents/deep';

class SearchAgent {
  async searchAsync(session: SessionManager, input: SearchAgentInput) {
    const requestedAuto = input.config.mode === 'auto';
    let effort = requestedAuto ? 'balanced' : normalizeEffortMode(input.config.mode);
    const trace = new PipelineTraceCollector({
      mode: requestedAuto ? 'auto' : effort,
      sources: input.config.sources,
      piiScrub: Boolean(input.config.piiScrub),
      thinkingLevel: input.config.thinkingLevel,
    });

    await runWithPipelineTrace(trace, async () => {
    try {
      await dbRepo.upsertMessageAnswering({
        chatId: input.chatId,
        messageId: input.messageId,
        backendId: session.id,
        query: input.followUp,
      });

      const timeoutsDisabled =
        Boolean(input.config.disableTimeouts) ||
        input.config.maxDurationSeconds === 0;
      const roleTimeoutOpts = timeoutsDisabled
        ? { disableTimeouts: true }
        : undefined;

      const classifierLlm = resolveRoleLLM('decision', input.config.llm);
      const utilityLlm = resolveRoleLLM('utility', input.config.llm);
      const researcherLlm = resolveRoleLLM(
        'researcher',
        input.config.llm,
        undefined,
        roleTimeoutOpts,
      );
      const cleanHistory = sanitizeChatHistory(input.chatHistory);

      const classification = await trace.runStage(
        'classify',
        {
          model: 'decision',
          resolveModel: () => describeUsedLlm('decision', classifierLlm),
        },
        () =>
          classify({
            chatHistory: cleanHistory,
            enabledSources: input.config.sources,
            query: input.followUp,
            llm: classifierLlm,
            rewriteLlm: utilityLlm,
          }),
      );

      if (requestedAuto) {
        effort =
          classification.recommendedEffortMode ??
          (classification.classification.skipSearch ? 'fast' : 'balanced');
        trace.setResolvedMode(effort);
      }

      const writerRole = getWriterRoleForMode(effort);
      const writerLlm = resolveRoleLLM(
        writerRole,
        input.config.llm,
        undefined,
        roleTimeoutOpts,
      );

      // Deep mode always runs research when the user explicitly selected Deep effort
      if (!requestedAuto && effort === 'deep') {
        classification.classification.skipSearch = false;
      }

      let effectiveThinkingLevel: string = input.config.thinkingLevel || 'auto';
      if (
        !input.config.thinkingLevel ||
        input.config.thinkingLevel === 'auto'
      ) {
        const autoLevel =
          effort === 'deep'
            ? classification.recommendedThinkingLevel === 'high'
              ? 'high'
              : 'medium'
            : classification.recommendedThinkingLevel ??
              (classification.classification.skipSearch ? 'off' : 'low');
        effectiveThinkingLevel = autoLevel;
        trace.setResolvedThinkingLevel(autoLevel);
      }

      const widgetPromise = trace
        .runStage(
          'widgets',
          {
            model: 'utility',
            resolveModel: () => describeUsedLlm('utility', utilityLlm),
          },
          () =>
          WidgetExecutor.executeAll({
            classification,
            chatHistory: cleanHistory,
            followUp: input.followUp,
            llm: utilityLlm,
          }),
        )
        .then((widgetOutputs) => {
          widgetOutputs.forEach((o) => {
            session.emitBlock({
              id: crypto.randomUUID(),
              type: 'widget',
              data: {
                widgetType: o.type,
                params: o.data,
              },
            });
          });
          return widgetOutputs;
        })
        .catch((err) => {
          logger.warn('widget execution failed (fail-open)', errorFields(err));
          return [];
        });

      let searchPromise: Promise<ResearcherOutput> | null = null;
      let deepPromise: Promise<DeepResearchResult> | null = null;

      if (!classification.classification.skipSearch) {
        if (effort === 'fast') {
          const researcher = new Researcher();
          searchPromise = trace.runStage(
            'research',
            {
              model: 'researcher',
              resolveModel: () => describeUsedLlm('researcher', researcherLlm),
            },
            () =>
              researcher.research(session, {
                chatHistory: cleanHistory,
                followUp: input.followUp,
                classification: classification,
                config: {
                  ...input.config,
                  mode: 'fast',
                  llm: researcherLlm,
                },
              }),
          );
        } else {
          const plannerResolved = resolveRoleLLMChain(
            ['deepPlanner', 'writerBalanced', 'researcher'],
            input.config.llm,
            undefined,
            roleTimeoutOpts,
          );
          const subagentResolved = resolveRoleLLMChain(
            ['deepSubagent', 'researcher', 'extractor'],
            input.config.llm,
            undefined,
            roleTimeoutOpts,
          );
          const verifierResolved = resolveRoleLLMChain(
            ['deepVerifier', 'writerBalanced', 'researcher'],
            input.config.llm,
            undefined,
            roleTimeoutOpts,
          );

          const orchestrator = new DeepResearchOrchestrator();
          deepPromise = trace.runStage(
            'deep_research',
            {
              model: `${plannerResolved.role}/${subagentResolved.role}`,
              resolveModel: () => {
                const p = describeUsedLlm(plannerResolved.role, plannerResolved.llm);
                const s = describeUsedLlm(subagentResolved.role, subagentResolved.llm);
                const v =
                  verifierResolved.llm instanceof FallbackLLM &&
                  verifierResolved.llm.getLastUsedLabel()
                    ? ` · ${describeUsedLlm(verifierResolved.role, verifierResolved.llm)}`
                    : '';
                return `${p} · ${s}${v}`;
              },
            },
            () =>
              orchestrator.run(session, {
                chatId: input.chatId,
                messageId: input.messageId,
                userId: input.config.userId ?? null,
                query: input.followUp,
                standaloneQuery: classification.standaloneFollowUp || input.followUp,
                systemInstructions: input.config.systemInstructions,
                chatHistory: cleanHistory,
                effort,
                sources: input.config.sources,
                mcpServerIds: input.config.mcpServerIds,
                fileIds: input.config.fileIds,
                classification,
                plannerLlm: plannerResolved.llm,
                subagentLlm: subagentResolved.llm,
                verifierLlm: verifierResolved.llm,
                embedding: input.config.embedding,
                ragActor: input.config.ragActor,
                ragCollection: input.config.ragCollection,
                reviewPlanFirst: Boolean(input.config.reviewPlanFirst),
                disableTimeouts: Boolean(input.config.disableTimeouts),
                maxDurationSeconds: input.config.maxDurationSeconds,
              }),
          );
        }
      }

    const [widgetOutputs, searchResults, deepResults] = await Promise.all([
      widgetPromise,
      searchPromise,
      deepPromise,
    ]);

    if (deepResults && deepResults.sources.length > 0) {
      const sourceBlock: SourceBlock = {
        id: crypto.randomUUID(),
        type: 'source',
        data: deepResults.sources,
      };
      session.emitBlock(sourceBlock);
    }

    session.emit('data', {
      type: 'researchComplete',
    });

    if (deepResults?.cancelled) {
      const cancelBlock: TextBlock = {
        id: crypto.randomUUID(),
        type: 'text',
        data: 'Research job was cancelled before synthesis.',
      };
      session.emitBlock(cancelBlock);
      session.emit('end', {});
      await dbRepo.updateMessageResult({
        chatId: input.chatId,
        messageId: input.messageId,
        status: 'completed',
        responseBlocks: session.getAllBlocks(),
      });
      return;
    }

    const resolvedFindings =
      deepResults?.sources ?? searchResults?.searchFindings ?? [];

    let finalContext =
      '<Query to be answered without searching; Search not made>';

    if (deepResults || searchResults) {
      finalContext = resolvedFindings
        .map((f, index) => {
          const title = (f.metadata.title || '').replace(/"/g, '&quot;');
          const url = (f.metadata.url || '').replace(/"/g, '&quot;');
          return `<result index=${index + 1} title="${title}" url="${url}">${f.content}</result>`;
        })
        .join('\n');
    }

    const researchNotesContext =
      deepResults && deepResults.scratchpadNotes.length > 0
        ? `\n<research_notes note="Distilled findings from parallel research subagents; citations [N] match <search_results> index N">\n${deepResults.scratchpadNotes
            .map((n) => `<note key="${n.key}" by="${n.createdBy}">\n${n.content.slice(0, 6000)}\n</note>`)
            .join('\n')}\n</research_notes>`
        : '';

    const outlineContext = deepResults?.synthesisOutline
      ? `\n<synthesis_outline>\n${deepResults.synthesisOutline}\n</synthesis_outline>`
      : '';

    const widgetContext = widgetOutputs
      .map((o) => {
        return `<result>${o.llmContext}</result>`;
      })
      .join('\n-------------\n');

    const finalContextWithWidgets = `<search_results note="These are the search results and assistant can cite these">\n${finalContext}\n</search_results>${researchNotesContext}${outlineContext}\n<widgets_result noteForAssistant="Its output is already showed to the user, assistant can use this information to answer the query but do not CITE this as a souce">\n${widgetContext}\n</widgets_result>`;

    const writerPrompt = getWriterPrompt(
      finalContextWithWidgets,
      input.config.systemInstructions,
      effort,
      classification.classification.skipSearch,
    );

    const answerStream = writerLlm.streamText({
      messages: [
        {
          role: 'system',
          content: writerPrompt,
        },
        ...cleanHistory,
        {
          role: 'user',
          content: input.followUp,
        },
      ],
    });

    let responseBlockId = '';
    let totalOutputText = '';
    let rawOutputText = '';

    const normalizeStreamText = (raw: string): string => {
      if (/<\/think>/i.test(raw) && !/<think>/i.test(raw)) {
        return effectiveThinkingLevel === 'off'
          ? raw.replace(/^[\s\S]*?<\/think>\s*/i, '')
          : `<think>\n${raw}`;
      }
      return raw;
    };

    await trace.runStage(
      'writer',
      {
        model: writerRole,
        resolveModel: () => describeUsedLlm(writerRole, writerLlm),
      },
      async () => {
      for await (const chunk of answerStream) {
        rawOutputText += chunk.contentChunk;
        const normalized = normalizeStreamText(rawOutputText);
        totalOutputText = normalized;
        if (!responseBlockId) {
          const block: TextBlock = {
            id: crypto.randomUUID(),
            type: 'text',
            data: normalized,
          };

          session.emitBlock(block);

          responseBlockId = block.id;
        } else {
          const block = session.getBlock(responseBlockId) as TextBlock | null;

          if (!block) {
            continue;
          }

          block.data = normalized;

          session.updateBlock(block.id, [
            {
              op: 'replace',
              path: '/data',
              value: block.data,
            },
          ]);
        }
      }
    });

    // Extract any validated ```af-ui ... ``` Generative UI blocks emitted by the Writer (all modes)
    if (responseBlockId) {
      const textBlock = session.getBlock(responseBlockId) as TextBlock | null;
      if (textBlock && textBlock.data.includes('```af-ui')) {
        const { cleanedText, blocks: extractedBlocks } =
          extractRichUIBlocksWithPlaceholders(textBlock.data, () =>
            crypto.randomUUID(),
          );
        if (extractedBlocks.length > 0) {
          // Emit UI blocks first so inline <uiblock id="..."> resolves immediately on update
          for (const item of extractedBlocks) {
            const uiBlock: UIBlock = {
              id: item.id,
              type: 'ui',
              data: item.data,
            };
            session.emitBlock(uiBlock);
          }
          textBlock.data = cleanedText;
          session.updateBlock(textBlock.id, [
            {
              op: 'replace',
              path: '/data',
              value: textBlock.data,
            },
          ]);
        }
      }
    }

    const traceData = trace.finish({
      sourceCount: resolvedFindings.length,
      outputTokensApprox: getTokenCount(totalOutputText),
    });
    const traceBlock: TraceBlock = {
      id: crypto.randomUUID(),
      type: 'trace',
      data: traceData,
    };
    session.emitBlock(traceBlock);

    session.emit('end', {});

      const responseBlocks = session.getAllBlocks();
      await dbRepo.updateMessageResult({
        chatId: input.chatId,
        messageId: input.messageId,
        status: 'completed',
        responseBlocks,
      });
      triggerAgenticDigestAsync({
        query: input.followUp,
        humanAnswer: responseBlocks.filter((b) => b.type === 'text').map((b) => b.data).join(''),
        sources: resolvedFindings,
        llm: input.config.llm,
        chatId: input.chatId,
        messageId: input.messageId,
        backendId: session.id,
        jobId: deepResults?.jobId,
      });
    } catch (err) {
      logger.error('SearchAgent.searchAsync failed', {
        chatId: input.chatId,
        messageId: input.messageId,
        ...errorFields(err),
      });

      try {
        session.emit('error', {
          data: 'An unexpected error occurred.',
          code: 'internal_error',
        });
        session.emit('end', {});
      } catch (emitErr) {
        logger.error('failed to emit failure to session', {
          chatId: input.chatId,
          messageId: input.messageId,
          ...errorFields(emitErr),
        });
      }

      try {
        await dbRepo.updateMessageResult({
          chatId: input.chatId,
          messageId: input.messageId,
          status: 'error',
          responseBlocks: session.getAllBlocks(),
        });
      } catch (dbErr) {
        logger.error('failed to mark message status as error', {
          chatId: input.chatId,
          messageId: input.messageId,
          ...errorFields(dbErr),
        });
      }
    }
    });
  }
}

export default SearchAgent;

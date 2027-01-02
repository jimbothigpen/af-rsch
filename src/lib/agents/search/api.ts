import { ResearcherOutput, SearchAgentInput } from './types';
import { errorFields, logger } from '@/lib/logger';
import SessionManager from '@/lib/session';
import { triggerAgenticDigestAsync } from './digest';
import { classify } from './classifier';
import Researcher from './researcher';
import { getWriterPrompt } from '@/lib/prompts/search/writer';
import { WidgetExecutor } from './widgets';
import {
  getWriterRoleForMode,
  resolveRoleLLM,
  resolveRoleLLMChain,
} from '@/lib/models/roles';
import { sanitizeChatHistory } from '@/lib/utils/formatHistory';
import {
  PipelineTraceCollector,
  runWithPipelineTrace,
} from '@/lib/telemetry/traceCollector';
import {
  DeepResearchOrchestrator,
  normalizeEffortMode,
  type DeepResearchResult,
} from '@/lib/agents/deep';

/**
 * Stateful streaming filter that removes `<think>...</think>` blocks from
 * API/MCP/OpenAI-compatible response streams while preserving clean text.
 */
function createThinkStripper() {
  let inThink = false;
  let buffer = '';
  let emittedVisible = false;

  const push = (chunk: string): string => {
    if (!chunk) return '';
    buffer += chunk;
    let out = '';

    while (buffer.length > 0) {
      if (inThink) {
        const closeIdx = buffer.toLowerCase().indexOf('</think>');
        if (closeIdx !== -1) {
          buffer = buffer.slice(closeIdx + 8);
          inThink = false;
          continue;
        }
        // Keep trailing 7 chars in case `</think>` is split across chunks
        if (buffer.length > 7) {
          buffer = buffer.slice(-7);
        }
        break;
      } else {
        const openIdx = buffer.toLowerCase().indexOf('<think>');
        if (openIdx !== -1) {
          out += buffer.slice(0, openIdx);
          buffer = buffer.slice(openIdx + 7);
          inThink = true;
          continue;
        }
        // Hold trailing `<...` prefix up to 6 chars if it could start `<think>`
        const lastLt = buffer.lastIndexOf('<');
        if (lastLt !== -1 && buffer.length - lastLt < 7) {
          const tail = buffer.slice(lastLt).toLowerCase();
          if ('<think>'.startsWith(tail)) {
            out += buffer.slice(0, lastLt);
            buffer = buffer.slice(lastLt);
            break;
          }
        }
        out += buffer;
        buffer = '';
      }
    }

    if (!emittedVisible && out) {
      out = out.replace(/^\s+/, '');
      if (out) emittedVisible = true;
    }
    return out;
  };

  const flush = (): string => {
    if (inThink || !buffer) {
      buffer = '';
      return '';
    }
    let out = buffer;
    buffer = '';
    if (!emittedVisible) {
      out = out.replace(/^\s+/, '');
      if (out) emittedVisible = true;
    }
    return out;
  };

  return { push, flush };
}

class APISearchAgent {
  async searchAsync(session: SessionManager, input: SearchAgentInput) {
    const { onDigest, onDigestSettled } = input.config;
    const requestedAuto = input.config.mode === 'auto';
    let effort = requestedAuto ? 'balanced' : normalizeEffortMode(input.config.mode);
    const requestedThinking = input.config.thinkingLevel || 'auto';
    const trace = new PipelineTraceCollector({
      mode: requestedAuto ? 'auto' : effort,
      sources: input.config.sources,
      piiScrub: Boolean(input.config.piiScrub),
      thinkingLevel: requestedThinking,
    });

    await runWithPipelineTrace(trace, async () => {
      try {
        const classifierLlm = resolveRoleLLM('decision', input.config.llm);
        const utilityLlm = resolveRoleLLM('utility', input.config.llm);
        const researcherLlm = resolveRoleLLM('researcher', input.config.llm);

        const cleanHistory = sanitizeChatHistory(input.chatHistory);

        const classification = await trace.runStage(
          'classify',
          { model: 'decision' },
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
        const writerLlm = resolveRoleLLM(writerRole, input.config.llm);

        if (!requestedAuto && effort === 'deep') {
          classification.classification.skipSearch = false;
        }

        if (requestedThinking === 'auto') {
          const autoLevel =
            effort === 'deep'
              ? classification.recommendedThinkingLevel === 'high'
                ? 'high'
                : 'medium'
              : classification.recommendedThinkingLevel ??
                (classification.classification.skipSearch ? 'off' : 'low');
          trace.setResolvedThinkingLevel(autoLevel);
        }

        const widgetPromise = trace.runStage(
          'widgets',
          { model: 'utility' },
          () =>
            WidgetExecutor.executeAll({
              classification,
              chatHistory: cleanHistory,
              followUp: input.followUp,
              llm: utilityLlm,
            }).catch((err) => {
              logger.error('widget execution failed', errorFields(err));
              return [];
            }),
        );

        let searchPromise: Promise<ResearcherOutput> | null = null;
        let deepPromise: Promise<DeepResearchResult> | null = null;

        if (!classification.classification.skipSearch) {
          if (effort === 'fast') {
            const researcher = new Researcher();
            searchPromise = trace.runStage(
              'research',
              { model: 'researcher' },
              () =>
                researcher.research(SessionManager.createSession(), {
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
            );
            const subagentResolved = resolveRoleLLMChain(
              ['deepSubagent', 'researcher', 'extractor'],
              input.config.llm,
            );
            const verifierResolved = resolveRoleLLMChain(
              ['deepVerifier', 'writerBalanced', 'researcher'],
              input.config.llm,
            );
            const orchestrator = new DeepResearchOrchestrator();
            deepPromise = trace.runStage(
              'deep_research',
              { model: `${plannerResolved.role}/${subagentResolved.role}` },
              () =>
                orchestrator.run(SessionManager.createSession(), {
                  chatId: input.chatId,
                  messageId: input.messageId,
                  userId: input.config.userId ?? null,
                  query: input.followUp,
                  standaloneQuery: classification.standaloneFollowUp || input.followUp,
                  systemInstructions: input.config.systemInstructions,
                  chatHistory: cleanHistory,
                  effort,
                  sources: input.config.sources,
                  fileIds: input.config.fileIds,
                  classification,
                  plannerLlm: plannerResolved.llm,
                  subagentLlm: subagentResolved.llm,
                  verifierLlm: verifierResolved.llm,
                  embedding: input.config.embedding,
                  ragActor: input.config.ragActor,
                  ragCollection: input.config.ragCollection,
                  reviewPlanFirst: false,
                  disableTimeouts: Boolean(input.config.disableTimeouts),
                  maxDurationSeconds: input.config.maxDurationSeconds,
                  domains: input.config.domains,
                }),
            );
          }
        }

        const [widgetOutputs, searchResults, deepResults] = await Promise.all([
          widgetPromise,
          searchPromise,
          deepPromise,
        ]);

        const resolvedFindings =
          deepResults?.sources ?? searchResults?.searchFindings ?? [];

        if (deepResults || searchResults) {
          session.emit('data', {
            type: 'searchResults',
            data: resolvedFindings,
          });
        }

        session.emit('data', {
          type: 'researchComplete',
        });

        const finalContext =
          resolvedFindings
            .map((f, index) => {
              const title = (f.metadata.title || '').replace(/"/g, '&quot;');
              const url = (f.metadata.url || '').replace(/"/g, '&quot;');
              return `<result index=${index + 1} title="${title}" url="${url}">${f.content}</result>`;
            })
            .join('\n') || '';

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

        const stripper = createThinkStripper();
        let humanAnswer = '';
        await trace.runStage('writer', { model: writerRole }, async () => {
          for await (const chunk of answerStream) {
            const clean = stripper.push(chunk.contentChunk);
            if (clean) {
              humanAnswer += clean;
              session.emit('data', {
                type: 'response',
                data: clean,
              });
            }
          }
          const remaining = stripper.flush();
          if (remaining) {
            humanAnswer += remaining;
            session.emit('data', {
              type: 'response',
              data: remaining,
            });
          }
        });

        if (trace.rerankSkipReason) {
          input.config.onRerankSkipped?.(trace.rerankSkipReason);
        }

        trace.finish({
          sourceCount: resolvedFindings.length,
        });

        session.emit('end', {});
        if (onDigest || onDigestSettled) {
          triggerAgenticDigestAsync({
            query: input.followUp,
            humanAnswer,
            sources: resolvedFindings,
            llm: input.config.llm,
            onDigest,
            onDigestSettled,
          });
        }
      } catch (err: unknown) {
        logger.error('APISearchAgent failed', errorFields(err));
        session.emit('error', {
          data: 'Search failed',
        });
      }
    });
  }
}

export default APISearchAgent;

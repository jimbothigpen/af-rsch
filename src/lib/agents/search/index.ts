import { ResearcherOutput, SearchAgentInput } from './types';
import SessionManager from '@/lib/session';
import { classify } from './classifier';
import Researcher from './researcher';
import { getWriterPrompt } from '@/lib/prompts/search/writer';
import { WidgetExecutor } from './widgets';
import { dbRepo } from '@/lib/db';
import { TextBlock, TraceBlock } from '@/lib/types';
import { getTokenCount } from '@/lib/utils/splitText';
import {
  getWriterRoleForMode,
  resolveRoleLLM,
} from '@/lib/models/roles';
import { sanitizeChatHistory } from '@/lib/utils/formatHistory';
import {
  PipelineTraceCollector,
  runWithPipelineTrace,
} from '@/lib/telemetry/traceCollector';

class SearchAgent {
  async searchAsync(session: SessionManager, input: SearchAgentInput) {
    const trace = new PipelineTraceCollector({
      mode: input.config.mode,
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

      const classifierLlm = resolveRoleLLM('classifier', input.config.llm);
      const utilityLlm = resolveRoleLLM('utility', input.config.llm);
      const researcherLlm = resolveRoleLLM('researcher', input.config.llm);
      const writerRole = getWriterRoleForMode(input.config.mode);
      const writerLlm = resolveRoleLLM(writerRole, input.config.llm);
      const cleanHistory = sanitizeChatHistory(input.chatHistory);

      const classification = await trace.runStage(
        'classify',
        { model: 'classifier' },
        () =>
          classify({
            chatHistory: cleanHistory,
            enabledSources: input.config.sources,
            query: input.followUp,
            llm: classifierLlm,
            rewriteLlm: utilityLlm,
          }),
      );

      if (
        !input.config.thinkingLevel ||
        input.config.thinkingLevel === 'auto'
      ) {
        const autoLevel =
          classification.recommendedThinkingLevel ??
          (classification.classification.skipSearch ? 'off' : 'low');
        trace.setResolvedThinkingLevel(autoLevel);
      }

      if (input.config.enableStockWidget === false) {
        classification.classification.showStockWidget = false;
      }
      if (input.config.enableWeatherWidget === false) {
        classification.classification.showWeatherWidget = false;
      }

      const widgetPromise = trace
        .runStage('widgets', { model: 'utility' }, () =>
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
          console.warn('Widget execution failed (fail-open):', err);
          return [];
        });

      let searchPromise: Promise<ResearcherOutput> | null = null;

      if (!classification.classification.skipSearch) {
        const researcher = new Researcher();
        searchPromise = trace.runStage(
          'research',
          {
            model: 'researcher',
          },
          () =>
            researcher.research(session, {
              chatHistory: cleanHistory,
              followUp: input.followUp,
              classification: classification,
              config: {
                ...input.config,
                llm: researcherLlm,
              },
            }),
        );
      }

    const [widgetOutputs, searchResults] = await Promise.all([
      widgetPromise,
      searchPromise,
    ]);

    session.emit('data', {
      type: 'researchComplete',
    });

    let finalContext =
      '<Query to be answered without searching; Search not made>';

    if (searchResults) {
      finalContext = searchResults?.searchFindings
        .map((f, index) => {
          const title = (f.metadata.title || '').replace(/"/g, '&quot;');
          const url = (f.metadata.url || '').replace(/"/g, '&quot;');
          return `<result index=${index + 1} title="${title}" url="${url}">${f.content}</result>`;
        })
        .join('\n');
    }

    const widgetContext = widgetOutputs
      .map((o) => {
        return `<result>${o.llmContext}</result>`;
      })
      .join('\n-------------\n');

    const finalContextWithWidgets = `<search_results note="These are the search results and assistant can cite these">\n${finalContext}\n</search_results>\n<widgets_result noteForAssistant="Its output is already showed to the user, assistant can use this information to answer the query but do not CITE this as a souce">\n${widgetContext}\n</widgets_result>`;

    const writerPrompt = getWriterPrompt(
      finalContextWithWidgets,
      input.config.systemInstructions,
      input.config.mode,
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

    await trace.runStage('writer', { model: writerRole }, async () => {
      for await (const chunk of answerStream) {
        totalOutputText += chunk.contentChunk;
        if (!responseBlockId) {
          const block: TextBlock = {
            id: crypto.randomUUID(),
            type: 'text',
            data: chunk.contentChunk,
          };

          session.emitBlock(block);

          responseBlockId = block.id;
        } else {
          const block = session.getBlock(responseBlockId) as TextBlock | null;

          if (!block) {
            continue;
          }

          block.data += chunk.contentChunk;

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

    const traceData = trace.finish({
      sourceCount: searchResults?.searchFindings?.length ?? 0,
      outputTokensApprox: getTokenCount(totalOutputText),
    });
    const traceBlock: TraceBlock = {
      id: crypto.randomUUID(),
      type: 'trace',
      data: traceData,
    };
    session.emitBlock(traceBlock);

    session.emit('end', {});

      await dbRepo.updateMessageResult({
        chatId: input.chatId,
        messageId: input.messageId,
        status: 'completed',
        responseBlocks: session.getAllBlocks(),
      });
    } catch (err: any) {
      const errMessage =
        err instanceof Error ? err.message : 'An unexpected error occurred.';
      console.error('Error in SearchAgent.searchAsync:', err);

      try {
        session.emit('error', { data: errMessage });
        session.emit('end', {});
      } catch (emitErr) {
        console.error('Error emitting failure to session:', emitErr);
      }

      try {
        await dbRepo.updateMessageResult({
          chatId: input.chatId,
          messageId: input.messageId,
          status: 'error',
          responseBlocks: session.getAllBlocks(),
        });
      } catch (dbErr) {
        console.error('Failed to mark message status as error:', dbErr);
      }
    }
    });
  }
}

export default SearchAgent;

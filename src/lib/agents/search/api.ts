import { ResearcherOutput, SearchAgentInput } from './types';
import SessionManager from '@/lib/session';
import { classify } from './classifier';
import Researcher from './researcher';
import { getWriterPrompt } from '@/lib/prompts/search/writer';
import { WidgetExecutor } from './widgets';
import {
  getWriterRoleForMode,
  resolveRoleLLM,
} from '@/lib/models/roles';
import { sanitizeChatHistory } from '@/lib/utils/formatHistory';
import {
  PipelineTraceCollector,
  runWithPipelineTrace,
} from '@/lib/telemetry/traceCollector';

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
    const requestedThinking = input.config.thinkingLevel || 'auto';
    const trace = new PipelineTraceCollector({
      mode: input.config.mode,
      sources: input.config.sources,
      piiScrub: Boolean(input.config.piiScrub),
      thinkingLevel: requestedThinking,
    });

    await runWithPipelineTrace(trace, async () => {
      try {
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

        if (requestedThinking === 'auto') {
          const autoLevel =
            classification.recommendedThinkingLevel ??
            (classification.classification.skipSearch ? 'off' : 'low');
          trace.setResolvedThinkingLevel(autoLevel);
        }

        if (input.config.enableStockWidget !== true) {
          classification.classification.showStockWidget = false;
        }
        if (input.config.enableWeatherWidget === false) {
          classification.classification.showWeatherWidget = false;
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
              console.error(`Error executing widgets: ${err}`);
              return [];
            }),
        );

        let searchPromise: Promise<ResearcherOutput> | null = null;

        if (!classification.classification.skipSearch) {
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
                  llm: researcherLlm,
                },
              }),
          );
        }

        const [widgetOutputs, searchResults] = await Promise.all([
          widgetPromise,
          searchPromise,
        ]);

        if (searchResults) {
          session.emit('data', {
            type: 'searchResults',
            data: searchResults.searchFindings,
          });
        }

        session.emit('data', {
          type: 'researchComplete',
        });

        const finalContext =
          searchResults?.searchFindings
            .map((f, index) => {
              const title = (f.metadata.title || '').replace(/"/g, '&quot;');
              const url = (f.metadata.url || '').replace(/"/g, '&quot;');
              return `<result index=${index + 1} title="${title}" url="${url}">${f.content}</result>`;
            })
            .join('\n') || '';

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

        const stripper = createThinkStripper();
        await trace.runStage('writer', { model: writerRole }, async () => {
          for await (const chunk of answerStream) {
            const clean = stripper.push(chunk.contentChunk);
            if (clean) {
              session.emit('data', {
                type: 'response',
                data: clean,
              });
            }
          }
          const remaining = stripper.flush();
          if (remaining) {
            session.emit('data', {
              type: 'response',
              data: remaining,
            });
          }
        });

        trace.finish({
          sourceCount: searchResults?.searchFindings?.length ?? 0,
        });

        session.emit('end', {});
      } catch (err: any) {
        console.error('APISearchAgent error:', err);
        session.emit('error', {
          data: err?.message || 'Search failed',
        });
      }
    });
  }
}

export default APISearchAgent;

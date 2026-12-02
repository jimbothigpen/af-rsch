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

class APISearchAgent {
  async searchAsync(session: SessionManager, input: SearchAgentInput) {
    try {
      const classifierLlm = resolveRoleLLM('classifier', input.config.llm);
    const utilityLlm = resolveRoleLLM('utility', input.config.llm);
    const researcherLlm = resolveRoleLLM('researcher', input.config.llm);
    const writerLlm = resolveRoleLLM(
      getWriterRoleForMode(input.config.mode),
      input.config.llm,
    );

    const cleanHistory = sanitizeChatHistory(input.chatHistory);

    const classification = await classify({
      chatHistory: cleanHistory,
      enabledSources: input.config.sources,
      query: input.followUp,
      llm: classifierLlm,
      rewriteLlm: utilityLlm,
    });

    const widgetPromise = WidgetExecutor.executeAll({
      classification,
      chatHistory: cleanHistory,
      followUp: input.followUp,
      llm: utilityLlm,
    }).catch((err) => {
      console.error(`Error executing widgets: ${err}`);
      return [];
    });

    let searchPromise: Promise<ResearcherOutput> | null = null;

    if (!classification.classification.skipSearch) {
      const researcher = new Researcher();
      searchPromise = researcher.research(SessionManager.createSession(), {
        chatHistory: cleanHistory,
        followUp: input.followUp,
        classification: classification,
        config: {
          ...input.config,
          llm: researcherLlm,
        },
      });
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

    for await (const chunk of answerStream) {
      session.emit('data', {
        type: 'response',
        data: chunk.contentChunk,
      });
    }

      session.emit('end', {});
    } catch (err: any) {
      console.error('APISearchAgent error:', err);
      session.emit('error', {
        data: err?.message || 'Search failed',
      });
    }
  }
}

export default APISearchAgent;

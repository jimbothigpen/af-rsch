import BaseLLM from './base/llm';
import {
  circuitKey,
  getModelRolesConfig,
  isCircuitOpen,
  recordTargetFailure,
  recordTargetSuccess,
  resolveGatewayEndpoint,
} from './roles';
import type { ClassifierOutput } from '../agents/search/types';
import type { ChatTurnMessage } from '../types';
import formatChatHistoryAsString from '../utils/formatHistory';

export type SystemOneNoulAnswer = {
  type?: string;
  noul?: number;
  probability?: number;
  score?: number;
};

export type SystemOneResponse = {
  model?: string;
  answers?: Record<string, SystemOneNoulAnswer>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
};

const CLASSIFIER_SYSTEMONE_QUESTIONS = {
  skipSearch: {
    type: 'noul',
    instructions:
      'Can this query be fully answered from basic general knowledge or as a greeting without web or document search?',
  },
  personalSearch: {
    type: 'noul',
    instructions:
      'Does the user explicitly ask to search, summarize, or inspect their uploaded documents?',
  },
  academicSearch: {
    type: 'noul',
    instructions:
      'Does the user explicitly request academic papers, scholarly studies, or peer-reviewed citations?',
  },
  discussionSearch: {
    type: 'noul',
    instructions:
      'Does the user ask for forum opinions, community discussions, or user reviews?',
  },
  showWeatherWidget: {
    type: 'noul',
    instructions:
      'Is the user asking for current weather or a weather forecast for a location?',
  },
  showStockWidget: {
    type: 'noul',
    instructions:
      'Is the user explicitly asking for a live stock market price or ticker quote of a publicly traded company?',
  },
  showCalculationWidget: {
    type: 'noul',
    instructions:
      'Is the user asking for a mathematical calculation or unit conversion?',
  },
  needsThinking: {
    type: 'noul',
    instructions:
      'Does answering this query well require multi-step reasoning, math, coding, or careful analytical synthesis rather than a simple direct factual answer?',
  },
  needsDeepThinking: {
    type: 'noul',
    instructions:
      'Is this a complex, ambiguous, or deeply technical problem that benefits from extended high-effort reasoning?',
  },
} as const;

function readProb(ans?: SystemOneNoulAnswer): number {
  if (!ans || typeof ans !== 'object') return 0;
  const val = ans.noul ?? ans.probability ?? ans.score ?? 0;
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

export function mapSystemOneAnswersToClassification(
  answers: Record<string, SystemOneNoulAnswer>,
): ClassifierOutput['classification'] {
  return {
    skipSearch: readProb(answers.skipSearch) >= 0.7,
    personalSearch: readProb(answers.personalSearch) >= 0.6,
    academicSearch: readProb(answers.academicSearch) >= 0.55,
    discussionSearch: readProb(answers.discussionSearch) >= 0.55,
    showWeatherWidget: readProb(answers.showWeatherWidget) >= 0.65,
    showStockWidget: readProb(answers.showStockWidget) >= 0.75,
    showCalculationWidget: readProb(answers.showCalculationWidget) >= 0.65,
  };
}

export function mapSystemOneThinkingLevel(
  answers: Record<string, SystemOneNoulAnswer>,
): 'off' | 'low' | 'medium' | 'high' {
  const think = readProb(answers.needsThinking);
  const deep = readProb(answers.needsDeepThinking);
  if (deep >= 0.7 || (think >= 0.9 && deep >= 0.5)) return 'high';
  if (think >= 0.45 || deep >= 0.45) return 'medium';
  if (think >= 0.2) return 'low';
  return 'off';
}

async function rewriteFollowUp(
  query: string,
  chatHistory: ChatTurnMessage[],
  rewriteLlm?: BaseLLM<any>,
): Promise<string> {
  if (!chatHistory || chatHistory.length === 0 || !rewriteLlm) {
    return query;
  }

  try {
    const res = await rewriteLlm.generateText({
      messages: [
        {
          role: 'system',
          content:
            'Rewrite the user follow-up into one concise, self-contained question using the conversation history. Output only the rewritten question with no preamble.',
        },
        {
          role: 'user',
          content: `<history>\n${formatChatHistoryAsString(chatHistory, { maxTurns: 6, maxTurnChars: 600, maxTotalChars: 2400 })}\n</history>\n<query>${query}</query>`,
        },
      ],
      options: { temperature: 0, maxTokens: 120 },
    });
    const cleaned = (res.content || '').trim().replace(/^["']|["']$/g, '');
    return cleaned || query;
  } catch (err) {
    console.warn(
      'Follow-up rewrite failed (using original query):',
      err instanceof Error ? err.message : err,
    );
    return query;
  }
}

/**
 * Attempts single-forward-pass System-1 classification via POST /v1/systemone
 * (e.g., Decision 3.0 / d3-mini). Returns null cleanly if unsupported (404/405/501)
 * or unavailable so caller can fall back to standard LLM generateObject().
 */
export async function classifyWithSystemOne(input: {
  query: string;
  chatHistory: ChatTurnMessage[];
  rewriteLlm?: BaseLLM<any>;
}): Promise<ClassifierOutput | null> {
  const roleCfg = getModelRolesConfig().classifier;
  if (!roleCfg || !roleCfg.enabled || !roleCfg.targets.length) {
    return null;
  }

  const historyText =
    input.chatHistory.length > 0
      ? `Conversation history:\n${formatChatHistoryAsString(input.chatHistory, { maxTurns: 6, maxTurnChars: 500, maxTotalChars: 2000 })}\n\n`
      : '';
  const state = `${historyText}User query: ${input.query}`;

  for (const target of roleCfg.targets) {
    const key = circuitKey('classifier', target);
    if (isCircuitOpen(key)) continue;

    const endpoint = resolveGatewayEndpoint(target, target.timeoutMs || 10_000);
    if (!endpoint) continue;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs);

    try {
      const res = await fetch(`${endpoint.baseURL}/systemone`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(endpoint.apiKey
            ? { Authorization: `Bearer ${endpoint.apiKey}` }
            : {}),
          ...endpoint.headers,
        },
        body: JSON.stringify({
          model: endpoint.modelKey,
          state,
          questions: CLASSIFIER_SYSTEMONE_QUESTIONS,
        }),
      });

      if (res.status === 404 || res.status === 405 || res.status === 501) {
        // Not a System-1 endpoint; fall back cleanly to standard chat generateObject
        return null;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const data = (await res.json()) as SystemOneResponse;
      if (!data?.answers || typeof data.answers !== 'object') {
        throw new Error('Malformed /v1/systemone response (missing answers)');
      }

      recordTargetSuccess(key);
      const classification = mapSystemOneAnswersToClassification(data.answers);
      const recommendedThinkingLevel = mapSystemOneThinkingLevel(data.answers);
      const standaloneFollowUp = await rewriteFollowUp(
        input.query,
        input.chatHistory,
        input.rewriteLlm,
      );

      return {
        classification,
        standaloneFollowUp,
        recommendedThinkingLevel,
      };
    } catch (err) {
      recordTargetFailure(key);
      console.warn(
        `System-1 classifier target "${endpoint.modelKey}" failed (falling back):`,
        err instanceof Error ? err.message : err,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return null;
}

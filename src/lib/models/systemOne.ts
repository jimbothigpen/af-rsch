import BaseLLM from './base/llm';
import {
  circuitKey,
  createHttpStatusError,
  getModelRolesConfig,
  isCircuitOpen,
  prioritizeByLlamaSlotAvailability,
  recordTargetFailure,
  recordTargetSuccess,
  resolveGatewayEndpoint,
} from './roles';
import type { ClassifierOutput } from '../agents/search/types';
import type { ChatTurnMessage } from '../types';
import formatChatHistoryAsString from '../utils/formatHistory';
import { safeFetchService } from '../utils/urlSecurity';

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
  needsComparisonOrSynthesis: {
    type: 'noul',
    instructions:
      'Does answering this well require comparing multiple sources, options, specs, or synthesizing a structured recommendation rather than a quick single lookup?',
  },
  needsDeepResearch: {
    type: 'noul',
    instructions:
      'Is this a complex, multi-faceted research question (e.g. architecture trade-offs, multi-domain technical analysis, or designing a detailed customized plan) that warrants multiple parallel specialist subagents and deep verification?',
  },
  needsExhaustivePlan: {
    type: 'noul',
    instructions:
      'Does this require an exhaustive, deeply customized multi-constraint report or program with independent fact-verification across many sources, rather than a focused technical comparison?',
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

export function mapSystemOneEffortMode(
  answers: Record<string, SystemOneNoulAnswer>,
): 'fast' | 'balanced' | 'quality' | 'deep' {
  if (readProb(answers.skipSearch) >= 0.7) return 'fast';
  const deepResearch = readProb(answers.needsDeepResearch);
  const exhaustive = readProb(answers.needsExhaustivePlan);
  const compare = readProb(answers.needsComparisonOrSynthesis);
  if (deepResearch >= 0.7 && exhaustive >= 0.7) return 'deep';
  if (deepResearch >= 0.65) return 'quality';
  if (compare >= 0.45) return 'balanced';
  return 'fast';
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
          content: `<history>\n${formatChatHistoryAsString(chatHistory, { maxTurns: 6, maxTurnChars: 1200, maxTotalChars: 4000 })}\n</history>\n<query>${query}</query>`,
        },
      ],
      options: { temperature: 0, maxTokens: 200 },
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

  const healthy = roleCfg.targets.filter(
    (t) => !isCircuitOpen(circuitKey('classifier', t)),
  );
  const candidates = await prioritizeByLlamaSlotAvailability(
    healthy.length > 0 ? healthy : roleCfg.targets,
    (t) => resolveGatewayEndpoint(t, t.timeoutMs || 10_000),
  );

  for (const target of candidates) {
    const key = circuitKey('classifier', target);

    const endpoint = resolveGatewayEndpoint(target, target.timeoutMs || 10_000);
    if (!endpoint) continue;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), endpoint.timeoutMs);

    try {
      const res = await safeFetchService(`${endpoint.baseURL}/systemone`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...endpoint.headers,
        },
        body: JSON.stringify({
          model: endpoint.modelKey,
          state,
          questions: CLASSIFIER_SYSTEMONE_QUESTIONS,
        }),
      });

      if (res.status === 404 || res.status === 405 || res.status === 501) {
        // This target doesn't support /v1/systemone; try next candidate before falling back to chat
        continue;
      }

      if (!res.ok) {
        throw createHttpStatusError(res);
      }

      const data = (await res.json()) as SystemOneResponse;
      if (!data?.answers || typeof data.answers !== 'object') {
        throw new Error('Malformed /v1/systemone response (missing answers)');
      }

      recordTargetSuccess(key);
      const classification = mapSystemOneAnswersToClassification(data.answers);
      const recommendedThinkingLevel = mapSystemOneThinkingLevel(data.answers);
      const recommendedEffortMode = mapSystemOneEffortMode(data.answers);
      const standaloneFollowUp = await rewriteFollowUp(
        input.query,
        input.chatHistory,
        input.rewriteLlm,
      );

      return {
        classification,
        standaloneFollowUp,
        recommendedThinkingLevel,
        recommendedEffortMode,
      };
    } catch (err) {
      recordTargetFailure(key, err);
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

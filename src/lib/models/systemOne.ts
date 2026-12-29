import { filterAvailableTargets } from '@agent-fabric/core/ai';
import BaseLLM from './base/llm';
import { askSystemOne, SystemOneError } from '@agent-fabric/models';
import type {
  FetchLike,
  SystemOneAnswersResponse,
  SystemOneNoulAnswer,
  SystemOneQuestion,
} from '@agent-fabric/models';
import {
  circuitKey,
  getModelRolesConfig,
  isCircuitOpen,
  prioritizeByLlamaSlotAvailability,
  recordTargetFailure,
  recordTargetSuccess,
  resolveGatewayEndpoint,
} from './roles';
import type { ClassifierOutput } from '../agents/search/types';
import { errorFields, logger } from '../logger';
import type { ChatTurnMessage } from '../types';
import formatChatHistoryAsString from '../utils/formatHistory';
import { safeFetchService } from '../utils/urlSecurity';

export type { SystemOneNoulAnswer, SystemOneQuestion };
export type SystemOneResponse = SystemOneAnswersResponse;

/** `FetchLike` adapter for the operator-configured SSRF-guarded transport. */
const safeSystemOneFetch: FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) =>
  safeFetchService(typeof input === 'string' ? input : input.toString(), {
    method: init?.method,
    headers: init?.headers as Record<string, string> | undefined,
    body: typeof init?.body === 'string' ? init.body : undefined,
    signal: init?.signal ?? undefined,
  });

/**
 * The one call to the decision model (`POST /v1/systemone`). The caller picks
 * the target of the `decision` role and handles a `SystemOneError`.
 */
export function askDecisionModel(
  endpoint: NonNullable<ReturnType<typeof resolveGatewayEndpoint>>,
  state: string,
  questions: Record<string, SystemOneQuestion>,
): Promise<SystemOneResponse> {
  return askSystemOne(
    { model: endpoint.modelKey, state, questions },
    {
      baseUrl: endpoint.baseURL,
      headers: endpoint.headers,
      timeoutMs: endpoint.timeoutMs,
      fetch: safeSystemOneFetch,
    },
  );
}

const CLASSIFIER_SYSTEMONE_QUESTIONS: Record<string, SystemOneQuestion> = {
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
};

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
  rewriteLlm?: BaseLLM<Record<string, unknown>>,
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
    logger.warn('follow-up rewrite failed; using original query', errorFields(err));
    return query;
  }
}

/**
 * Attempts single-forward-pass System-1 classification via `POST /v1/systemone`
 * (e.g., Decision 3.0 / d3-mini) using `askDecisionModel()`. Returns null cleanly if unsupported
 * (404/405/501) or unavailable so caller can fall back to standard LLM generateObject().
 */
export async function classifyWithSystemOne(input: {
  query: string;
  chatHistory: ChatTurnMessage[];
  rewriteLlm?: BaseLLM<Record<string, unknown>>;
}): Promise<ClassifierOutput | null> {
  const roleCfg = getModelRolesConfig().decision;
  if (!roleCfg || !roleCfg.enabled || !roleCfg.targets.length) {
    return null;
  }

  const historyText =
    input.chatHistory.length > 0
      ? `Conversation history:\n${formatChatHistoryAsString(input.chatHistory, { maxTurns: 6, maxTurnChars: 500, maxTotalChars: 2000 })}\n\n`
      : '';
  const state = `${historyText}User query: ${input.query}`;

  const healthy = filterAvailableTargets(roleCfg.targets, (t) =>
    isCircuitOpen(circuitKey('decision', t)),
  );
  const candidates = await prioritizeByLlamaSlotAvailability(healthy, (t) =>
    resolveGatewayEndpoint(t, t.timeoutMs || 10_000),
  );

  for (const target of candidates) {
    const key = circuitKey('decision', target);

    const endpoint = resolveGatewayEndpoint(target, target.timeoutMs || 10_000);
    if (!endpoint) continue;

    try {
      const data = await askDecisionModel(
        endpoint,
        state,
        CLASSIFIER_SYSTEMONE_QUESTIONS,
      );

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
      if (
        err instanceof SystemOneError &&
        (err.status === 404 || err.status === 405 || err.status === 501)
      ) {
        // This target doesn't support /v1/systemone; try next candidate before falling back to chat
        continue;
      }
      recordTargetFailure(key, err);
      logger.warn('System-1 classifier target failed; falling back', {
        modelKey: endpoint.modelKey,
        ...errorFields(err),
      });
    }
  }

  return null;
}

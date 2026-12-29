import type { RerankReason } from '@/lib/models/reranker';
import z from 'zod';
import BaseLLM from '../../models/base/llm';
import BaseEmbedding from '@/lib/models/base/embedding';
import SessionManager from '@/lib/session';
import { ChatTurnMessage, Chunk } from '@/lib/types';
import type { RagActor } from '@/lib/rag/types';

export type SearchSources =
  | 'web'
  | 'discussions'
  | 'academic'
  | 'research_kb'
  | 'mcp';

export type SearchAgentConfig = {
  sources: SearchSources[];
  mcpServerIds?: string[];
  fileIds: string[];
  llm: BaseLLM<Record<string, unknown>>;
  embedding: BaseEmbedding<Record<string, unknown>>;
  mode: 'auto' | 'fast' | 'speed' | 'balanced' | 'quality' | 'deep';
  systemInstructions: string;
  ragActor?: RagActor;
  ragCollection?: string;
  userId?: string | null;
  reviewPlanFirst?: boolean;
  disableTimeouts?: boolean;
  maxDurationSeconds?: number;
  piiScrub?: boolean;
  thinkingLevel?: 'auto' | 'off' | 'low' | 'medium' | 'high';
  onDigest?: (digest: string) => void | Promise<void>;
  onDigestSettled?: (digest: string | null) => void | Promise<void>;
  /** Called before 'end' when a wanted rerank did not happen. */
  onRerankSkipped?: (reason: RerankReason) => void;
  /**
   * Domain allowlist/denylist applied to every SearXNG web search. Entries
   * prefixed with "-" are excluded (e.g. ["github.com", "-reddit.com"]).
   */
  domains?: string[];
};

export type SearchAgentInput = {
  chatHistory: ChatTurnMessage[];
  followUp: string;
  config: SearchAgentConfig;
  chatId: string;
  messageId: string;
};

export type WidgetInput = {
  chatHistory: ChatTurnMessage[];
  followUp: string;
  classification: ClassifierOutput;
  llm: BaseLLM<Record<string, unknown>>;
};

export type Widget = {
  type: string;
  shouldExecute: (classification: ClassifierOutput) => boolean;
  execute: (input: WidgetInput) => Promise<WidgetOutput | void>;
};

export type WidgetOutput = {
  type: string;
  llmContext: string;
  data: Record<string, unknown>;
};

export type ClassifierInput = {
  llm: BaseLLM<Record<string, unknown>>;
  rewriteLlm?: BaseLLM<Record<string, unknown>>;
  enabledSources: SearchSources[];
  query: string;
  chatHistory: ChatTurnMessage[];
};

export type ClassifierOutput = {
  classification: {
    skipSearch: boolean;
    personalSearch: boolean;
    academicSearch: boolean;
    discussionSearch: boolean;
    showCalculationWidget: boolean;
  };
  standaloneFollowUp: string;
  recommendedThinkingLevel?: 'off' | 'low' | 'medium' | 'high';
  recommendedEffortMode?: 'fast' | 'balanced' | 'quality' | 'deep';
};

export type AdditionalConfig = {
  llm: BaseLLM<Record<string, unknown>>;
  embedding: BaseEmbedding<Record<string, unknown>>;
  session: SessionManager;
  ragActor?: RagActor;
  ragCollection?: string;
  domains?: string[];
};

export type ResearcherInput = {
  chatHistory: ChatTurnMessage[];
  followUp: string;
  classification: ClassifierOutput;
  config: SearchAgentConfig;
};

export type ResearcherOutput = {
  findings: ActionOutput[];
  searchFindings: Chunk[];
};

export type SearchActionOutput = {
  type: 'search_results';
  results: Chunk[];
};

export type DoneActionOutput = {
  type: 'done';
};

export type ReasoningResearchAction = {
  type: 'reasoning';
  reasoning: string;
};

export type ActionOutput =
  | SearchActionOutput
  | DoneActionOutput
  | ReasoningResearchAction;

export interface ResearchAction<
  TSchema extends z.ZodObject<Record<string, z.ZodTypeAny>> = z.ZodObject<
    Record<string, z.ZodTypeAny>
  >,
> {
  name: string;
  schema: z.ZodObject<Record<string, z.ZodTypeAny>>;
  getToolDescription: (config: { mode: SearchAgentConfig['mode'] }) => string;
  getDescription: (config: { mode: SearchAgentConfig['mode'] }) => string;
  enabled: (config: {
    classification: ClassifierOutput;
    fileIds: string[];
    mode: SearchAgentConfig['mode'];
    sources: SearchSources[];
  }) => boolean;
  execute: (
    params: z.infer<TSchema>,
    additionalConfig: AdditionalConfig & {
      researchBlockId: string;
      fileIds: string[];
      mode: SearchAgentConfig['mode'];
    },
  ) => Promise<ActionOutput>;
}

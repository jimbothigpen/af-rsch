import { ToolCall } from './models/types';

export type SystemMessage = {
  role: 'system';
  content: string;
};

export type AssistantMessage = {
  role: 'assistant';
  content: string;
  tool_calls?: ToolCall[];
};

export type UserMessage = {
  role: 'user';
  content: string;
};

export type ToolMessage = {
  role: 'tool';
  id: string;
  name: string;
  content: string;
};

export type ChatTurnMessage = UserMessage | AssistantMessage;

export type Message =
  | UserMessage
  | AssistantMessage
  | SystemMessage
  | ToolMessage;

export type ChunkMetadata = {
  title?: string;
  url: string;
  fileName?: string;
  mcpServer?: string;
  [key: string]: unknown;
};

export type Chunk = {
  content: string;
  metadata: ChunkMetadata;
};

export type TextBlock = {
  id: string;
  type: 'text';
  data: string;
};

export type SourceBlock = {
  id: string;
  type: 'source';
  data: Chunk[];
};

export type SuggestionBlock = {
  id: string;
  type: 'suggestion';
  data: string[];
};

export type WidgetBlock = {
  id: string;
  type: 'widget';
  data: {
    widgetType: string;
    params: Record<string, unknown>;
  };
};

export type ReasoningResearchBlock = {
  id: string;
  type: 'reasoning';
  reasoning: string;
};

export type SearchingResearchBlock = {
  id: string;
  type: 'searching';
  searching: string[];
};

export type SearchResultsResearchBlock = {
  id: string;
  type: 'search_results';
  reading: Chunk[];
};

export type ReadingResearchBlock = {
  id: string;
  type: 'reading';
  reading: Chunk[];
};

export type UploadSearchingResearchBlock = {
  id: string;
  type: 'upload_searching';
  queries: string[];
};

export type UploadSearchResultsResearchBlock = {
  id: string;
  type: 'upload_search_results';
  results: Chunk[];
};

export type ResearchBlockSubStep =
  | ReasoningResearchBlock
  | SearchingResearchBlock
  | SearchResultsResearchBlock
  | ReadingResearchBlock
  | UploadSearchingResearchBlock
  | UploadSearchResultsResearchBlock;

export type ResearchBlock = {
  id: string;
  type: 'research';
  data: {
    subSteps: ResearchBlockSubStep[];
  };
};

export type PipelineTraceStage = {
  name: string;
  durationMs: number;
  model?: string;
  status: 'ok' | 'error';
  detail?: string;
};

export type PipelineTraceData = {
  traceId: string;
  mode: string;
  sources: string[];
  totalDurationMs: number;
  stages: PipelineTraceStage[];
  piiRedacted: boolean;
  piiEntityTypes: string[];
  reranked: boolean;
  scraperBackends: string[];
  sourceCount: number;
  outputTokensApprox: number;
  thinkingLevel?: string;
};

export type TraceBlock = {
  id: string;
  type: 'trace';
  data: PipelineTraceData;
};

export type EffortMode = 'fast' | 'balanced' | 'quality' | 'deep';
export type InputOptimizationMode = EffortMode | 'auto' | 'speed';

export type ResearchPlanStepStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'skipped'
  | 'failed';

export type ResearchPlanStep = {
  id: string;
  title: string;
  specialist?: 'web_researcher' | 'academic_analyst' | 'kb_and_mcp' | 'fact_verifier';
  status: ResearchPlanStepStatus;
  note?: string;
};

export type ResearchPlanBlockData = {
  kind: 'plan';
  jobId: string;
  title: string;
  effort: EffortMode;
  status:
    | 'planning'
    | 'awaiting_approval'
    | 'running'
    | 'verifying'
    | 'synthesizing'
    | 'completed'
    | 'cancelled'
    | 'failed';
  awaitingApproval?: boolean;
  steps: ResearchPlanStep[];
};

export type SubagentBoardItem = {
  id: string;
  specialist: 'web_researcher' | 'academic_analyst' | 'kb_and_mcp' | 'fact_verifier';
  goal: string;
  modelRole: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  stepsUsed: number;
  maxSteps: number;
  currentActivity?: string;
  pagesRead: number;
  startedAt?: string;
  finishedAt?: string;
  summary?: string;
  error?: string;
};

export type SubagentBoardBlockData = {
  kind: 'subagent_board';
  jobId: string;
  maxConcurrency: number;
  subagents: SubagentBoardItem[];
};

export type ComparisonTableBlockData = {
  kind: 'comparison_table';
  title: string;
  subtitle?: string;
  columns: {
    key: string;
    label: string;
    align?: 'left' | 'center' | 'right';
  }[];
  rows: Record<string, string | number | boolean | null>[];
  highlightColumn?: string;
  footnote?: string;
};

export type ChartBlockData = {
  kind: 'chart';
  title: string;
  subtitle?: string;
  chartType: 'bar' | 'horizontal_bar' | 'line';
  xLabel?: string;
  yLabel?: string;
  unit?: string;
  series: {
    name: string;
    color?: string;
    points: { label: string; value: number }[];
  }[];
};

export type DiagramBlockData = {
  kind: 'diagram';
  title: string;
  subtitle?: string;
  diagramType?: 'flowchart' | 'sequence' | 'architecture' | 'state' | 'er' | 'other';
  code: string;
};

export type ArtifactBlockData = {
  kind: 'artifact';
  title: string;
  artifactType: 'markdown' | 'code' | 'json' | 'brief';
  language?: string;
  content: string;
  filename?: string;
};

export type RichUIBlockData =
  | ComparisonTableBlockData
  | ChartBlockData
  | DiagramBlockData
  | ArtifactBlockData;

export type UIBlockData =
  | ResearchPlanBlockData
  | SubagentBoardBlockData
  | RichUIBlockData;

export type UIBlock = {
  id: string;
  type: 'ui';
  data: UIBlockData;
};

export type Block =
  | TextBlock
  | SourceBlock
  | SuggestionBlock
  | WidgetBlock
  | ResearchBlock
  | TraceBlock
  | UIBlock;

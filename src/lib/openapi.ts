import {
  coreErrorSchema,
  createOpenApiDocument,
  json,
  resolveVersion,
  zodToOpenApi,
  type OpenApiDocument,
  type OpenApiDocumentOptions,
  type OpenApiRoute,
} from '@agent-fabric/core/ops';
import { buildPreferencesOpenApiRoutes } from '@agent-fabric/core/auth';
import { buildModelRoleOpenApiRoutes } from '@agent-fabric/models';
import { z } from 'zod';
import { resolvePublicBaseUrl } from './auth/config';

const idParamSchema = z.object({
  id: z.string().min(1),
});

const modeParamSchema = z.object({
  mode: z.string().min(1),
});

const okObjectSchema = z.record(z.string(), z.unknown());

const modelRefSchema = z.object({
  providerId: z.string(),
  key: z.string(),
});

const searchRequestSchema = z.object({
  query: z.string().min(1),
  optimizationMode: z
    .enum(['auto', 'fast', 'speed', 'balanced', 'quality', 'deep'])
    .optional(),
  sources: z.array(z.string()).optional(),
  chatModel: modelRefSchema.optional(),
  embeddingModel: modelRefSchema.optional(),
  history: z.array(z.tuple([z.string(), z.string()])).optional(),
  stream: z.boolean().optional(),
  systemInstructions: z.string().optional(),
  responseFormat: z.enum(['full', 'metadata-only', 'summary-only']).optional(),
  format: z.enum(['brief', 'full']).optional(),
  collection: z.string().optional(),
  saveToCollection: z.string().optional(),
  disableTimeouts: z.boolean().optional(),
  maxDurationSeconds: z.number().int().min(0).max(7200).optional(),
});

const chatRequestSchema = z.object({
  message: z.object({
    messageId: z.string().min(1),
    chatId: z.string().min(1),
    content: z.string().min(1),
  }),
  optimizationMode: z.enum([
    'auto',
    'fast',
    'speed',
    'balanced',
    'quality',
    'deep',
  ]),
  sources: z.array(z.string()).optional(),
  mcpServerIds: z.array(z.string()).optional(),
  history: z.array(z.tuple([z.string(), z.string()])).optional(),
  files: z.array(z.string()).optional(),
  chatModel: modelRefSchema,
  embeddingModel: modelRefSchema,
  systemInstructions: z.string().nullable().optional(),
  piiScrub: z.boolean().optional(),
  reviewPlanFirst: z.boolean().optional(),
  disableTimeouts: z.boolean().optional(),
  maxDurationSeconds: z.number().int().min(0).max(7200).optional(),
  thinkingLevel: z.enum(['auto', 'off', 'low', 'medium', 'high']).optional(),
});

const webSearchRequestSchema = z.object({
  query: z.string().min(1),
  categories: z.array(z.string()).optional(),
  engines: z.array(z.string()).optional(),
  language: z.string().optional(),
  timeRange: z.enum(['day', 'week', 'month', 'year']).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

const ragSearchRequestSchema = z.object({
  query: z.string().min(1),
  collectionId: z.string().optional(),
  collectionSlug: z.string().optional(),
  collection: z.string().optional(),
  tags: z.array(z.string()).optional(),
  topK: z.number().int().min(1).max(50).optional(),
});

const ragStoreRequestSchema = z.object({
  kind: z.enum(['note', 'url', 'report']).optional(),
  id: z.string().optional(),
  collectionId: z.string().optional(),
  title: z.string().optional(),
  markdown: z.string().optional(),
  url: z.string().url().optional(),
  sourceUrl: z.string().url().optional(),
  query: z.string().optional(),
  citations: z.array(z.record(z.string(), z.unknown())).optional(),
  tags: z.union([z.array(z.string()), z.string()]).optional(),
  summary: z.string().optional(),
  refreshIntervalHours: z.number().int().min(1).nullable().optional(),
  bypassCache: z.boolean().optional(),
});

const ragCrawlRequestSchema = z.object({
  url: z.string().url(),
  collectionId: z.string().optional(),
  title: z.string().optional(),
  tags: z.array(z.string()).optional(),
});

const jobControlRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('approve_plan'),
    editedPlan: z
      .object({
        title: z.string(),
        steps: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            specialist: z
              .enum([
                'web_researcher',
                'academic_analyst',
                'kb_and_mcp',
                'fact_verifier',
              ])
              .optional(),
            status: z
              .enum(['pending', 'running', 'completed', 'skipped', 'failed'])
              .optional(),
            note: z.string().optional(),
          }),
        ),
      })
      .optional(),
  }),
  z.object({
    action: z.literal('cancel'),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('cancel_subagent'),
    subagentId: z.string().min(1),
    reason: z.string().optional(),
  }),
  z.object({
    action: z.literal('retry_subagent'),
    subagentId: z.string().min(1),
  }),
  z.object({
    action: z.literal('steer'),
    instruction: z.string().min(1).max(2000),
  }),
]);

const loginRequestSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
  tenantId: z.string().optional(),
});

const createApiKeySchema = z.object({
  name: z.string().min(1),
  scopes: z.array(z.string()).optional(),
  expiresAt: z.string().optional(),
  rateLimitRpm: z.number().int().positive().optional(),
});

const mcpServerCreateSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  enabled: z.boolean().optional(),
  authHeaderName: z.string().optional(),
  authHeader: z.string().optional(),
  allowedTools: z.array(z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const chatCompletionsRequestSchema = z.object({
  model: z.string().min(1),
  messages: z.array(
    z.object({
      role: z.enum(['system', 'user', 'assistant']),
      content: z.string(),
    }),
  ),
  stream: z.boolean().optional(),
});

const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});

const agUiRunRequestSchema = z.object({
  threadId: z.string().optional(),
  runId: z.string().optional(),
  messages: z.array(z.record(z.string(), z.unknown())).optional(),
  state: z.record(z.string(), z.unknown()).optional(),
  forwardedProps: z.record(z.string(), z.unknown()).optional(),
});

type Security = NonNullable<OpenApiRoute['security']>;

const SESSION: Security = [{ cookieAuth: [] }];

/** The preference keys of this service, beside core's. */
export const preferencesSchema = z.object({
  /** Free-form, as saved: `systemInstructions` and the like. */
  personalization: z.record(z.string(), z.unknown()),
  /** Personal on/off choice per global optional MCP server. */
  mcpDefaultServerIds: z.record(z.string(), z.boolean()),
});
const keyOrSession = (...scopes: string[]): Security => [
  { cookieAuth: [] },
  { bearerAuth: scopes },
];
/** Either scope is enough. */
const eitherScope = (a: string, b: string): Security => [
  ...keyOrSession(a),
  { bearerAuth: [b] },
];

const ERROR_DESCRIPTIONS: Record<number, string> = {
  400: 'Invalid request.',
  401: 'Unauthorized.',
  403: 'Forbidden.',
  404: 'Not found.',
  405: 'Method not allowed.',
  409: 'Conflict.',
  500: 'Internal error.',
  502: 'Upstream request failed.',
  503: 'Unavailable.',
};

interface Entry {
  summary: string;
  description?: string;
  security?: Security;
  body?: OpenApiRoute['requestBody'];
  /** Success status and what it returns. Default `200`. */
  status?: number;
  returns: string;
  /** Error statuses beyond the 401/403 that follow from `security`. */
  errors?: number[];
}

/** Core's preference entries, with error replies on core's error schema. */
function preferencesOpenApiRoutes(): OpenApiRoute[] {
  return buildPreferencesOpenApiRoutes({
    schema: preferencesSchema,
    security: [...SESSION],
  }).map((entry) => ({
    ...entry,
    responses: Object.fromEntries(
      Object.entries(entry.responses ?? {}).map(([status, reply]) => [
        status,
        Number(status) < 400 ? reply : { ...reply, schema: coreErrorSchema },
      ]),
    ),
  }));
}

/** One hand-written entry. Path parameters come from the `{name}` parts. */
function route(
  method: OpenApiRoute['method'],
  path: string,
  tag: string,
  entry: Entry,
): OpenApiRoute {
  const { summary, description, security, body, returns } = entry;
  const status = entry.status ?? 200;
  const errors = [...(security ? [401, 403] : []), ...(entry.errors ?? [])];
  const params = path.includes('{id}')
    ? idParamSchema
    : path.includes('{mode}')
      ? modeParamSchema
      : undefined;
  return {
    method,
    path,
    summary,
    tags: [tag],
    ...(description ? { description } : {}),
    ...(security ? { security } : {}),
    ...(params ? { params } : {}),
    ...(body ? { requestBody: body } : {}),
    responses: {
      [status]:
        status === 204 || status === 302
          ? { description: returns }
          : {
              description: returns,
              schema: status < 400 ? okObjectSchema : coreErrorSchema,
            },
      ...Object.fromEntries(
        errors.map((code) => [
          code,
          { description: ERROR_DESCRIPTIONS[code], schema: coreErrorSchema },
        ]),
      ),
    },
  };
}

/**
 * The routes this service answers itself. Core's routes come from core, see
 * `CORE_ROUTE_OPTIONS`.
 */
export const OPENAPI_ROUTES: readonly OpenApiRoute[] = [

  // Ops & Discovery
  route('get', '/api/openapi.json', 'ops', {
    summary: 'OpenAPI 3.1.0 specification',
    returns: 'OpenAPI document.',
  }),
  route('head', '/.well-known/oauth-protected-resource', 'ops', {
    summary: 'Protected resource metadata headers',
    returns: 'Metadata headers.',
    errors: [404],
  }),
  route('get', '/.well-known/agent-card.json', 'a2a', {
    summary: 'A2A Agent Card',
    returns: 'Agent card metadata.',
  }),
  route('get', '/.well-known/agent.json', 'a2a', {
    summary: 'A2A Agent Card (alternate address)',
    returns: 'Agent card metadata.',
  }),
  route('get', '/api/downloads/android', 'ops', {
    summary: 'Download the Android app',
    security: SESSION,
    returns: 'APK file.',
    errors: [404],
  }),
  route('head', '/api/downloads/android', 'ops', {
    summary: 'Check for the Android app',
    security: SESSION,
    returns: 'APK headers.',
    errors: [404],
  }),

  // Search & Chat
  route('post', '/api/search', 'search', {
    summary: 'Run AI research search',
    security: keyOrSession('search'),
    body: searchRequestSchema,
    returns: 'Synthesized search response or NDJSON stream.',
    errors: [400],
  }),
  route('get', '/api/web-search', 'search', {
    summary: 'Run raw web search from query parameters',
    security: keyOrSession('search'),
    returns: 'Search results.',
    errors: [400, 502],
  }),
  route('post', '/api/web-search', 'search', {
    summary: 'Run raw web search',
    security: keyOrSession('search'),
    body: webSearchRequestSchema,
    returns: 'Search results.',
    errors: [400, 502],
  }),
  route('post', '/api/chat', 'search', {
    summary: 'Run interactive chat turn',
    security: SESSION,
    body: chatRequestSchema,
    returns: 'Streaming chat response.',
    errors: [400, 500],
  }),
  route('get', '/api/chats', 'search', {
    summary: 'List chats',
    security: keyOrSession('search'),
    returns: 'Chat list.',
    errors: [500],
  }),
  route('get', '/api/chats/{id}', 'search', {
    summary: 'Get chat by id',
    security: keyOrSession('search'),
    returns: 'Chat details.',
    errors: [404, 500],
  }),
  route('delete', '/api/chats/{id}', 'search', {
    summary: 'Delete chat by id',
    security: keyOrSession('search'),
    returns: 'Chat deleted.',
    errors: [404, 500],
  }),
  route('post', '/api/reconnect/{id}', 'search', {
    summary: 'Reconnect to a running chat stream',
    security: SESSION,
    returns: 'Chat event stream.',
    errors: [404, 500],
  }),
  route('post', '/api/suggestions', 'search', {
    summary: 'Suggest follow-up questions',
    security: SESSION,
    returns: 'Suggestions.',
    errors: [500],
  }),
  route('post', '/api/images', 'search', {
    summary: 'Search images for a chat',
    security: SESSION,
    returns: 'Images.',
    errors: [500],
  }),
  route('post', '/api/videos', 'search', {
    summary: 'Search videos for a chat',
    security: SESSION,
    returns: 'Videos.',
    errors: [500],
  }),
  route('post', '/api/uploads', 'search', {
    summary: 'Upload files for a chat',
    security: SESSION,
    returns: 'Stored files.',
    errors: [400, 500],
  }),
  route('post', '/api/stt', 'search', {
    summary: 'Transcribe audio',
    security: keyOrSession('search'),
    returns: 'Transcript.',
    errors: [400, 409, 500, 503],
  }),
  route('post', '/api/tts', 'search', {
    summary: 'Synthesize speech',
    security: keyOrSession('search'),
    returns: 'Audio.',
    errors: [400, 409, 500, 503],
  }),
  ...preferencesOpenApiRoutes(),

  // Deep Research Jobs
  route('get', '/api/jobs/{id}', 'jobs', {
    summary: 'Get deep-research job status and result',
    security: SESSION,
    returns: 'Job snapshot.',
    errors: [404],
  }),
  route('get', '/api/jobs/{id}/stream', 'jobs', {
    summary: 'Stream deep-research job events (SSE)',
    security: keyOrSession('search'),
    returns: 'SSE event stream.',
    errors: [404],
  }),
  route('post', '/api/jobs/{id}/control', 'jobs', {
    summary: 'Control deep-research job',
    security: SESSION,
    body: jobControlRequestSchema,
    returns: 'Job control accepted.',
    errors: [400, 404, 409],
  }),

  // RAG
  route('post', '/api/rag/search', 'rag', {
    summary: 'Hybrid search over Research Knowledge Base',
    security: keyOrSession('rag:read'),
    body: ragSearchRequestSchema,
    returns: 'Matched chunks and scores.',
    errors: [400],
  }),
  route('get', '/api/rag/collections', 'rag', {
    summary: 'List accessible RAG collections',
    security: keyOrSession('rag:read'),
    returns: 'Collections list.',
  }),
  route('post', '/api/rag/collections', 'rag', {
    summary: 'Create a RAG collection',
    security: keyOrSession('rag:write'),
    status: 201,
    returns: 'Collection created.',
    errors: [400],
  }),
  route('patch', '/api/rag/collections/{id}', 'rag', {
    summary: 'Update a RAG collection',
    security: keyOrSession('rag:write'),
    returns: 'Collection updated.',
    errors: [400, 404],
  }),
  route('delete', '/api/rag/collections/{id}', 'rag', {
    summary: 'Delete a RAG collection',
    security: keyOrSession('rag:write'),
    returns: 'Collection deleted.',
    errors: [404],
  }),
  route('get', '/api/rag/documents', 'rag', {
    summary: 'List RAG documents',
    security: keyOrSession('rag:read'),
    returns: 'Documents list.',
  }),
  route('post', '/api/rag/documents', 'rag', {
    summary: 'Store a document in the Research Knowledge Base',
    security: keyOrSession('rag:write'),
    body: ragStoreRequestSchema,
    status: 201,
    returns: 'Document stored.',
    errors: [400],
  }),
  route('get', '/api/rag/documents/{id}', 'rag', {
    summary: 'Get RAG document by id',
    security: keyOrSession('rag:read'),
    returns: 'Document content and metadata.',
    errors: [404],
  }),
  route('delete', '/api/rag/documents/{id}', 'rag', {
    summary: 'Delete RAG document by id',
    security: keyOrSession('rag:write'),
    returns: 'Document deleted.',
    errors: [404],
  }),
  route('post', '/api/rag/documents/{id}/recrawl', 'rag', {
    summary: 'Crawl a stored URL document again',
    security: keyOrSession('rag:write', 'scrape'),
    returns: 'Document refreshed.',
    errors: [404],
  }),
  route('post', '/api/rag/crawl', 'rag', {
    summary: 'Crawl and ingest URL(s) into the Research Knowledge Base',
    security: keyOrSession('rag:write', 'scrape'),
    body: ragCrawlRequestSchema,
    status: 201,
    returns: 'URL crawled and stored.',
    errors: [400],
  }),

  // OpenAI-compatible API
  route('get', '/api/v1/models', 'openai', {
    summary: 'List OpenAI-compatible models',
    security: keyOrSession('openai'),
    returns: 'Model list.',
  }),
  route('post', '/api/v1/chat/completions', 'openai', {
    summary: 'OpenAI-compatible chat completions',
    security: keyOrSession('openai'),
    body: chatCompletionsRequestSchema,
    returns: 'Completion response or SSE stream.',
    errors: [400, 500, 503],
  }),

  // MCP / A2A / AG-UI (POST /api/mcp comes from core)
  route('get', '/api/mcp', 'mcp', {
    summary: 'MCP stream (not offered)',
    status: 405,
    returns: 'Method not allowed.',
  }),
  route('delete', '/api/mcp', 'mcp', {
    summary: 'MCP session end (not offered)',
    status: 405,
    returns: 'Method not allowed.',
  }),
  route('post', '/api/a2a', 'a2a', {
    summary: 'A2A JSON-RPC endpoint',
    security: eitherScope('a2a', 'search'),
    body: jsonRpcRequestSchema,
    returns: 'A2A JSON-RPC response.',
    errors: [400],
  }),
  route('get', '/api/ag-ui', 'ag-ui', {
    summary: 'AG-UI capability discovery',
    returns: 'Capabilities. A presented API key is checked.',
    errors: [401],
  }),
  route('post', '/api/ag-ui', 'ag-ui', {
    summary: 'AG-UI event stream endpoint',
    security: eitherScope('agui', 'search'),
    body: agUiRunRequestSchema,
    returns: 'AG-UI SSE event stream.',
    errors: [400],
  }),
  route('get', '/api/ag-ui/{mode}', 'ag-ui', {
    summary: 'AG-UI mode-specific capability discovery',
    returns: 'Capabilities. A presented API key is checked.',
    errors: [401, 404],
  }),
  route('post', '/api/ag-ui/{mode}', 'ag-ui', {
    summary: 'AG-UI mode-specific event stream endpoint',
    security: eitherScope('agui', 'search'),
    body: agUiRunRequestSchema,
    returns: 'AG-UI SSE event stream.',
    errors: [400, 404],
  }),

  // Auth & Keys (the rest of /api/auth comes from core)
  route('get', '/api/auth/session', 'auth', {
    summary: 'Get current auth session',
    returns: 'Session state.',
    errors: [401],
  }),
  route('post', '/api/auth/session', 'auth', {
    summary: 'Authenticate with local username and password',
    body: loginRequestSchema,
    returns: 'Authenticated session.',
    errors: [400, 401, 403],
  }),
  route('delete', '/api/auth/session', 'auth', {
    summary: 'End current auth session',
    status: 204,
    returns: 'Logged out.',
    errors: [403],
  }),
  route('post', '/api/auth/local', 'auth', {
    summary: 'Authenticate with local username and password',
    body: loginRequestSchema,
    returns: 'Authenticated session.',
    errors: [400, 401, 403],
  }),
  route('get', '/api/auth/local', 'auth', {
    summary: 'Not offered; sign in with POST',
    status: 405,
    returns: 'Method not allowed.',
  }),
  route('get', '/api/auth/logout', 'auth', {
    summary: 'Not offered; sign out with POST',
    status: 405,
    returns: 'Method not allowed.',
  }),
  route('delete', '/api/auth/logout', 'auth', {
    summary: 'Not offered; sign out with POST',
    status: 405,
    returns: 'Method not allowed.',
  }),
  route('get', '/api/auth/login', 'auth', {
    summary: 'Start OIDC sign-in',
    status: 302,
    returns: 'Redirect to the identity provider.',
    errors: [400, 500],
  }),
  route('get', '/api/auth/callback', 'auth', {
    summary: 'Finish OIDC sign-in',
    status: 302,
    returns: 'Redirect into the application.',
  }),
  route('get', '/api/auth/me', 'auth', {
    summary: 'Get current authenticated principal',
    returns: 'Current auth context.',
  }),
  route('get', '/api/keys', 'auth', {
    summary: 'List local API keys',
    security: SESSION,
    returns: 'API keys list.',
  }),
  route('post', '/api/keys', 'auth', {
    summary: 'Create local API key',
    security: SESSION,
    body: createApiKeySchema,
    status: 201,
    returns: 'API key created.',
    errors: [400],
  }),
  route('delete', '/api/keys/{id}', 'auth', {
    summary: 'Revoke local API key',
    security: SESSION,
    returns: 'API key revoked.',
    errors: [400, 404],
  }),

  // Admin & Config
  route('get', '/api/config', 'admin', {
    summary: 'Get runtime configuration',
    security: SESSION,
    returns: 'Configuration snapshot.',
    errors: [500],
  }),
  route('post', '/api/config', 'admin', {
    summary: 'Save runtime configuration',
    security: SESSION,
    returns: 'Saved.',
    errors: [400, 500],
  }),
  route('post', '/api/config/setup-complete', 'admin', {
    summary: 'Mark first-run setup as done',
    security: SESSION,
    returns: 'Saved.',
    errors: [500],
  }),
  route('get', '/api/providers', 'admin', {
    summary: 'List model providers',
    security: SESSION,
    returns: 'Providers.',
    errors: [500],
  }),
  route('post', '/api/providers', 'admin', {
    summary: 'Add a model provider',
    security: SESSION,
    returns: 'Provider added.',
    errors: [400, 500],
  }),
  route('patch', '/api/providers/{id}', 'admin', {
    summary: 'Update a model provider',
    security: SESSION,
    returns: 'Provider updated.',
    errors: [400, 500],
  }),
  route('delete', '/api/providers/{id}', 'admin', {
    summary: 'Remove a model provider',
    security: SESSION,
    returns: 'Provider removed.',
    errors: [400, 500],
  }),
  route('post', '/api/providers/{id}/models', 'admin', {
    summary: 'Add a model to a provider',
    security: SESSION,
    returns: 'Model added.',
    errors: [400, 500],
  }),
  route('delete', '/api/providers/{id}/models', 'admin', {
    summary: 'Remove a model from a provider',
    security: SESSION,
    returns: 'Model removed.',
    errors: [400, 500],
  }),
  route('get', '/api/mcp-servers', 'admin', {
    summary: 'List configured outbound MCP servers',
    security: keyOrSession('search'),
    returns: 'MCP servers list.',
  }),
  route('post', '/api/mcp-servers', 'admin', {
    summary: 'Register an outbound MCP server',
    security: keyOrSession('search'),
    body: mcpServerCreateSchema,
    status: 201,
    returns: 'MCP server created.',
    errors: [400],
  }),
  route('patch', '/api/mcp-servers/{id}', 'admin', {
    summary: 'Update an outbound MCP server',
    security: keyOrSession('search'),
    returns: 'MCP server updated.',
    errors: [400, 404],
  }),
  route('delete', '/api/mcp-servers/{id}', 'admin', {
    summary: 'Delete an outbound MCP server',
    security: keyOrSession('search'),
    returns: 'MCP server deleted.',
    errors: [404],
  }),
  route('post', '/api/mcp-servers/test', 'admin', {
    summary: 'Test an outbound MCP server',
    security: keyOrSession('search'),
    returns: 'Test result.',
    errors: [400, 404],
  }),
  route('get', '/api/admin/audit-logs', 'admin', {
    summary: 'Query tenant-scoped audit logs',
    security: SESSION,
    returns: 'Audit log entries.',
    errors: [500],
  }),
  route('get', '/api/admin/auth', 'admin', {
    summary: 'Get sign-in settings',
    security: SESSION,
    returns: 'Sign-in settings.',
  }),
  route('post', '/api/admin/auth', 'admin', {
    summary: 'Save sign-in settings',
    security: SESSION,
    returns: 'Saved.',
    errors: [500],
  }),
  route('post', '/api/admin/auth/test', 'admin', {
    summary: 'Test OIDC discovery',
    security: SESSION,
    returns: 'Test result.',
    errors: [400],
  }),
  route('get', '/api/admin/infra', 'admin', {
    summary: 'Get infrastructure settings',
    security: SESSION,
    returns: 'Infrastructure settings.',
  }),
  route('post', '/api/admin/infra', 'admin', {
    summary: 'Save infrastructure settings',
    security: SESSION,
    returns: 'Saved.',
  }),
  route('post', '/api/admin/infra/test', 'admin', {
    summary: 'Test infrastructure connections',
    security: SESSION,
    returns: 'Test result.',
  }),
  route('get', '/api/admin/mcp-servers', 'admin', {
    summary: 'List outbound MCP servers (admin)',
    security: SESSION,
    returns: 'MCP servers list.',
  }),
  route('post', '/api/admin/mcp-servers', 'admin', {
    summary: 'Register an outbound MCP server (admin)',
    security: SESSION,
    body: mcpServerCreateSchema,
    status: 201,
    returns: 'MCP server created.',
    errors: [400],
  }),
  route('patch', '/api/admin/mcp-servers/{id}', 'admin', {
    summary: 'Update an outbound MCP server (admin)',
    security: SESSION,
    returns: 'MCP server updated.',
    errors: [400],
  }),
  route('delete', '/api/admin/mcp-servers/{id}', 'admin', {
    summary: 'Delete an outbound MCP server (admin)',
    security: SESSION,
    returns: 'MCP server deleted.',
    errors: [400],
  }),
  route('post', '/api/admin/mcp-servers/test', 'admin', {
    summary: 'Test an outbound MCP server (admin)',
    security: SESSION,
    returns: 'Test result.',
    errors: [404, 500],
  }),
  ...buildModelRoleOpenApiRoutes(),
  route('get', '/api/admin/scraping', 'admin', {
    summary: 'Get scraping settings',
    security: SESSION,
    returns: 'Scraping settings.',
  }),
  route('post', '/api/admin/scraping', 'admin', {
    summary: 'Save scraping settings',
    security: SESSION,
    returns: 'Saved.',
    errors: [400],
  }),
  route('post', '/api/admin/scraping/test', 'admin', {
    summary: 'Test a scraper',
    security: SESSION,
    returns: 'Test result.',
    errors: [400, 500, 502],
  }),
];

/**
 * Which of core's routes exist here. Core adds every group it has unless told
 * otherwise. Left out: `session`, `apiKeys` (this service answers with other
 * fields), `oidc` and `audit` (other addresses or replies). An entry above wins
 * over core's for the same method and path, as for the local login.
 */
const CORE_ROUTE_OPTIONS: NonNullable<OpenApiDocumentOptions['coreRouteOptions']> = {
  include: {
    health: true,
    ready: true,
    capabilities: true,
    mcp: true,
    login: true,
    logout: true,
    localUsers: true,
    session: false,
    oidc: false,
    apiKeys: false,
    audit: false,
  },
  loginPath: '/api/auth/local',
};

function getOpenApiOptions(): OpenApiDocumentOptions {
  return {
    title: 'af-rsch',
    service: 'af-rsch',
    version: resolveVersion().version,
    description:
      'af-rsch API: AI research search, deep-research jobs, hybrid RAG knowledge base, MCP, A2A, AG-UI, and OpenAI-compatible endpoints.',
    servers: [{ url: resolvePublicBaseUrl() }],
    tags: [
      { name: 'ops', description: 'Operational probes, capabilities, OpenAPI, and RFC 9728 metadata.' },
      { name: 'search', description: 'AI research search, web search, and chat endpoints.' },
      { name: 'jobs', description: 'Durable async deep-research job status, streaming, and control.' },
      { name: 'rag', description: 'Research Knowledge Base search, ingestion, and document management.' },
      { name: 'openai', description: 'OpenAI-compatible models and chat completions.' },
      { name: 'mcp', description: 'Streamable HTTP MCP server endpoint.' },
      { name: 'a2a', description: 'Agent-to-Agent (A2A) discovery and JSON-RPC endpoints.' },
      { name: 'ag-ui', description: 'AG-UI streaming agent endpoints.' },
      { name: 'auth', description: 'Session, local/OIDC auth, and API key management.' },
      { name: 'admin', description: 'Administration, configuration, outbound MCP servers, and audit logs.' },
      { name: 'model-roles', description: 'Model role definitions, assignments, and connection tests.' },
      { name: 'Operations', description: 'Liveness and readiness probes.' },
      { name: 'Discovery', description: 'Runtime flags, scopes, MCP tools and config schema.' },
      { name: 'MCP', description: 'MCP endpoint and its protected resource metadata.' },
      { name: 'Auth', description: 'Login capabilities and logout.' },
      { name: 'Local Users', description: 'Local user management.' },
    ],
    components: {
      schemas: {
        ErrorResponse: zodToOpenApi(coreErrorSchema),
        SearchRequest: zodToOpenApi(searchRequestSchema),
        ChatRequest: zodToOpenApi(chatRequestSchema),
        WebSearchRequest: zodToOpenApi(webSearchRequestSchema),
        RagSearchRequest: zodToOpenApi(ragSearchRequestSchema),
        RagStoreRequest: zodToOpenApi(ragStoreRequestSchema),
      },
    },
    routes: OPENAPI_ROUTES,
    includeCoreRoutes: true,
    coreRouteOptions: CORE_ROUTE_OPTIONS,
  };
}

/**
 * Core writes its error schema out in every reply that uses it. Point those,
 * and ours, at the one in `components.schemas`.
 */
function referToErrorSchema(document: OpenApiDocument): OpenApiDocument {
  const inline = JSON.stringify(zodToOpenApi(coreErrorSchema));
  for (const item of Object.values(document.paths)) {
    for (const operation of Object.values(item)) {
      for (const response of Object.values(operation.responses)) {
        const media = response.content?.['application/json'];
        if (media && JSON.stringify(media.schema) === inline) {
          media.schema = { $ref: '#/components/schemas/ErrorResponse' };
        }
      }
    }
  }
  return document;
}

/** Builds the OpenAPI 3.1.0 document. */
export function openapiDocument(): OpenApiDocument {
  return referToErrorSchema(createOpenApiDocument(getOpenApiOptions()));
}

export function openapiHandler(): Response {
  return json(openapiDocument());
}

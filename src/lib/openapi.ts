import {
  createOpenApiDocument,
  createOpenApiHandler,
  zodToOpenApi,
  type OpenApiDocument,
  type OpenApiDocumentOptions,
  type OpenApiRoute,
} from '@agent-fabric/core/ops';
import { z } from 'zod';
import packageJson from '../../package.json';
import { resolvePublicBaseUrl } from './auth/config';

const idParamSchema = z.object({
  id: z.string().min(1),
});

const modeParamSchema = z.object({
  mode: z.string().min(1),
});

const errorResponseSchema = z.object({
  error: z.string(),
  message: z.string().optional(),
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

export const OPENAPI_ROUTES: readonly OpenApiRoute[] = [
  // Ops & Discovery
  {
    method: 'get',
    path: '/api/health',
    summary: 'Liveness probe',
    tags: ['ops'],
    responses: {
      200: { description: 'Service is alive.', schema: okObjectSchema },
    },
  },
  {
    method: 'get',
    path: '/api/ready',
    summary: 'Readiness probe',
    tags: ['ops'],
    responses: {
      200: { description: 'Database and dependencies are ready.', schema: okObjectSchema },
      503: { description: 'Service is not ready.', schema: errorResponseSchema },
    },
  },
  {
    method: 'get',
    path: '/api/capabilities',
    summary: 'Service capabilities',
    description: 'Returns runtime flags, scope catalog, MCP tools, and configuration schema.',
    tags: ['ops'],
    responses: {
      200: { description: 'Capabilities payload.', schema: okObjectSchema },
    },
  },
  {
    method: 'get',
    path: '/api/openapi.json',
    summary: 'OpenAPI 3.1.0 specification',
    tags: ['ops'],
    responses: {
      200: { description: 'OpenAPI document.', schema: okObjectSchema },
    },
  },
  {
    method: 'get',
    path: '/.well-known/oauth-protected-resource',
    summary: 'RFC 9728 OAuth 2.0 Protected Resource Metadata',
    tags: ['ops'],
    responses: {
      200: { description: 'Protected resource metadata.', schema: okObjectSchema },
    },
  },
  {
    method: 'get',
    path: '/.well-known/agent-card.json',
    summary: 'A2A Agent Card',
    tags: ['a2a'],
    responses: {
      200: { description: 'Agent card metadata.', schema: okObjectSchema },
    },
  },

  // Search & Chat
  {
    method: 'post',
    path: '/api/search',
    summary: 'Run AI research search',
    tags: ['search'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    requestBody: searchRequestSchema,
    responses: {
      200: { description: 'Synthesized search response or NDJSON stream.', schema: okObjectSchema },
      400: { description: 'Invalid request.', schema: errorResponseSchema },
      401: { description: 'Unauthorized.', schema: errorResponseSchema },
      403: { description: 'Forbidden.', schema: errorResponseSchema },
    },
  },
  {
    method: 'post',
    path: '/api/web-search',
    summary: 'Run raw web search',
    tags: ['search'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    requestBody: webSearchRequestSchema,
    responses: {
      200: { description: 'Search results.', schema: okObjectSchema },
      400: { description: 'Invalid request.', schema: errorResponseSchema },
      401: { description: 'Unauthorized.', schema: errorResponseSchema },
    },
  },
  {
    method: 'post',
    path: '/api/chat',
    summary: 'Run interactive chat turn',
    tags: ['search'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    requestBody: chatRequestSchema,
    responses: {
      200: { description: 'Streaming chat response.', schema: okObjectSchema },
      401: { description: 'Unauthorized.', schema: errorResponseSchema },
    },
  },
  {
    method: 'get',
    path: '/api/chats',
    summary: 'List chats',
    tags: ['search'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    responses: {
      200: { description: 'Chat list.', schema: okObjectSchema },
    },
  },
  {
    method: 'get',
    path: '/api/chats/{id}',
    summary: 'Get chat by id',
    tags: ['search'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    params: idParamSchema,
    responses: {
      200: { description: 'Chat details.', schema: okObjectSchema },
      404: { description: 'Not found.', schema: errorResponseSchema },
    },
  },
  {
    method: 'delete',
    path: '/api/chats/{id}',
    summary: 'Delete chat by id',
    tags: ['search'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    params: idParamSchema,
    responses: {
      200: { description: 'Chat deleted.', schema: okObjectSchema },
      404: { description: 'Not found.', schema: errorResponseSchema },
    },
  },

  // Deep Research Jobs
  {
    method: 'get',
    path: '/api/jobs/{id}',
    summary: 'Get deep-research job status and result',
    tags: ['jobs'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    params: idParamSchema,
    responses: {
      200: { description: 'Job snapshot.', schema: okObjectSchema },
      404: { description: 'Job not found.', schema: errorResponseSchema },
    },
  },
  {
    method: 'get',
    path: '/api/jobs/{id}/stream',
    summary: 'Stream deep-research job events (SSE)',
    tags: ['jobs'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    params: idParamSchema,
    responses: {
      200: { description: 'SSE event stream.', schema: okObjectSchema },
    },
  },
  {
    method: 'post',
    path: '/api/jobs/{id}/control',
    summary: 'Control deep-research job',
    tags: ['jobs'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    params: idParamSchema,
    requestBody: jobControlRequestSchema,
    responses: {
      200: { description: 'Job control accepted.', schema: okObjectSchema },
      404: { description: 'Job not found.', schema: errorResponseSchema },
    },
  },

  // RAG
  {
    method: 'post',
    path: '/api/rag/search',
    summary: 'Hybrid search over Research Knowledge Base',
    tags: ['rag'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['rag:read'] }],
    requestBody: ragSearchRequestSchema,
    responses: {
      200: { description: 'Matched chunks and scores.', schema: okObjectSchema },
    },
  },
  {
    method: 'get',
    path: '/api/rag/collections',
    summary: 'List accessible RAG collections',
    tags: ['rag'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['rag:read'] }],
    responses: {
      200: { description: 'Collections list.', schema: okObjectSchema },
    },
  },
  {
    method: 'get',
    path: '/api/rag/documents',
    summary: 'List RAG documents',
    tags: ['rag'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['rag:read'] }],
    responses: {
      200: { description: 'Documents list.', schema: okObjectSchema },
    },
  },
  {
    method: 'post',
    path: '/api/rag/documents',
    summary: 'Store a document in the Research Knowledge Base',
    tags: ['rag'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['rag:write'] }],
    requestBody: ragStoreRequestSchema,
    responses: {
      201: { description: 'Document stored.', schema: okObjectSchema },
    },
  },
  {
    method: 'get',
    path: '/api/rag/documents/{id}',
    summary: 'Get RAG document by id',
    tags: ['rag'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['rag:read'] }],
    params: idParamSchema,
    responses: {
      200: { description: 'Document content and metadata.', schema: okObjectSchema },
      404: { description: 'Document not found.', schema: errorResponseSchema },
    },
  },
  {
    method: 'delete',
    path: '/api/rag/documents/{id}',
    summary: 'Delete RAG document by id',
    tags: ['rag'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['rag:write'] }],
    params: idParamSchema,
    responses: {
      200: { description: 'Document deleted.', schema: okObjectSchema },
    },
  },
  {
    method: 'post',
    path: '/api/rag/crawl',
    summary: 'Crawl and ingest URL(s) into the Research Knowledge Base',
    tags: ['rag'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['rag:write'] }],
    requestBody: ragCrawlRequestSchema,
    responses: {
      201: { description: 'URL crawled and stored.', schema: okObjectSchema },
    },
  },

  // OpenAI-compatible API
  {
    method: 'get',
    path: '/api/v1/models',
    summary: 'List OpenAI-compatible models',
    tags: ['openai'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['openai'] }],
    responses: {
      200: { description: 'Model list.', schema: okObjectSchema },
    },
  },
  {
    method: 'post',
    path: '/api/v1/chat/completions',
    summary: 'OpenAI-compatible chat completions',
    tags: ['openai'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['openai'] }],
    requestBody: chatCompletionsRequestSchema,
    responses: {
      200: { description: 'Completion response or SSE stream.', schema: okObjectSchema },
    },
  },

  // MCP / A2A / AG-UI
  {
    method: 'post',
    path: '/api/mcp',
    summary: 'Streamable HTTP MCP endpoint',
    description: 'JSON-RPC 2.0 MCP endpoint exposing research, web-fetch, RAG, and deep-research tools plus SEP-2640 skills.',
    tags: ['mcp'],
    security: [{ bearerAuth: [] }],
    requestBody: jsonRpcRequestSchema,
    responses: {
      200: { description: 'JSON-RPC response or SSE stream.', schema: okObjectSchema },
      401: { description: 'Unauthorized.', schema: errorResponseSchema },
    },
  },
  {
    method: 'post',
    path: '/api/a2a',
    summary: 'A2A JSON-RPC endpoint',
    tags: ['a2a'],
    security: [{ bearerAuth: ['a2a'] }],
    requestBody: jsonRpcRequestSchema,
    responses: {
      200: { description: 'A2A JSON-RPC response.', schema: okObjectSchema },
      401: { description: 'Unauthorized.', schema: errorResponseSchema },
    },
  },
  {
    method: 'post',
    path: '/api/ag-ui',
    summary: 'AG-UI event stream endpoint',
    tags: ['ag-ui'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['agui'] }],
    requestBody: agUiRunRequestSchema,
    responses: {
      200: { description: 'AG-UI SSE event stream.', schema: okObjectSchema },
      401: { description: 'Unauthorized.', schema: errorResponseSchema },
    },
  },
  {
    method: 'post',
    path: '/api/ag-ui/{mode}',
    summary: 'AG-UI mode-specific event stream endpoint',
    tags: ['ag-ui'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['agui'] }],
    params: modeParamSchema,
    requestBody: agUiRunRequestSchema,
    responses: {
      200: { description: 'AG-UI SSE event stream.', schema: okObjectSchema },
      401: { description: 'Unauthorized.', schema: errorResponseSchema },
    },
  },

  // Auth & Keys
  {
    method: 'get',
    path: '/api/auth/session',
    summary: 'Get current auth session',
    tags: ['auth'],
    responses: {
      200: { description: 'Session state.', schema: okObjectSchema },
    },
  },
  {
    method: 'post',
    path: '/api/auth/local',
    summary: 'Authenticate with local username and password',
    tags: ['auth'],
    requestBody: loginRequestSchema,
    responses: {
      200: { description: 'Authenticated session.', schema: okObjectSchema },
      401: { description: 'Invalid credentials.', schema: errorResponseSchema },
    },
  },
  {
    method: 'post',
    path: '/api/auth/logout',
    summary: 'End current auth session',
    tags: ['auth'],
    security: [{ cookieAuth: [] }],
    responses: {
      204: { description: 'Logged out.' },
    },
  },
  {
    method: 'get',
    path: '/api/auth/me',
    summary: 'Get current authenticated principal',
    tags: ['auth'],
    security: [{ cookieAuth: [] }, { bearerAuth: [] }],
    responses: {
      200: { description: 'Current user/actor.', schema: okObjectSchema },
      401: { description: 'Unauthorized.', schema: errorResponseSchema },
    },
  },
  {
    method: 'get',
    path: '/api/keys',
    summary: 'List local API keys',
    tags: ['auth'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['admin'] }],
    responses: {
      200: { description: 'API keys list.', schema: okObjectSchema },
    },
  },
  {
    method: 'post',
    path: '/api/keys',
    summary: 'Create local API key',
    tags: ['auth'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['admin'] }],
    requestBody: createApiKeySchema,
    responses: {
      201: { description: 'API key created.', schema: okObjectSchema },
    },
  },
  {
    method: 'delete',
    path: '/api/keys/{id}',
    summary: 'Revoke local API key',
    tags: ['auth'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['admin'] }],
    params: idParamSchema,
    responses: {
      200: { description: 'API key revoked.', schema: okObjectSchema },
    },
  },

  // Admin & Config
  {
    method: 'get',
    path: '/api/config',
    summary: 'Get runtime configuration',
    tags: ['admin'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['admin'] }],
    responses: {
      200: { description: 'Configuration snapshot.', schema: okObjectSchema },
    },
  },
  {
    method: 'get',
    path: '/api/mcp-servers',
    summary: 'List configured outbound MCP servers',
    tags: ['admin'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    responses: {
      200: { description: 'MCP servers list.', schema: okObjectSchema },
    },
  },
  {
    method: 'post',
    path: '/api/mcp-servers',
    summary: 'Register an outbound MCP server',
    tags: ['admin'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['search'] }],
    requestBody: mcpServerCreateSchema,
    responses: {
      201: { description: 'MCP server created.', schema: okObjectSchema },
      400: { description: 'Invalid or unsafe server URL.', schema: errorResponseSchema },
    },
  },
  {
    method: 'get',
    path: '/api/admin/audit-logs',
    summary: 'Query tenant-scoped audit logs',
    tags: ['admin'],
    security: [{ cookieAuth: [] }, { bearerAuth: ['admin'] }],
    responses: {
      200: { description: 'Audit log entries.', schema: okObjectSchema },
    },
  },
];

export function getOpenApiOptions(): OpenApiDocumentOptions {
  return {
    title: 'af-rsch',
    service: 'af-rsch',
    version: packageJson.version,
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
    ],
    components: {
      schemas: {
        ErrorResponse: zodToOpenApi(errorResponseSchema),
        SearchRequest: zodToOpenApi(searchRequestSchema),
        ChatRequest: zodToOpenApi(chatRequestSchema),
        WebSearchRequest: zodToOpenApi(webSearchRequestSchema),
        RagSearchRequest: zodToOpenApi(ragSearchRequestSchema),
        RagStoreRequest: zodToOpenApi(ragStoreRequestSchema),
      },
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'af_live_*',
          description: 'Active af-rsch or central af-keys bearer key.',
        },
        cookieAuth: {
          type: 'apiKey',
          in: 'cookie',
          name: 'af_rsch_session',
          description: 'Authenticated session cookie (OIDC or local login). Mutations are CSRF-guarded.',
        },
      },
    },
    routes: OPENAPI_ROUTES,
  };
}

/** Builds the OpenAPI 3.1.0 document. */
export function openapiDocument(): OpenApiDocument {
  return createOpenApiDocument(getOpenApiOptions());
}

export function openapiHandler(): Response {
  return createOpenApiHandler(getOpenApiOptions())();
}

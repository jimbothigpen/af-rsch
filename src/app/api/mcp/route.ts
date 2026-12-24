import {
createMcpHandler,
createSkillProvider,
DEFAULT_MAX_OUTPUT_CHARS,
formatBearerWwwAuthenticate,
resolveOAuthAuthorizationServer,
type McpAuthContext,
type McpHandler,
type ProtectedResourceMetadataOptions,
type SkillDefinition,
} from '@agent-fabric/core/mcp';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import packageJson from '../../../../package.json';
import {
authenticateApiKey,
hasScopes,
type ApiKeyAuthResult,
type ApiKeyScope,
} from '@/lib/auth/apiKeys';
import type { RagActor } from '@/lib/rag/types';
import {
createAfRschMcpTools,
currentMcpToolName,
MCP_TOOL_PREFIX,
MCP_TOOL_SCOPES,
} from '@/lib/mcp/server';
import { writeAuditLog } from '@/lib/audit/logger';
import { parseJsonBody } from '@/lib/utils/parseJsonBody';

export const dynamic = 'force-dynamic';

const SKILLS: SkillDefinition[] = [
{
name: 'af-rsch-search',
description:
'Run AI web, academic, discussions, and research-KB searches returning a synthesized answer with citations.',
scopes: ['search'],
body: [
'---',
'name: af-rsch-search',
'description: Run AI web, academic, discussions, and research-KB searches returning a synthesized answer with citations.',
'---',
'',
'# af-rsch-search',
'',
'Use `rsch_research_search` for synthesized answers with citations and',
'`rsch_web_search` for a raw Google-style result list.',
'',
'- `rsch_research_search`: pass `query`; optionally `sources`, `mode`, and',
'  `saveToCollection` (requires the `rag:write` scope).',
'- `rsch_web_search`: pass `query`; tune `limit`, `categories`, `timeRange`.',
'- `rsch_web_fetch`: extract clean Markdown/PDF text from up to 3 URLs.',
].join('\n'),
},
{
name: 'af-rsch-rag',
description:
'Search, store, ingest, list, fetch, and delete documents in the af-rsch Research Knowledge Base.',
scopes: ['rag:read'],
body: [
'---',
'name: af-rsch-rag',
'description: Search, store, ingest, list, fetch, and delete documents in the af-rsch Research Knowledge Base.',
'---',
'',
'# af-rsch-rag',
'',
'The Research KB tools operate over hybrid vector + lexical + reranked search.',
'',
'- `rsch_rag_search`: hybrid search over the KB.',
'- `rsch_rag_store`: upsert a Markdown document.',
'- `rsch_rag_ingest_url`: crawl and index a URL with optional auto-refresh.',
'- `rsch_rag_list_collections`: list accessible collections.',
'- `rsch_rag_get_document`: fetch a full document by id.',
'- `rsch_rag_delete_document`: delete a document by id.',
'- `rsch_rag_create_collection`: create a collection; pass `name`, `slug`, and `visibility` (requires `rag:write`).',
].join('\n'),
},
{
name: 'rag-corpus-ingest',
description:
'Ingest a bulk corpus of URLs or Markdown documents into a RAG collection and verify indexing.',
scopes: ['rag:write'],
body: [
'---',
'name: rag-corpus-ingest',
'description: Ingest a bulk corpus of URLs or Markdown documents into a RAG collection and verify indexing.',
'---',
'',
'# rag-corpus-ingest',
'',
'Bulk-ingest a corpus into one RAG collection, then verify indexing.',
'',
'1) Ensure the target collection exists: `rsch_rag_list_collections` (requires `rag:read`), then `rsch_rag_create_collection` with `name`, `slug`, and `visibility` if missing (requires `rag:write`).',
'2) Ingest with `rsch_rag_ingest_url` (requires `scrape` and `rag:write`) for pages, or `rsch_rag_store` for Markdown documents; pass an `idempotencyKey` on `rsch_rag_store` so retries are safe.',
'3) Verify with `rsch_rag_search` (`query`, optional `collection`, `tags`, `topK`) and `rsch_rag_get_document` (`id`, paged `offsetChars`/`maxChars`) that documents are indexed.',
].join('\n'),
},
{
name: 'af-rsch-deep-research',
description:
'Start, poll, fetch, and cancel durable async deep-research jobs with subagent traces.',
scopes: ['search'],
body: [
'---',
'name: af-rsch-deep-research',
'description: Start, poll, fetch, and cancel durable async deep-research jobs with subagent traces.',
'---',
'',
'# af-rsch-deep-research',
'',
'Deep research runs asynchronously. Start a job, then poll or fetch its result.',
'',
'- `rsch_research_start`: start a job; returns a `jobId` immediately.',
'- `rsch_research_status`: poll durable status, plan, and subagent states.',
'- `rsch_research_result`: fetch the final report, digest, and citations.',
'- `rsch_research_cancel`: cancel an active job and abort its subagents.',
].join('\n'),
},
];

type AuthState = {
context: McpAuthContext;
actor: RagActor;
};

const authCache = new WeakMap<Request, AuthState>();

// Only central-key denials flagged fromIntrospection are forwarded with their
// status: 503 and 429 (with Retry-After), and 403 for kill-switch or disabled
// identity. Every other auth failure, including the local per-key rate limit,
// keeps the 401 challenge.
type IntrospectionAuthFailure = Extract<ApiKeyAuthResult, { ok: false }>;
const authIntrospectionFailures = new WeakMap<Request, IntrospectionAuthFailure>();

function introspectionAuthFailureResponse(req: Request): Response | null {
const failure = authIntrospectionFailures.get(req);
if (!failure) return null;
return Response.json(
{
error:
failure.status === 503
? 'auth_unavailable'
: failure.status === 403
? 'api_key_disabled'
: 'rate_limited',
message: failure.error,
},
{
status: failure.status,
headers: {
...failure.headers,
'cache-control': 'no-store',
},
},
);
}

async function resolveAuth(req: Request): Promise<AuthState | null> {
const cached = authCache.get(req);
if (cached) return cached;

const auth = await authenticateApiKey(req);
if (!auth.ok) {
if (auth.fromIntrospection) authIntrospectionFailures.set(req, auth);
return null;
}

const context: McpAuthContext = {
subject: auth.actor.userId ?? auth.apiKey.id,
scopes: auth.apiKey.scopes,
authMethod: auth.authMethod ?? 'api_key',
tenantId: normalizeTenantId(auth.actor.tenantId),
};
const state: AuthState = { context, actor: auth.actor };
authCache.set(req, state);
return state;
}

function resolveProtectedResourceMetadata(): ProtectedResourceMetadataOptions | undefined {
const authorizationServer = resolveOAuthAuthorizationServer();
if (!authorizationServer) return undefined;
const publicBase = (
process.env.PUBLIC_URL?.trim() ||
process.env.AF_RSCH_PUBLIC_URL?.trim() ||
''
).replace(/\/+$/, '');
return {
authorizationServer,
...(publicBase ? { resource: `${publicBase}/api/mcp` } : {}),
resourceName: 'af-rsch MCP',
};
}

function unauthorized(req: Request): Response {
const metadata = resolveProtectedResourceMetadata();
return new Response(
JSON.stringify({
error: 'unauthorized',
message: 'Missing or invalid bearer token',
}),
{
status: 401,
headers: {
'www-authenticate': formatBearerWwwAuthenticate(metadata, req),
'content-type': 'application/json; charset=utf-8',
'cache-control': 'no-store',
},
},
);
}

function methodNotAllowed(): Response {
return new Response(
JSON.stringify({
error: 'method_not_allowed',
message: 'Only POST is supported on the MCP endpoint.',
}),
{
status: 405,
headers: {
allow: 'POST',
'content-type': 'application/json; charset=utf-8',
'cache-control': 'no-store',
},
},
);
}

type ParsedCall = {
missing: ApiKeyScope | null;
fullReport: boolean;
};

async function inspectCalls(req: Request, scopes: readonly string[]): Promise<ParsedCall> {
let parsed: unknown;
try {
parsed = await req.clone().json();
} catch {
return { missing: null, fullReport: false };
}
const calls = Array.isArray(parsed) ? parsed : [parsed];
let missing: ApiKeyScope | null = null;
let fullReport = false;
for (const rpc of calls as Array<Record<string, any>>) {
if (rpc?.method !== 'tools/call') continue;
// Calls may still use a former name; gate them like the current one.
const toolName = currentMcpToolName(String(rpc?.params?.name || ''));
if (toolName === 'rsch_research_result') {
const fmt = rpc?.params?.arguments?.format;
const legacy = rpc?.params?.arguments?.responseFormat;
if (fmt === 'full' || (fmt === undefined && legacy === 'full')) {
fullReport = true;
}
}
const required = MCP_TOOL_SCOPES[toolName];
if (!required || required.length === 0) continue;
const extra: ApiKeyScope[] =
toolName === 'rsch_research_search' &&
rpc?.params?.arguments?.saveToCollection
? ['rag:write']
: [];
const check = hasScopes(scopes as ApiKeyScope[], [...required, ...extra]);
if (!check.ok && !missing) missing = check.missing;
}
return { missing, fullReport };
}

let skillsPromise: ReturnType<typeof createSkillProvider> | null = null;
function getSkills() {
if (!skillsPromise) {
skillsPromise = createSkillProvider({ skills: SKILLS });
}
return skillsPromise;
}

// Deep-research "full" reports legitimately exceed the 24k default budget; the
// complete-report path gets a larger deterministic bound instead of truncating.
const FULL_REPORT_MAX_OUTPUT_CHARS = 200_000;

async function buildHandler(
actor: RagActor,
maxOutputChars: number,
authMethod?: string,
): Promise<McpHandler> {
const skills = await getSkills();
const protectedResourceMetadata = resolveProtectedResourceMetadata();
return createMcpHandler({
name: 'af-rsch',
version: packageJson.version,
authenticate: async (req) => (await resolveAuth(req))?.context ?? null,
tools: createAfRschMcpTools({ actor, authMethod }),
toolPrefix: MCP_TOOL_PREFIX,
skills,
maxOutputChars,
protectedResourceMetadata,
onAudit: (event) => {
void writeAuditLog({
actor: event.subject ?? null,
authMethod: event.authMethod ?? null,
resourceType: `mcp:${event.tool}`,
action: event.ok ? 'call' : 'error',
summary: `MCP tool ${event.tool} ${event.ok ? 'succeeded' : 'failed'}`,
detail: {
tool: event.tool,
scopes: event.scopes,
durationMs: event.durationMs,
outputChars: event.outputChars,
truncated: event.truncated,
error: event.error,
},
tenantId: event.tenantId,
});
},
});
}

export async function POST(req: Request): Promise<Response> {
const state = await resolveAuth(req);
if (!state) return introspectionAuthFailureResponse(req) ?? unauthorized(req);

const parsedBody = await parseJsonBody<unknown>(req.clone());
if (!parsedBody.ok) return parsedBody.response;

const { missing, fullReport } = await inspectCalls(
req,
state.context.scopes,
);
if (missing) {
return Response.json(
{ error: `missing scope: ${missing}` },
{ status: 403 },
);
}

try {
const handler = await buildHandler(
state.actor,
fullReport ? FULL_REPORT_MAX_OUTPUT_CHARS : DEFAULT_MAX_OUTPUT_CHARS,
state.context.authMethod,
);
return await handler(req);
} catch (err) {
return Response.json(
{
error: 'mcp_error',
message: err instanceof Error ? err.message : 'MCP request failed',
},
{ status: 500 },
);
}
}

export async function GET(): Promise<Response> {
return methodNotAllowed();
}

export async function DELETE(): Promise<Response> {
return methodNotAllowed();
}
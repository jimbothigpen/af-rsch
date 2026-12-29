import {
createMcpHandler,
createScopeMatcher,
createSkillProvider,
DEFAULT_MAX_OUTPUT_CHARS,
resolveOAuthAuthorizationServer,
type McpAuthRejection,
type McpHandler,
type ProtectedResourceMetadataOptions,
type SkillDefinition,
} from '@agent-fabric/core/mcp';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { auditContract } from '@agent-fabric/core/contract';
import { apiError, resolveVersion } from '@agent-fabric/core/ops';
import {
authenticateApiKey,
type ApiKeyAuthResult,
} from '@/lib/auth/apiKeys';
import { getEnvOrFile } from '@/lib/config/env';
import type { RagActor } from '@/lib/rag/types';
import {
createAfRschMcpTools,
MCP_TOOL_PREFIX,
} from '@/lib/mcp/server';
import { writeAuditLog } from '@/lib/audit/logger';

export const dynamic = 'force-dynamic';

const SKILLS: SkillDefinition[] = [
{
name: 'af-rsch-search',
description:
'Run AI web, academic, discussions, and research-KB searches returning a synthesized answer with citations.',
scopes: ['rsch:search:read'],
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
'  `saveToCollection` (requires the `rsch:rag:write` scope).',
'- `rsch_web_search`: pass `query`; tune `limit`, `categories`, `timeRange`.',
'- `rsch_web_fetch`: extract clean Markdown/PDF text from up to 3 URLs.',
].join('\n'),
},
{
name: 'af-rsch-rag',
description:
'Search, store, ingest, list, fetch, and delete documents in the af-rsch Research Knowledge Base.',
scopes: ['rsch:rag:read'],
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
'- `rsch_rag_create_collection`: create a collection; pass `name`, `slug`, and `visibility` (requires `rsch:rag:write`).',
].join('\n'),
},
{
name: 'rag-corpus-ingest',
description:
'Ingest a bulk corpus of URLs or Markdown documents into a RAG collection and verify indexing.',
scopes: ['rsch:rag:write'],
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
'1) Ensure the target collection exists: `rsch_rag_list_collections` (requires `rsch:rag:read`), then `rsch_rag_create_collection` with `name`, `slug`, and `visibility` if missing (requires `rsch:rag:write`).',
'2) Ingest with `rsch_rag_ingest_url` (requires `rsch:search:read` and `rsch:rag:write`) for pages, or `rsch_rag_store` for Markdown documents; pass an `idempotencyKey` on `rsch_rag_store` so retries are safe.',
'3) Verify with `rsch_rag_search` (`query`, optional `collection`, `tags`, `topK`) and `rsch_rag_get_document` (`id`, paged `offsetChars`/`maxChars`) that documents are indexed.',
].join('\n'),
},
{
name: 'af-rsch-deep-research',
description:
'Start, poll, fetch, and cancel durable async deep-research jobs with subagent traces.',
scopes: ['rsch:search:read'],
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

// Only central-key denials flagged fromIntrospection are forwarded with their
// status: 503 and 429 (with Retry-After), and 403 for kill-switch or disabled
// identity. Every other auth failure, including the local per-key rate limit,
// returns null so core answers with the 401 Bearer challenge.
type IntrospectionAuthFailure = Extract<ApiKeyAuthResult, { ok: false }>;

function toAuthRejection(failure: IntrospectionAuthFailure): McpAuthRejection {
const retryAfterRaw = failure.headers?.['Retry-After'];
const retryAfter =
retryAfterRaw !== undefined ? Number(retryAfterRaw) : undefined;
return {
reject: {
status: failure.status,
code:
failure.status === 503
? 'auth_unavailable'
: failure.status === 403
? 'api_key_disabled'
: 'rate_limited',
message: failure.error,
...(retryAfter !== undefined && Number.isFinite(retryAfter)
? { retryAfter }
: {}),
},
};
}

function resolveProtectedResourceMetadata(): ProtectedResourceMetadataOptions | undefined {
const authorizationServer = resolveOAuthAuthorizationServer();
if (!authorizationServer) return undefined;
const publicBase = (
getEnvOrFile('PUBLIC_URL', '')?.trim() ||
''
).replace(/\/+$/, '');
return {
authorizationServer,
...(publicBase ? { resource: `${publicBase}/api/mcp` } : {}),
resourceName: 'af-rsch MCP',
};
}

async function isFullReportRequest(req: Request): Promise<boolean> {
let parsed: unknown;
try {
parsed = await req.clone().json();
} catch {
return false;
}
const calls = Array.isArray(parsed) ? parsed : [parsed];
for (const rpc of calls as Array<{
      method?: unknown;
      params?: {
        name?: unknown;
        arguments?: { format?: unknown; responseFormat?: unknown };
      };
    }>) {
if (rpc?.method !== 'tools/call') continue;
if (String(rpc?.params?.name || '') !== 'rsch_research_result') continue;
const fmt = rpc?.params?.arguments?.format;
const legacy = rpc?.params?.arguments?.responseFormat;
if (fmt === 'full' || (fmt === undefined && legacy === 'full')) {
return true;
}
}
return false;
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

async function buildHandler(maxOutputChars: number): Promise<McpHandler> {
const skills = await getSkills();
const protectedResourceMetadata = resolveProtectedResourceMetadata();
let authState: { actor: RagActor; authMethod?: string } | null = null;
return createMcpHandler({
name: 'af-rsch',
version: resolveVersion().version,
authenticate: async (req) => {
const auth = await authenticateApiKey(req);
if (!auth.ok) {
return auth.fromIntrospection ? toAuthRejection(auth) : null;
}
const authMethod = auth.authMethod ?? 'api_key';
authState = { actor: auth.actor, authMethod };
return {
subject: auth.actor.userId ?? auth.apiKey.id,
scopes: auth.apiKey.scopes,
authMethod,
tenantId: normalizeTenantId(auth.actor.tenantId),
keyId: auth.apiKey.id,
};
},
tools: createAfRschMcpTools({
actor: () => authState!.actor,
authMethod: () => authState?.authMethod,
}),
toolPrefix: MCP_TOOL_PREFIX,
skills,
maxOutputChars,
errorForm: 'contract',
scopeMatcher: createScopeMatcher({ service: 'rsch' }),
protectedResourceMetadata,
onAudit: (event) => {
void writeAuditLog({
actor: event.subject ?? null,
authMethod: event.authMethod ?? null,
resourceType: `mcp:${event.tool}`,
action: auditContract.mcpToolAction,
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
const fullReport = await isFullReportRequest(req);
try {
const handler = await buildHandler(
fullReport ? FULL_REPORT_MAX_OUTPUT_CHARS : DEFAULT_MAX_OUTPUT_CHARS,
);
return await handler(req);
} catch {
return apiError(500, 'mcp_error', 'MCP request failed');
}
}

export function GET(): Promise<Response>;
export function GET(req: Request): Promise<Response>;
export async function GET(req?: Request): Promise<Response> {
const handler = await buildHandler(DEFAULT_MAX_OUTPUT_CHARS);
return await handler(
req ?? new Request('http://localhost/api/mcp', { method: 'GET' }),
);
}

export function DELETE(): Promise<Response>;
export function DELETE(req: Request): Promise<Response>;
export async function DELETE(req?: Request): Promise<Response> {
const handler = await buildHandler(DEFAULT_MAX_OUTPUT_CHARS);
return await handler(
req ?? new Request('http://localhost/api/mcp', { method: 'DELETE' }),
);
}
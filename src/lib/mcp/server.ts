import crypto from 'node:crypto';
import { z } from 'zod';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { getEnvOrFile } from '@agent-fabric/core/config';
import {
  compactJson,
  DEFAULT_MAX_OUTPUT_CHARS,
  MIN_OUTPUT_BUDGET_CHARS,
  type McpToolDefinition,
} from '@agent-fabric/core/mcp';
import { PublicError } from '@agent-fabric/core/ops';
import { hasScopes, type ApiKeyScope } from '@/lib/auth/apiKeys';
import { errorFields, logger, scrapeErrorDetail } from '@/lib/logger';
import type { RagActor } from '@/lib/rag/types';
import {
createCollection,
deleteAccessibleDocument,
getAccessibleDocument,
getActorOwnerSubject,
ingestUrl,
listAccessibleCollections,
searchRag,
upsertNote,
} from '@/lib/rag/service';
import Scraper from '@/lib/scraper';
import type { ScraperBackend } from '@/lib/scraper';
import {
executeSearch,
resolveDefaultModels,
} from '@/lib/search/executeSearch';
import { runWebLookup } from '@/lib/search/webLookup';
import {
dispatchJobControl,
getResearchJobSnapshot,
startAsyncResearchJob,
} from '@/lib/agents/deep';
import dbRepo from '@/lib/db/repository';
import { logAuditEvent } from '@/lib/audit/logger';
import {
fallbackAgenticDigest,
generateAgenticDigest,
} from '@/lib/agents/search/digest';
import { extractExcerpts, MAX_LINKS, type Excerpt } from '@/lib/mcp/excerpts';

/** Every MCP tool name starts with `<prefix>_`; enforced by the core handler. */
export const MCP_TOOL_PREFIX = 'rsch';

export type McpBaseContext = {
actor: RagActor | (() => RagActor);
authMethod?: string | (() => string | undefined);
maxOutputChars?: number | (() => number | undefined);
};

function resolveOutputBudgetChars(base: McpBaseContext): number {
const rawFromBase =
typeof base.maxOutputChars === 'function'
? base.maxOutputChars()
: base.maxOutputChars;
if (
typeof rawFromBase === 'number' &&
Number.isInteger(rawFromBase) &&
rawFromBase >= MIN_OUTPUT_BUDGET_CHARS
) {
return rawFromBase;
}
const envRaw = getEnvOrFile('MCP_MAX_OUTPUT_CHARS')?.trim();
if (envRaw) {
const parsed = Number(envRaw);
if (Number.isInteger(parsed) && parsed >= MIN_OUTPUT_BUDGET_CHARS) {
return parsed;
}
}
return DEFAULT_MAX_OUTPUT_CHARS;
}

/** Binary-searches the largest page end offset whose serialized JSON fits within `budgetChars`. */
function fitDocumentPage<T>(
buildPayload: (endChars: number) => T,
offsetChars: number,
requestedEndChars: number,
budgetChars: number,
): T {
if (requestedEndChars <= offsetChars) {
return buildPayload(offsetChars);
}
const fullPage = buildPayload(requestedEndChars);
if (compactJson(fullPage).length <= budgetChars) {
return fullPage;
}
let low = offsetChars;
let high = requestedEndChars - 1;
while (low < high) {
const mid = Math.ceil((low + high) / 2);
if (compactJson(buildPayload(mid)).length <= budgetChars) {
low = mid;
} else {
high = mid - 1;
}
}
return buildPayload(low);
}

export type ScrapeToolResult = {
url: string;
title: string;
backend: ScraperBackend | 'blocked' | 'error';
cached: boolean;
markdown: string;
error?: string;
excerpts?: Excerpt[];
links?: string[];
metadata?: Record<string, unknown>;
};

function compactCitations(sources: { title?: string; url?: string }[]) {
return (sources || [])
.filter((s) => s?.url)
.map((s) => ({
title: String(s.title || '').slice(0, 160),
url: String(s.url),
}));
}

const deepDigestInFlight = new Map<string, Promise<string | null>>();

async function ensureDeepJobDigest(
jobId: string,
query: string,
report: string,
sources: { title?: string; url?: string }[],
): Promise<string | null> {
const existing = deepDigestInFlight.get(jobId);
if (existing) return existing;
const pending = (async () => {
try {
const job = await dbRepo.getResearchJob(jobId);
if (job?.agenticDigest) return job.agenticDigest;
const { llm } = await resolveDefaultModels();
const digest = await generateAgenticDigest({
query,
humanAnswer: report,
sources: (sources || []).map((s) => ({
content: '',
metadata: { title: s.title ?? '', url: s.url ?? '' },
})),
llm,
});
await dbRepo
.updateResearchJobAgenticDigest(jobId, digest)
.catch(() => {});
return digest;
} catch {
logger.warn('On-demand digest generation failed; using fallback');
return null;
}
})().finally(() => deepDigestInFlight.delete(jobId));
deepDigestInFlight.set(jobId, pending);
return pending;
}

function resolveActor(base: McpBaseContext): RagActor {
return typeof base.actor === 'function' ? base.actor() : base.actor;
}

function withTenant(
base: McpBaseContext,
context?: { tenantId?: string },
): RagActor {
const actor = resolveActor(base);
return {
...actor,
tenantId: normalizeTenantId(context?.tenantId ?? actor.tenantId),
};
}

function auditFor(base: McpBaseContext, actor: RagActor) {
const explicitAuthMethod =
typeof base.authMethod === 'function' ? base.authMethod() : base.authMethod;
const authMethod =
explicitAuthMethod ??
(actor.oidcEnabled ? 'oidc_session' : 'local');
return (
action: string,
resource: string,
summary: string,
outcome: 'success' | 'failure',
) =>
logAuditEvent({
actor: actor.userId,
authMethod,
resource,
action,
summary,
outcome,
tenantId: actor.tenantId,
});
}

// Refusals the service layer throws as plain errors. core shows a caller only
// the text of a PublicError; every other error is answered "Internal error".
const REFUSALS: ReadonlyArray<[RegExp, number, string]> = [
  [/^Forbidden\b/, 403, 'forbidden'],
  [/^(Collection|Document) not found\b/, 404, 'not_found'],
  [
    /^(Collection name|Note title|Note markdown|Report markdown content) is required$/,
    400,
    'invalid_request',
  ],
  [
    /^(Invalid URL format\.|Disallowed URL protocol |Missing URL hostname\.|Private or internal destination |Private or reserved IP |Hostname "[^"]*" resolves to private|Could not resolve hostname |DNS lookup failed for )/,
    400,
    'url_not_allowed',
  ],
  [/^Scraped page contained no text$/, 400, 'no_text'],
];

function asRefusal(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const match = REFUSALS.find(([pattern]) => pattern.test(err.message));
  return match ? new PublicError(match[1], match[2], err.message) : err;
}

function jobNotFound(jobId: string): PublicError {
  return new PublicError(404, 'not_found', `job not found: ${jobId}`);
}

type ToolFactory = (base: McpBaseContext) => McpToolDefinition;

function defineTool<Schema extends z.ZodObject<z.ZodRawShape>>(
definition: McpToolDefinition<Schema>,
): McpToolDefinition {
return definition as unknown as McpToolDefinition;
}

const toolFactories: Record<string, ToolFactory> = {
rsch_research_search: (base) =>
defineTool({
name: 'rsch_research_search',
description:
'Answer a question from the web with citations. For our stored documents use rsch_rag_search.',
annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
scopes: ['rsch:search:read'],
inputSchema: z
.object({
query: z.string().min(1).describe('Search query'),
sources: z
.array(z.enum(['web', 'academic', 'discussions', 'research_kb']))
.optional()
.default(['web'])
.describe('Sources; default ["web"]'),
mode: z
.enum(['fast', 'speed', 'balanced', 'quality', 'deep'])
.optional()
.default('balanced')
.describe(
'Effort tier (fast|balanced|quality|deep; "speed" aliases "fast"); default "balanced"',
),
responseFormat: z
.enum(['full', 'metadata-only', 'summary-only'])
.optional()
.describe('Legacy verbosity; ignored when `format` is set. Do not pass both `format` and `responseFormat`.'),
format: z
.enum(['brief', 'full'])
.optional()
.describe(
        'Agentic Digest "brief" (default) or complete "full". Supersedes legacy `responseFormat` (do not pass both; `responseFormat` is ignored when `format` is set).',
      ),
collection: z
.string()
.optional()
.describe('Collection slug/ID filter for research_kb'),
saveToCollection: z
.string()
.optional()
.describe('Collection slug/ID to save report (also requires rsch:rag:write scope)'),
maxDurationSeconds: z
.number()
.int()
.min(0)
.max(7200)
.optional()
.describe('Wall-clock cap in seconds; 0 disables all timeouts (equivalent to `disableTimeouts: true`)'),
disableTimeouts: z
.boolean()
.optional()
.default(false)
.describe('Disable per-subagent and orchestrator timeouts; same effect as `maxDurationSeconds: 0`'),
domains: z
.array(z.string().min(1))
.max(10)
.optional()
.describe(
'Domain allowlist/denylist (prefix "-" to exclude, e.g. ["github.com", "-reddit.com"])',
),
})
.strict(),
handler: async (args, context) => {
const actor = withTenant(base, context);
if (args.saveToCollection) {
const callerScopes = context?.auth?.scopes ?? actor.scopes;
if (callerScopes && !hasScopes(callerScopes, ['rsch:rag:write']).ok) {
throw new PublicError(
403,
'forbidden',
'Missing required scope(s): rsch:rag:write',
);
}
}
if (args.format === undefined && args.responseFormat !== undefined) {
return await executeSearch({
query: args.query,
sources: args.sources,
mode: args.mode,
responseFormat: args.responseFormat,
ragActor: actor,
ragCollection: args.collection,
saveToCollection: args.saveToCollection,
maxDurationSeconds: args.maxDurationSeconds,
disableTimeouts: args.disableTimeouts,
domains: args.domains,
});
}
return await executeSearch({
query: args.query,
sources: args.sources,
mode: args.mode,
format: args.format ?? 'brief',
ragActor: actor,
ragCollection: args.collection,
saveToCollection: args.saveToCollection,
maxDurationSeconds: args.maxDurationSeconds,
disableTimeouts: args.disableTimeouts,
domains: args.domains,
});
},
}),

rsch_web_fetch: () =>
defineTool({
name: 'rsch_web_fetch',
description: 'Read 1-3 web pages (URLs) as Markdown; saves no document.',
annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
scopes: ['rsch:search:read'],
inputSchema: z
.object({
urls: z
.array(z.string().url())
.min(1)
.max(3)
.describe('1-3 http(s) URLs'),
markdownMode: z
.enum(['fit', 'raw'])
.optional()
.default('fit')
.describe('"fit" pruned or "raw" full; default "fit"'),
bypassCache: z
.boolean()
.optional()
.default(false)
.describe('Skip cache; default false'),
query: z
.string()
.min(1)
.optional()
.describe('Optional query to extract top relevant excerpts instead of full page'),
includeLinks: z
.boolean()
.optional()
.default(false)
.describe('Include extracted page links; default false'),
includeMetadata: z
.boolean()
.optional()
.default(false)
.describe('Include page metadata; default false'),
})
.strict(),
handler: async (args) => {
const results = await Promise.all(
args.urls.map(async (url) => {
try {
const r = await Scraper.scrapeRich(url, {
markdownMode: args.markdownMode,
bypassCache: args.bypassCache,
});
const isError = r.backend === 'error' || r.backend === 'blocked';
// A blocked result is the URL policy's refusal; an error result quotes the providers.
const failed = r.backend === 'error';
if (failed) {
logger.warn('web fetch failed', {
detail: scrapeErrorDetail(r.metadata.fallbackReason || r.markdown),
});
}
const result: ScrapeToolResult = {
url,
title: r.title,
backend: r.backend,
cached: Boolean(r.cached),
markdown: failed ? '' : (r.markdown ?? ''),
error: failed
? 'Failed to scrape URL'
: isError
? r.metadata.fallbackReason || r.markdown
: undefined,
};
if (args.query && !isError) {
const excerpted = await extractExcerpts(result.markdown, args.query);
result.excerpts = excerpted.excerpts;
// The excerpt text is returned in `excerpts` only.
result.markdown = '';
}
if (args.includeLinks) {
// `links` is a top-level ScrapeResult field; some backends also surface it under metadata.
const links = r.links ?? (r.metadata as { links?: unknown[] })?.links ?? [];
result.links = (Array.isArray(links) ? (links as string[]) : []).slice(0, MAX_LINKS);
}
if (args.includeMetadata) {
const metadata = { ...(r.metadata as Record<string, unknown>) };
// Avoid duplicating the (potentially huge) links array unless it was explicitly requested.
if (!args.includeLinks && metadata.links) delete metadata.links;
delete metadata.rawHtml;
delete metadata.pdfBuffer;
if (metadata.fallbackReason) {
metadata.fallbackReason = 'An earlier scraper failed; see the server log';
}
result.metadata = metadata;
}
return result;
} catch (err) {
// Only this URL fails; the others in the batch are still answered.
logger.warn('web fetch failed', errorFields(err));
const result: ScrapeToolResult = {
url,
title: 'Failed to scrape',
backend: 'error',
cached: false,
markdown: '',
error: 'Failed to scrape URL',
};
return result;
}
}),
);
return { results };
},
}),

rsch_rag_search: (base) =>
defineTool({
name: 'rsch_rag_search',
description: 'Search our stored documents (Research KB).',
annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
scopes: ['rsch:rag:read'],
inputSchema: z
.object({
query: z.string().min(1).describe('Search query'),
collection: z.string().optional().describe('Collection slug or ID'),
tags: z.array(z.string()).optional().describe('Required tags (AND)'),
topK: z
.number()
.int()
.min(1)
.max(30)
.optional()
.default(8)
.describe('Max hits (1-30); default 8'),
})
.strict(),
handler: async (args, context) => {
const actor = withTenant(base, context);
return await searchRag(
{
query: args.query,
collectionSlug: args.collection,
tags: args.tags,
topK: args.topK,
},
actor,
);
},
}),

rsch_rag_store: (base) =>
defineTool({
name: 'rsch_rag_store',
description: 'Store Markdown text as a document in the Research KB.',
annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
scopes: ['rsch:rag:write'],
inputSchema: z
.object({
title: z.string().min(1).describe('Document title'),
markdown: z.string().min(1).describe('Markdown content'),
collection: z
.string()
.optional()
.describe('Collection slug/ID; default "general"'),
id: z.string().optional().describe('Existing document ID to update'),
sourceUrl: z.string().url().optional().describe('Origin URL'),
tags: z.array(z.string()).optional().describe('Tags'),
idempotencyKey: z
.string()
.min(1)
.max(512)
.optional()
.describe(
'Idempotency key: retries with the same key return the existing document instead of duplicating',
),
})
.strict(),
handler: async (args, context) => {
const actor = withTenant(base, context);
const audit = auditFor(base, actor);
try {
const res = await upsertNote(
{
id: args.id,
collectionId: args.collection,
title: args.title,
markdown: args.markdown,
sourceUrl: args.sourceUrl,
tags: args.tags,
idempotencyKey: args.idempotencyKey,
boundedIndexing: true,
alwaysCreate: !args.idempotencyKey?.trim(),
},
actor,
);
audit(
'rag_document.create',
'/api/documents',
`Stored "${args.title}"`,
'success',
);
return {
id: res.document.id,
collectionId: res.document.collectionId,
title: res.document.title,
chunkCount: res.document.chunkCount,
deduplicated: res.deduplicated,
indexing: res.indexing,
updatedAt: res.document.updatedAt,
};
} catch (err) {
audit(
'rag_document.create',
'/api/documents',
`Failed to store "${args.title}"`,
'failure',
);
throw err;
}
},
}),

rsch_rag_ingest_url: (base) =>
defineTool({
name: 'rsch_rag_ingest_url',
description: 'Crawl a URL and store it as a document in the Research KB.',
annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
scopes: ['rsch:rag:write', 'rsch:search:read'],
inputSchema: z
.object({
url: z.string().url().describe('http(s) URL to crawl'),
collection: z
.string()
.optional()
.describe('Collection slug/ID; default "general"'),
title: z.string().optional().describe('Title override'),
tags: z.array(z.string()).optional().describe('Tags'),
refreshIntervalHours: z
.number()
.int()
.min(1)
.max(8760)
.optional()
.describe('Auto-recrawl interval in hours'),
})
.strict(),
handler: async (args, context) => {
const actor = withTenant(base, context);
const audit = auditFor(base, actor);
try {
const res = await ingestUrl(
{
url: args.url,
collectionId: args.collection,
title: args.title,
tags: args.tags,
refreshIntervalHours: args.refreshIntervalHours ?? null,
},
actor,
);
audit(
'rag_document.create',
'/api/documents',
`Ingested "${args.url}"`,
'success',
);
return {
id: res.document.id,
collectionId: res.document.collectionId,
title: res.document.title,
sourceUrl: res.document.sourceUrl,
chunkCount: res.document.chunkCount,
unchanged: res.unchanged,
deduplicated: res.deduplicated,
nextCrawlAt: res.document.nextCrawlAt,
};
} catch (err) {
audit(
'rag_document.create',
'/api/documents',
`Failed to ingest "${args.url}"`,
'failure',
);
throw err;
}
},
}),

rsch_rag_list_collections: (base) =>
defineTool({
name: 'rsch_rag_list_collections',
description: 'List the document collections of the Research KB.',
annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
scopes: ['rsch:rag:read'],
inputSchema: z.object({}).strict(),
handler: async (_args, context) => {
const actor = withTenant(base, context);
const cols = await listAccessibleCollections(actor);
return {
collections: cols.map((c) => ({
id: c.id,
slug: c.slug,
name: c.name,
visibility: c.visibility,
documentCount: c.documentCount ?? 0,
})),
};
},
}),

rsch_rag_get_document: (base) =>
defineTool({
name: 'rsch_rag_get_document',
description: 'Read one stored document by ID.',
annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
scopes: ['rsch:rag:read'],
inputSchema: z
.object({
id: z.string().min(1).describe('Document ID'),
offsetChars: z
.number()
.int()
.min(0)
.optional()
.default(0)
.describe('Zero-based character offset to start the page; default 0'),
          maxChars: z
            .number()
            .int()
            .min(1)
            .max(200000)
            .optional()
            .default(50000)
            .describe('Max characters to return (1-200000); default 50000 (lowered to fit output budget)'),
        })
        .strict(),
      handler: async (args, context) => {
        const actor = withTenant(base, context);
        const res = await getAccessibleDocument(args.id, actor);
        if (!res) throw new PublicError(404, 'not_found', 'not found');
        const full = res.document.markdown;
        const totalChars = full.length;
        const offsetChars = Math.min(args.offsetChars, totalChars);
        const requestedEndChars = Math.min(totalChars, offsetChars + args.maxChars);
        const sha256 = crypto
          .createHash('sha256')
          .update(full, 'utf8')
          .digest('hex');
        const budgetChars = resolveOutputBudgetChars(base);
        return fitDocumentPage(
          (endChars) => {
            const markdown = full.slice(offsetChars, endChars);
            const hasMore = endChars < totalChars;
            return {
              id: res.document.id,
              collectionSlug: res.collection.slug,
              kind: res.document.kind,
              title: res.document.title,
              sourceUrl: res.document.sourceUrl,
              tags: res.document.tags,
              citations: res.document.citations,
              markdown,
              totalChars,
              offsetChars,
              returnedChars: markdown.length,
              hasMore,
              nextOffsetChars: hasMore ? endChars : null,
              sha256,
              updatedAt: res.document.updatedAt,
            };
          },
          offsetChars,
          requestedEndChars,
          budgetChars,
        );
      },
}),

rsch_rag_delete_document: (base) =>
defineTool({
name: 'rsch_rag_delete_document',
description: 'Delete one stored document by ID.',
annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
scopes: ['rsch:rag:write'],
inputSchema: z
.object({
id: z.string().min(1).describe('Document ID'),
})
.strict(),
handler: async (args, context) => {
const actor = withTenant(base, context);
const audit = auditFor(base, actor);
try {
await deleteAccessibleDocument(args.id, actor);
audit(
'rag_document.delete',
'/api/documents/[id]',
`Deleted "${args.id}"`,
'success',
);
return { ok: true, id: args.id };
} catch (err) {
audit(
'rag_document.delete',
'/api/documents/[id]',
`Failed to delete "${args.id}"`,
'failure',
);
throw err;
}
},
}),

rsch_rag_create_collection: (base) =>
defineTool({
name: 'rsch_rag_create_collection',
description:
'Create a document collection in the Research KB: private (default), group (allowedGroups) or shared.',
annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
scopes: ['rsch:rag:write'],
inputSchema: z
.object({
name: z.string().min(1).describe('Collection name'),
slug: z.string().optional().describe('Optional URL slug; derived from name when omitted'),
description: z.string().optional().describe('Optional description'),
visibility: z
.enum(['private', 'group', 'shared'])
.optional()
.default('private')
.describe('Visibility; "group" requires allowedGroups'),
allowedGroups: z
.array(z.string())
.optional()
.describe('Group allowlist honored when visibility is "group"'),
})
.strict(),
handler: async (args, context) => {
const actor = withTenant(base, context);
const audit = auditFor(base, actor);
try {
const collection = await createCollection(
{
name: args.name,
slug: args.slug,
description: args.description,
visibility: args.visibility,
allowedGroups: args.allowedGroups,
},
actor,
);
audit(
'rag_collection.create',
'/api/collections',
`Created collection "${collection.name}"`,
'success',
);
return {
id: collection.id,
slug: collection.slug,
name: collection.name,
visibility: collection.visibility,
allowedGroups: collection.allowedGroups,
documentCount: collection.documentCount ?? 0,
};
} catch (err) {
audit(
'rag_collection.create',
'/api/collections',
`Failed to create collection "${args.name}"`,
'failure',
);
throw err;
}
},
}),

rsch_research_start: (base) =>
defineTool({
name: 'rsch_research_start',
description: 'Start a long research job; returns its jobId at once.',
annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
scopes: ['rsch:search:read'],
inputSchema: z
.object({
query: z.string().min(1).describe('Research question or topic'),
mode: z
.enum(['fast', 'speed', 'balanced', 'quality', 'deep'])
.optional()
.default('deep')
.describe('Effort tier; default "deep"'),
sources: z
.array(
z.enum(['web', 'academic', 'discussions', 'research_kb', 'mcp']),
)
.optional()
.describe('Source channels; default ["web","academic"] for deep'),
maxDurationSeconds: z
.number()
.int()
.min(0)
.max(7200)
.optional()
.describe('Custom time budget in seconds (0 = disable timeouts)'),
disableTimeouts: z
.boolean()
.optional()
.default(false)
.describe('Disable per-subagent and orchestrator timeouts; same effect as `maxDurationSeconds: 0`'),
saveToCollection: z
.string()
.optional()
.describe('Optional Research KB collection slug/ID to store report'),
domains: z
.array(z.string().min(1))
.max(10)
.optional()
.describe(
'Domain allowlist/denylist (prefix "-" to exclude, e.g. ["github.com", "-reddit.com"])',
),
})
.strict(),
handler: async (args, context) => {
const actor = withTenant(base, context);
const audit = auditFor(base, actor);
const started = await startAsyncResearchJob({
query: args.query,
mode: args.mode,
sources: args.sources,
maxDurationSeconds: args.maxDurationSeconds,
disableTimeouts: args.disableTimeouts,
saveToCollection: args.saveToCollection,
domains: args.domains,
ragActor: actor,
userId: getActorOwnerSubject(actor),
});
audit(
'research_job.create',
'/api/deep/research',
`Started deep research job "${started.jobId}"`,
'success',
);
return started;
},
}),

rsch_research_status: (base) =>
defineTool({
name: 'rsch_research_status',
description: 'Show the progress of a research job (jobId).',
annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
scopes: ['rsch:search:read'],
inputSchema: z
.object({
jobId: z
.string()
.min(1)
.describe('Job ID returned by rsch_research_start'),
})
.strict(),
handler: async (args, context) => {
const actor = withTenant(base, context);
const callerSubject = getActorOwnerSubject(actor);
const snap = await getResearchJobSnapshot(args.jobId);
if (
!snap ||
normalizeTenantId(snap.tenantId) !== normalizeTenantId(actor.tenantId) ||
(actor.role !== 'admin' && (!callerSubject || (snap.createdBy ?? snap.userId) !== callerSubject))
) {
throw jobNotFound(args.jobId);
}

const elapsedMs = Math.max(
0,
(snap.completedAt ? Date.parse(snap.completedAt) : Date.now()) -
Date.parse(snap.createdAt),
);

return {
jobId: snap.jobId,
status: snap.status,
effort: snap.effort,
elapsedMs,
sourceCount: snap.sources.length,
plan: snap.plan,
subagents: snap.subagents.map((s) => ({
id: s.id,
specialist: s.specialist,
status: s.status,
stepsUsed: s.stepsUsed,
maxSteps: s.maxSteps,
error: s.error ?? undefined,
})),
error: snap.error ?? undefined,
};
},
}),

rsch_research_result: (base) =>
defineTool({
name: 'rsch_research_result',
description: 'Get the report and citations of a finished research job (jobId).',
annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
scopes: ['rsch:search:read'],
inputSchema: z
.object({
jobId: z
.string()
.min(1)
.describe('Job ID returned by rsch_research_start'),
responseFormat: z
.enum(['full', 'summary-only', 'metadata-only'])
.optional()
.describe(
'Legacy verbosity; ignored when `format` is set. Do not pass both `format` and `responseFormat`.',
),
format: z
.enum(['brief', 'full'])
.optional()
.describe(
        'Agentic Digest "brief" (default) or complete "full". Supersedes legacy `responseFormat` (do not pass both; `responseFormat` is ignored when `format` is set).',
      ),
})
.strict(),
handler: async (args, context) => {
const actor = withTenant(base, context);
const callerSubject = getActorOwnerSubject(actor);
const snap = await getResearchJobSnapshot(args.jobId);
if (
!snap ||
normalizeTenantId(snap.tenantId) !== normalizeTenantId(actor.tenantId) ||
(actor.role !== 'admin' && (!callerSubject || (snap.createdBy ?? snap.userId) !== callerSubject))
) {
throw jobNotFound(args.jobId);
}

if (snap.status !== 'completed') {
return {
jobId: snap.jobId,
status: snap.status,
error: snap.error ?? undefined,
ready: false,
};
}

if (args.format === undefined && args.responseFormat !== undefined) {
if (args.responseFormat === 'metadata-only') {
return {
jobId: snap.jobId,
status: snap.status,
ready: true,
sources: snap.sources,
uiBlockKinds: snap.uiBlocks.map((b) => b.kind),
};
}
return {
jobId: snap.jobId,
status: snap.status,
ready: true,
report:
args.responseFormat === 'full'
? snap.report
: (snap.report || '').slice(0, 12000),
sources: snap.sources,
uiBlocks: snap.uiBlocks,
};
}

const format = args.format ?? 'brief';

if (format === 'full') {
return {
jobId: snap.jobId,
status: snap.status,
ready: true,
report: snap.report,
citations: compactCitations(snap.sources),
};
}

const report = snap.report || '';
let digest: string | null = null;
try {
digest = report
? await ensureDeepJobDigest(
snap.jobId,
snap.query,
report,
snap.sources,
)
: null;
} catch {
digest = null;
}
return {
jobId: snap.jobId,
status: snap.status,
ready: true,
message: digest || fallbackAgenticDigest(report),
citations: compactCitations(snap.sources),
...(digest ? {} : { digestFallback: true }),
};
},
}),

rsch_research_cancel: (base) =>
defineTool({
name: 'rsch_research_cancel',
description: 'Stop a running research job (jobId).',
annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
scopes: ['rsch:search:read'],
inputSchema: z
.object({
jobId: z.string().min(1).describe('Job ID to cancel'),
reason: z.string().optional().describe('Optional cancellation reason'),
})
.strict(),
handler: async (args, context) => {
const actor = withTenant(base, context);
const audit = auditFor(base, actor);
const callerSubject = getActorOwnerSubject(actor);
const snap = await getResearchJobSnapshot(args.jobId);
if (
!snap ||
normalizeTenantId(snap.tenantId) !== normalizeTenantId(actor.tenantId) ||
(actor.role !== 'admin' && (!callerSubject || (snap.createdBy ?? snap.userId) !== callerSubject))
) {
throw jobNotFound(args.jobId);
}

const res = await dispatchJobControl(args.jobId, {
action: 'cancel',
reason: args.reason || 'Cancelled via MCP rsch_research_cancel',
});
audit(
'research_job.revoke',
'/api/deep/research',
`Cancelled deep research job "${args.jobId}"`,
res.ok ? 'success' : 'failure',
);
return { jobId: args.jobId, cancelled: res.ok };
},
}),

rsch_web_search: () =>
defineTool({
name: 'rsch_web_search',
description:
'Search the web; returns ranked links. For a written answer use rsch_research_search.',
annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
scopes: ['rsch:search:read'],
inputSchema: z
.object({
query: z.string().min(1).describe('Search query'),
limit: z
.number()
.int()
.min(1)
.max(30)
.optional()
.default(10)
.describe('Max results to return (1-30); default 10'),
page: z
.number()
.int()
.min(1)
.max(20)
.optional()
.default(1)
.describe('Result page number; default 1'),
categories: z
.array(z.string().min(1))
.optional()
.describe(
'Optional SearXNG categories (e.g. ["general"], ["it"], ["science"])',
),
timeRange: z
.enum(['day', 'week', 'month', 'year'])
.optional()
.describe('Optional recency filter'),
rerank: z
.boolean()
.optional()
.default(true)
.describe(
'Rerank results via cross-encoder (fail-open); default true',
),
summarize: z
.boolean()
.optional()
.default(true)
.describe(
'Include brief overview & per-result summaries; default true',
),
domains: z
.array(z.string().min(1))
.max(10)
.optional()
.describe(
'Domain allowlist/denylist (prefix "-" to exclude, e.g. ["github.com", "-reddit.com"])',
),
})
.strict(),
handler: async (args) => {
return await runWebLookup({
query: args.query,
limit: args.limit,
page: args.page,
categories: args.categories,
timeRange: args.timeRange,
rerank: args.rerank,
summarize: args.summarize,
domains: args.domains,
});
},
}),
};

/** Builds the core `McpToolDefinition[]` used by `createMcpHandler`. */
export function createAfRschMcpTools(
base: McpBaseContext,
): McpToolDefinition[] {
return Object.values(toolFactories).map((factory) => {
const tool = factory(base);
return {
...tool,
handler: async (args, context) => {
try {
return await tool.handler(args, context);
} catch (err) {
throw asRefusal(err);
}
},
};
});
}

/** Authoritative per-tool scopes, derived once from each tool definition. */
export const MCP_TOOL_SCOPES: Record<string, ApiKeyScope[]> = Object.fromEntries(
Object.values(toolFactories).map((factory) => {
const tool = factory({
actor: {
userId: 'capabilities',
role: 'user',
tenantId: 'default',
groups: [],
oidcEnabled: false,
},
});
return [tool.name, [...(tool.scopes ?? [])] as ApiKeyScope[]];
}),
);

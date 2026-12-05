import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ApiKeyScope, PublicApiKey } from '@/lib/auth/apiKeys';
import { hasScopes } from '@/lib/auth/apiKeys';
import type { RagActor } from '@/lib/rag/types';
import {
  deleteAccessibleDocument,
  getAccessibleDocument,
  ingestUrl,
  listAccessibleCollections,
  searchRag,
  upsertNote,
} from '@/lib/rag/service';
import Scraper from '@/lib/scraper';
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
import { getModelRolesConfig, ROLE_DEFINITIONS } from '@/lib/models/roles';
import ModelRegistry from '@/lib/models/registry';
import dbRepo from '@/lib/db/repository';
import { logAuditEvent } from '@/lib/audit/logger';
import {
  fallbackAgenticDigest,
  generateAgenticDigest,
} from '@/lib/agents/search/digest';

export const MCP_TOOL_SCOPES: Record<string, ApiKeyScope[]> = {
  af_rsch_search: ['search'],
  af_rsch_web_search: ['search'],
  af_rsch_deep_start: ['search'],
  af_rsch_deep_status: ['search'],
  af_rsch_deep_result: ['search'],
  af_rsch_deep_cancel: ['search'],
  af_rsch_scrape: ['scrape'],
  af_rsch_rag_search: ['rag:read'],
  af_rsch_rag_store: ['rag:write'],
  af_rsch_rag_ingest_url: ['rag:write', 'scrape'],
  af_rsch_rag_list_collections: ['rag:read'],
  af_rsch_rag_get_document: ['rag:read'],
  af_rsch_rag_delete_document: ['rag:write'],
  af_rsch_list_models: ['search'],
};

function okJson(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  };
}

function errText(message: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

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
      console.warn('On-demand digest generation failed; using fallback');
      return null;
    }
  })().finally(() => deepDigestInFlight.delete(jobId));
  deepDigestInFlight.set(jobId, pending);
  return pending;
}

export function createAfRschMcpServer(ctx: {
  apiKey: PublicApiKey;
  actor: RagActor;
}): McpServer {
  const server = new McpServer({
    name: 'af-rsch',
    version: process.env.NEXT_PUBLIC_VERSION || '1.0.0',
  });

  const checkScope = (required: ApiKeyScope[]) => {
    const check = hasScopes(ctx.apiKey.scopes, required);
    return check.ok ? null : `forbidden: missing scope "${check.missing}"`;
  };

  const auditAuth = ctx.apiKey
    ? 'api_key'
    : ctx.actor.oidcEnabled
      ? 'oidc_session'
      : 'local';
  const audit = (
    action: string,
    resource: string,
    summary: string,
    outcome: 'success' | 'failure',
  ) =>
    logAuditEvent({
      actor: ctx.actor.userId,
      authMethod: auditAuth,
      resource,
      action,
      summary,
      outcome,
    });

  server.registerTool(
    'af_rsch_search',
    {
      description: 'AI web/KB search returning answer and sources.',
      annotations: { readOnlyHint: true },
      inputSchema: {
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
          .describe('Legacy verbosity (overrides nothing if format is set)'),
        format: z
          .enum(['brief', 'full'])
          .optional()
          .describe('Agentic Digest "brief" (default) or complete "full"'),
        collection: z
          .string()
          .optional()
          .describe('Collection slug/ID filter for research_kb'),
        saveToCollection: z
          .string()
          .optional()
          .describe('Collection slug/ID to save report'),
        maxDurationSeconds: z
          .number()
          .int()
          .min(0)
          .max(7200)
          .optional()
          .describe('Custom max time in seconds (0 = disable timeouts)'),
        disableTimeouts: z
          .boolean()
          .optional()
          .default(false)
          .describe('Disable per-subagent and orchestrator timeouts'),
      },
    },
    async (args) => {
      const needed: ApiKeyScope[] = args.saveToCollection
        ? ['search', 'rag:write']
        : ['search'];
      const scopeErr = checkScope(needed);
      if (scopeErr) return errText(scopeErr);

      try {
        if (args.format === undefined && args.responseFormat !== undefined) {
          const res = await executeSearch({
            query: args.query,
            sources: args.sources,
            mode: args.mode,
            responseFormat: args.responseFormat,
            ragActor: ctx.actor,
            ragCollection: args.collection,
            saveToCollection: args.saveToCollection,
            maxDurationSeconds: args.maxDurationSeconds,
            disableTimeouts: args.disableTimeouts,
          });
          return okJson(res);
        }

        const res = await executeSearch({
          query: args.query,
          sources: args.sources,
          mode: args.mode,
          format: args.format ?? 'brief',
          ragActor: ctx.actor,
          ragCollection: args.collection,
          saveToCollection: args.saveToCollection,
          maxDurationSeconds: args.maxDurationSeconds,
          disableTimeouts: args.disableTimeouts,
        });
        return okJson(res);
      } catch (err: any) {
        return errText(err?.message || 'search failed');
      }
    },
  );

  server.registerTool(
    'af_rsch_scrape',
    {
      description: 'Extract clean Markdown/PDF text from 1-3 URLs.',
      annotations: { readOnlyHint: false },
      inputSchema: {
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
      },
    },
    async (args) => {
      const scopeErr = checkScope(['scrape']);
      if (scopeErr) return errText(scopeErr);

      const results = await Promise.all(
        args.urls.map(async (url) => {
          const r = await Scraper.scrapeRich(url, {
            markdownMode: args.markdownMode,
            bypassCache: args.bypassCache,
          });
          return {
            url,
            title: r.title,
            backend: r.backend,
            cached: Boolean(r.cached),
            markdown: r.markdown,
            error:
              r.backend === 'error' || r.backend === 'blocked'
                ? r.metadata.fallbackReason || r.markdown
                : undefined,
          };
        }),
      );
      return okJson({ results });
    },
  );

  server.registerTool(
    'af_rsch_rag_search',
    {
      description: 'Hybrid vector+lexical+reranked search over Research KB.',
      annotations: { readOnlyHint: true },
      inputSchema: {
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
      },
    },
    async (args) => {
      const scopeErr = checkScope(['rag:read']);
      if (scopeErr) return errText(scopeErr);

      try {
        const res = await searchRag(
          {
            query: args.query,
            collectionSlug: args.collection,
            tags: args.tags,
            topK: args.topK,
          },
          ctx.actor,
        );
        return okJson(res);
      } catch (err: any) {
        return errText(err?.message || 'rag search failed');
      }
    },
  );

  server.registerTool(
    'af_rsch_rag_store',
    {
      description: 'Upsert Markdown document into Research KB.',
      annotations: { readOnlyHint: false },
      inputSchema: {
        title: z.string().min(1).describe('Document title'),
        markdown: z.string().min(1).describe('Markdown content'),
        collection: z
          .string()
          .optional()
          .describe('Collection slug/ID; default "general"'),
        id: z.string().optional().describe('Existing document ID to update'),
        sourceUrl: z.string().url().optional().describe('Origin URL'),
        tags: z.array(z.string()).optional().describe('Tags'),
      },
    },
    async (args) => {
      const scopeErr = checkScope(['rag:write']);
      if (scopeErr) return errText(scopeErr);

      try {
        const res = await upsertNote(
          {
            id: args.id,
            collectionId: args.collection,
            title: args.title,
            markdown: args.markdown,
            sourceUrl: args.sourceUrl,
            tags: args.tags,
          },
          ctx.actor,
        );
        audit(
          'create',
          '/api/rag/documents',
          `Stored "${args.title}"`,
          'success',
        );
        return okJson({
          id: res.document.id,
          collectionId: res.document.collectionId,
          title: res.document.title,
          chunkCount: res.document.chunkCount,
          deduplicated: res.deduplicated,
          updatedAt: res.document.updatedAt,
        });
      } catch (err: any) {
        audit(
          'create',
          '/api/rag/documents',
          `Failed to store "${args.title}"`,
          'failure',
        );
        return errText(err?.message || 'store failed');
      }
    },
  );

  server.registerTool(
    'af_rsch_rag_ingest_url',
    {
      description:
        'Crawl and index URL into Research KB with optional auto-refresh.',
      annotations: { readOnlyHint: false },
      inputSchema: {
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
      },
    },
    async (args) => {
      const scopeErr = checkScope(['rag:write', 'scrape']);
      if (scopeErr) return errText(scopeErr);

      try {
        const res = await ingestUrl(
          {
            url: args.url,
            collectionId: args.collection,
            title: args.title,
            tags: args.tags,
            refreshIntervalHours: args.refreshIntervalHours ?? null,
          },
          ctx.actor,
        );
        audit(
          'create',
          '/api/rag/documents',
          `Ingested "${args.url}"`,
          'success',
        );
        return okJson({
          id: res.document.id,
          collectionId: res.document.collectionId,
          title: res.document.title,
          sourceUrl: res.document.sourceUrl,
          chunkCount: res.document.chunkCount,
          unchanged: res.unchanged,
          deduplicated: res.deduplicated,
          nextCrawlAt: res.document.nextCrawlAt,
        });
      } catch (err: any) {
        audit(
          'create',
          '/api/rag/documents',
          `Failed to ingest "${args.url}"`,
          'failure',
        );
        return errText(err?.message || 'ingest failed');
      }
    },
  );

  server.registerTool(
    'af_rsch_rag_list_collections',
    {
      description: 'List accessible Research KB collections.',
      annotations: { readOnlyHint: true },
      inputSchema: {},
    },
    async () => {
      const scopeErr = checkScope(['rag:read']);
      if (scopeErr) return errText(scopeErr);

      const cols = await listAccessibleCollections(ctx.actor);
      return okJson({
        collections: cols.map((c) => ({
          id: c.id,
          slug: c.slug,
          name: c.name,
          visibility: c.visibility,
          documentCount: c.documentCount ?? 0,
        })),
      });
    },
  );

  server.registerTool(
    'af_rsch_rag_get_document',
    {
      description: 'Fetch full Research KB document by ID.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        id: z.string().min(1).describe('Document ID'),
      },
    },
    async (args) => {
      const scopeErr = checkScope(['rag:read']);
      if (scopeErr) return errText(scopeErr);

      const res = await getAccessibleDocument(args.id, ctx.actor);
      if (!res) return errText('not found');
      return okJson({
        id: res.document.id,
        collectionSlug: res.collection.slug,
        kind: res.document.kind,
        title: res.document.title,
        sourceUrl: res.document.sourceUrl,
        tags: res.document.tags,
        citations: res.document.citations,
        markdown: res.document.markdown,
        updatedAt: res.document.updatedAt,
      });
    },
  );

  server.registerTool(
    'af_rsch_rag_delete_document',
    {
      description: 'Delete Research KB document by ID.',
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: {
        id: z.string().min(1).describe('Document ID'),
      },
    },
    async (args) => {
      const scopeErr = checkScope(['rag:write']);
      if (scopeErr) return errText(scopeErr);

      try {
        await deleteAccessibleDocument(args.id, ctx.actor);
        audit(
          'delete',
          '/api/rag/documents/[id]',
          `Deleted "${args.id}"`,
          'success',
        );
        return okJson({ ok: true, id: args.id });
      } catch (err: any) {
        audit(
          'delete',
          '/api/rag/documents/[id]',
          `Failed to delete "${args.id}"`,
          'failure',
        );
        return errText(err?.message || 'delete failed');
      }
    },
  );

  server.registerTool(
    'af_rsch_list_models',
    {
      description: 'List active model roles and configured providers.',
      annotations: { readOnlyHint: true },
      inputSchema: {},
    },
    async () => {
      const scopeErr = checkScope(['search']);
      if (scopeErr) return errText(scopeErr);

      const rolesCfg = getModelRolesConfig();
      const roles = ROLE_DEFINITIONS.map((def) => ({
        role: def.key,
        enabled: rolesCfg[def.key]?.enabled ?? false,
        targets: (rolesCfg[def.key]?.targets || []).map((t) => t.modelKey),
      }));

      let providers: {
        id: string;
        name: string;
        chatCount: number;
        embeddingCount: number;
      }[] = [];
      try {
        const registry = new ModelRegistry();
        const active = await registry.getActiveProviders();
        providers = active.map((p) => ({
          id: p.id,
          name: p.name,
          chatCount: p.chatModels?.length ?? 0,
          embeddingCount: p.embeddingModels?.length ?? 0,
        }));
      } catch {
        // fail-open
      }

      return okJson({ roles, providers });
    },
  );

  server.registerTool(
    'af_rsch_deep_start',
    {
      description:
        'Start async deep research job; returns jobId immediately without blocking.',
      annotations: { readOnlyHint: false },
      inputSchema: {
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
          .describe('Disable per-subagent and orchestrator timeouts'),
        saveToCollection: z
          .string()
          .optional()
          .describe('Optional Research KB collection slug/ID to store report'),
      },
    },
    async (args) => {
      const needed: ApiKeyScope[] = args.saveToCollection
        ? ['search', 'rag:write']
        : ['search'];
      const scopeErr = checkScope(needed);
      if (scopeErr) return errText(scopeErr);

      const started = await startAsyncResearchJob({
        query: args.query,
        mode: args.mode,
        sources: args.sources,
        maxDurationSeconds: args.maxDurationSeconds,
        disableTimeouts: args.disableTimeouts,
        saveToCollection: args.saveToCollection,
        ragActor: ctx.actor,
        userId: ctx.actor.userId ?? null,
      });
      audit(
        'create',
        '/api/deep/research',
        `Started deep research job "${started.jobId}"`,
        'success',
      );
      return okJson(started);
    },
  );

  server.registerTool(
    'af_rsch_deep_status',
    {
      description:
        'Poll durable status, plan progress, and subagent states for an async research job.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        jobId: z
          .string()
          .min(1)
          .describe('Job ID returned by af_rsch_deep_start'),
      },
    },
    async (args) => {
      const scopeErr = checkScope(['search']);
      if (scopeErr) return errText(scopeErr);

      const snap = await getResearchJobSnapshot(args.jobId);
      if (!snap) return errText(`job not found: ${args.jobId}`);

      const elapsedMs = Math.max(
        0,
        (snap.completedAt ? Date.parse(snap.completedAt) : Date.now()) -
          Date.parse(snap.createdAt),
      );

      return okJson({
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
      });
    },
  );

  server.registerTool(
    'af_rsch_deep_result',
    {
      description:
        'Fetch final report, citations, and UI artifacts for an async research job.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        jobId: z
          .string()
          .min(1)
          .describe('Job ID returned by af_rsch_deep_start'),
        responseFormat: z
          .enum(['full', 'summary-only', 'metadata-only'])
          .optional()
          .describe('Legacy verbosity (ignored when format is set)'),
        format: z
          .enum(['brief', 'full'])
          .optional()
          .describe('Agentic Digest "brief" (default) or complete "full"'),
      },
    },
    async (args) => {
      const scopeErr = checkScope(['search']);
      if (scopeErr) return errText(scopeErr);

      const snap = await getResearchJobSnapshot(args.jobId);
      if (!snap) return errText(`job not found: ${args.jobId}`);

      if (snap.status !== 'completed') {
        return okJson({
          jobId: snap.jobId,
          status: snap.status,
          error: snap.error ?? undefined,
          ready: false,
        });
      }

      if (args.format === undefined && args.responseFormat !== undefined) {
        if (args.responseFormat === 'metadata-only') {
          return okJson({
            jobId: snap.jobId,
            status: snap.status,
            ready: true,
            sources: snap.sources,
            uiBlockKinds: snap.uiBlocks.map((b) => b.kind),
          });
        }
        return okJson({
          jobId: snap.jobId,
          status: snap.status,
          ready: true,
          report:
            args.responseFormat === 'full'
              ? snap.report
              : (snap.report || '').slice(0, 12000),
          sources: snap.sources,
          uiBlocks: snap.uiBlocks,
        });
      }

      const format = args.format ?? 'brief';

      if (format === 'full') {
        return okJson({
          jobId: snap.jobId,
          status: snap.status,
          ready: true,
          report: snap.report,
          citations: compactCitations(snap.sources),
        });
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
      return okJson({
        jobId: snap.jobId,
        status: snap.status,
        ready: true,
        message: digest || fallbackAgenticDigest(report),
        citations: compactCitations(snap.sources),
        ...(digest ? {} : { digestFallback: true }),
      });
    },
  );

  server.registerTool(
    'af_rsch_deep_cancel',
    {
      description:
        'Cancel an active async research job and abort its running subagents.',
      annotations: { readOnlyHint: false },
      inputSchema: {
        jobId: z.string().min(1).describe('Job ID to cancel'),
        reason: z.string().optional().describe('Optional cancellation reason'),
      },
    },
    async (args) => {
      const scopeErr = checkScope(['search']);
      if (scopeErr) return errText(scopeErr);

      const snap = await getResearchJobSnapshot(args.jobId);
      if (!snap) return errText(`job not found: ${args.jobId}`);

      const res = await dispatchJobControl(args.jobId, {
        action: 'cancel',
        reason: args.reason || 'Cancelled via MCP af_rsch_deep_cancel',
      });
      audit(
        'cancel',
        '/api/deep/research',
        `Cancelled deep research job "${args.jobId}"`,
        res.ok ? 'success' : 'failure',
      );
      return okJson({ jobId: args.jobId, cancelled: res.ok });
    },
  );

  server.registerTool(
    'af_rsch_web_search',
    {
      description:
        'Direct Google-style web search without synthesis, with brief result summary.',
      annotations: { readOnlyHint: true },
      inputSchema: {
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
      },
    },
    async (args) => {
      const scopeErr = checkScope(['search']);
      if (scopeErr) return errText(scopeErr);

      try {
        const res = await runWebLookup({
          query: args.query,
          limit: args.limit,
          page: args.page,
          categories: args.categories,
          timeRange: args.timeRange,
          rerank: args.rerank,
          summarize: args.summarize,
        });
        return okJson(res);
      } catch (err: any) {
        return errText(err?.message || 'web search failed');
      }
    },
  );

  return server;
}

import crypto from 'node:crypto';
import type { ScraperBackend } from '../scraper/types';
import { DEFAULT_TENANT_ID, normalizeTenantId } from '@agent-fabric/core/auth';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFParse } from 'pdf-parse';
import { CanvasFactory } from 'pdf-parse/worker';
import officeParser from 'officeparser';
import BaseEmbedding from '../models/base/embedding';
import { rerankItems } from '../models/reranker';
import { extractTextWithOcr, transcribeAudio } from '../models/specialists';
import Scraper from '../scraper';
import { getBlobStorage } from '../storage';
import { computeSimilarity } from '@agent-fabric/core/ai';
import { withTransaction, type TransactionClient } from '@agent-fabric/core/db';
import { idempotentInTransaction, isPublicError, PublicError } from '@agent-fabric/core/ops';
import { validateScrapeUrl } from '../utils/urlSecurity';
import type { ResearchCitation } from '../db/schema.sqlite';
import { getEnvInt } from '../config/env';
import { errorFields, logger, scrapeErrorDetail } from '../logger';
import {
  canonicalizeUrl,
  chunkMarkdown,
  hashContent,
  slugifyCollectionName,
} from './chunker';
import { embedTextsForRag } from './embeddings';
import { DenseOrLexicalChunkHit, ragRepo } from './repository';
import type {
  CollectionVisibility,
  RagActor,
  RagSearchHit,
  ResearchCollectionRecord,
  ResearchDocumentRecord,
} from './types';

export const SYSTEM_ADMIN_ACTOR: RagActor = {
  userId: null,
  groups: [],
  role: 'admin',
  oidcEnabled: false,
  tenantId: DEFAULT_TENANT_ID,
};

/**
 * Resolves a stable owner subject for an actor. When `userId` is null (e.g.
 * a service API key without a bound user), falls back to `actor.subject` or
 * `key:${actor.keyId}` so two different null-userId keys never share ownership.
 */
export function getActorOwnerSubject(
  actor?: {
    userId?: string | null;
    subject?: string | null;
    keyId?: string | null;
  } | null,
): string | null {
  if (!actor) return null;
  if (actor.userId) return actor.userId;
  if (actor.subject) return actor.subject;
  if (actor.keyId) return `key:${actor.keyId}`;
  return null;
}

export function actorFromAuth(auth: {
  user: {
    id: string;
    groups: string[];
    role: 'admin' | 'user';
    tenantId?: string | null;
  } | null;
  oidcEnabled: boolean;
}): RagActor {
  const tenantId = normalizeTenantId(auth.user?.tenantId);
  if (!auth.user) {
    return {
      userId: null,
      groups: [],
      role: 'user',
      oidcEnabled: auth.oidcEnabled,
      tenantId,
    };
  }
  return {
    userId: auth.user.id,
    groups: auth.user.groups || [],
    role: auth.user.role,
    oidcEnabled: auth.oidcEnabled,
    tenantId,
  };
}

function isSameTenant(
  record: { tenantId?: string | null },
  actor: RagActor,
): boolean {
  return normalizeTenantId(record.tenantId) === normalizeTenantId(actor.tenantId);
}

export function canReadCollection(
  col: ResearchCollectionRecord,
  actor: RagActor,
): boolean {
  if (!isSameTenant(col, actor)) return false;
  if (actor.role === 'admin') return true;
  if (col.visibility === 'shared') return true;
  if (col.ownerUserId && actor.userId && col.ownerUserId === actor.userId) {
    return true;
  }
  if (col.visibility === 'group') {
    const allowed = new Set(col.allowedGroups || []);
    return (actor.groups || []).some((g) => allowed.has(g));
  }
  return false;
}

export function canWriteCollection(
  col: ResearchCollectionRecord,
  actor: RagActor,
): boolean {
  if (!isSameTenant(col, actor)) return false;
  if (actor.role === 'admin') return true;
  if (col.ownerUserId && actor.userId && col.ownerUserId === actor.userId) {
    return true;
  }
  if (col.visibility === 'shared') return true;
  if (col.visibility === 'group') {
    const allowed = new Set(col.allowedGroups || []);
    return (actor.groups || []).some((g) => allowed.has(g));
  }
  return false;
}

export function canManageCollection(
  col: ResearchCollectionRecord,
  actor: RagActor,
): boolean {
  if (!isSameTenant(col, actor)) return false;
  if (actor.role === 'admin') return true;
  return Boolean(col.ownerUserId && actor.userId && col.ownerUserId === actor.userId);
}

function computeNextCrawlAt(
  refreshIntervalHours: number | null | undefined,
  fromDate = new Date(),
): string | null {
  if (!refreshIntervalHours || refreshIntervalHours <= 0) return null;
  const clamped = Math.max(1, Math.min(24 * 365, Math.round(refreshIntervalHours)));
  return new Date(fromDate.getTime() + clamped * 3600 * 1000).toISOString();
}

function normalizeTags(tags?: string[] | string): string[] {
  const arr = Array.isArray(tags)
    ? tags
    : typeof tags === 'string'
      ? tags.split(',')
      : [];
  const cleaned = arr
    .map((t) => String(t).trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(cleaned)).slice(0, 30);
}

async function archiveBlobFailOpen(
  key: string,
  body: Buffer,
  contentType: string,
): Promise<string | null> {
  try {
    const storage = getBlobStorage();
    return await storage.putObject(key, body, contentType);
  } catch (err) {
    logger.warn('RAG blob archival failed (fail-open)', errorFields(err));
    return null;
  }
}

async function deleteBlobFailOpen(key: string | null | undefined): Promise<void> {
  if (!key) return;
  try {
    const storage = getBlobStorage();
    await storage.deleteObject(key);
  } catch {
    // ignore fail-open
  }
}

/** Upper bound (ms) on the embedding/indexing phase of a `rsch_rag_store` upsert. */
export function getRagIndexTimeoutMs(): number {
  return Math.max(1, getEnvInt('AF_RSCH_RAG_INDEX_TIMEOUT_MS', 15_000) ?? 15_000);
}

/**
 * Persists the document record and its markdown blob without embedding/indexing
 * chunks. Used as the fast, bounded-latency fallback when the embedding phase
 * would exceed the MCP client's timeout window.
 */
async function prepareDocumentRecordFast(
  doc: ResearchDocumentRecord,
): Promise<ResearchDocumentRecord> {
  const mdKey = await archiveBlobFailOpen(
    `rag/${doc.collectionId}/${doc.id}/content.md`,
    Buffer.from(doc.markdown, 'utf8'),
    'text/markdown; charset=utf-8',
  );
  return {
    ...doc,
    s3MarkdownKey: mdKey ?? doc.s3MarkdownKey,
    chunkCount: 0,
    updatedAt: new Date().toISOString(),
  };
}

/** Detached, serialized background re-indexing queue (fail-open, idempotent). */
let deferredIndexQueue: Promise<void> = Promise.resolve();

function scheduleDeferredIndex(doc: ResearchDocumentRecord): void {
  deferredIndexQueue = deferredIndexQueue
    .catch(() => undefined)
    .then(() => indexDocumentMarkdown(doc))
    .then(
      () => undefined,
      (err) => {
        logger.warn('deferred RAG indexing failed', {
          documentId: doc.id,
          ...errorFields(err),
        });
      },
    );
}

export async function ensureDefaultCollection(
  actor: RagActor,
): Promise<ResearchCollectionRecord> {
  const tenantId = normalizeTenantId(actor.tenantId);
  const existing = await ragRepo.getCollectionBySlug('general', tenantId);
  if (existing && canReadCollection(existing, actor)) {
    return existing;
  }

  const all = await ragRepo.listCollections(tenantId);
  const accessible = all.find((c) => canWriteCollection(c, actor));
  if (accessible) return accessible;

  const now = new Date().toISOString();
  const created: ResearchCollectionRecord = {
    id: crypto.randomUUID(),
    slug: existing ? `personal-${crypto.randomBytes(3).toString('hex')}` : 'general',
    name: existing ? 'My Research' : 'General Research',
    description: 'Default research knowledge base collection.',
    ownerUserId: actor.userId,
    visibility: existing ? 'private' : 'shared',
    allowedGroups: [],
    tenantId,
    createdAt: now,
    updatedAt: now,
  };
  await ragRepo.createCollection(created);
  return created;
}

export async function resolveCollectionForWrite(
  collectionIdOrSlug: string | undefined | null,
  actor: RagActor,
): Promise<ResearchCollectionRecord> {
  if (!collectionIdOrSlug || !collectionIdOrSlug.trim()) {
    return ensureDefaultCollection(actor);
  }
  const key = collectionIdOrSlug.trim();
  const tenantId = normalizeTenantId(actor.tenantId);
  const col =
    (await ragRepo.getCollectionById(key, tenantId)) ||
    (await ragRepo.getCollectionBySlug(key, tenantId));
  if (!col) {
    throw new PublicError(404, 'not_found', `Collection not found: ${key}`);
  }
  if (!canWriteCollection(col, actor)) {
    throw new PublicError(403, 'forbidden', 'Forbidden: no write access to this collection');
  }
  return col;
}

export async function listAccessibleCollections(
  actor: RagActor,
): Promise<ResearchCollectionRecord[]> {
  const all = await ragRepo.listCollections(normalizeTenantId(actor.tenantId));
  return all.filter((c) => canReadCollection(c, actor));
}

export async function createCollection(
  input: {
    name: string;
    slug?: string;
    description?: string;
    visibility?: CollectionVisibility;
    allowedGroups?: string[];
  },
  actor: RagActor,
): Promise<ResearchCollectionRecord> {
  const name = (input.name || '').trim();
  if (!name) throw new PublicError(400, 'invalid_request', 'Collection name is required');

  const tenantId = normalizeTenantId(actor.tenantId);
  let slug = slugifyCollectionName(input.slug || name);
  const existing = await ragRepo.getCollectionBySlug(slug, tenantId);
  if (existing) {
    slug = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
  }

  const visibility: CollectionVisibility =
    input.visibility === 'shared' ||
    input.visibility === 'group' ||
    input.visibility === 'private'
      ? input.visibility
      : 'private';

  const now = new Date().toISOString();
  const record: ResearchCollectionRecord = {
    id: crypto.randomUUID(),
    slug,
    name,
    description: (input.description || '').trim(),
    ownerUserId: actor.userId,
    visibility,
    allowedGroups:
      visibility === 'group'
        ? Array.from(
            new Set(
              (input.allowedGroups || [])
                .map((g) => g.trim())
                .filter(Boolean),
            ),
          )
        : [],
    tenantId,
    createdAt: now,
    updatedAt: now,
  };

  return ragRepo.createCollection(record);
}

export async function updateCollection(
  id: string,
  patch: {
    name?: string;
    description?: string;
    visibility?: CollectionVisibility;
    allowedGroups?: string[];
  },
  actor: RagActor,
): Promise<ResearchCollectionRecord> {
  const col = await ragRepo.getCollectionById(id, normalizeTenantId(actor.tenantId));
  if (!col) throw new PublicError(404, 'not_found', 'Collection not found');
  if (!canManageCollection(col, actor)) {
    throw new PublicError(
      403,
      'forbidden',
      'Forbidden: only the owner or an admin can edit this collection',
    );
  }

  const nextVisibility = patch.visibility ?? col.visibility;
  const next: Partial<ResearchCollectionRecord> = {
    name: patch.name?.trim() || col.name,
    description:
      patch.description !== undefined ? patch.description.trim() : col.description,
    visibility: nextVisibility,
    allowedGroups:
      nextVisibility === 'group'
        ? (patch.allowedGroups ?? col.allowedGroups)
            .map((g) => g.trim())
            .filter(Boolean)
        : [],
    updatedAt: new Date().toISOString(),
  };

  await ragRepo.updateCollection(id, next);
  return { ...col, ...next };
}

export async function deleteCollection(
  id: string,
  actor: RagActor,
): Promise<void> {
  const tenantId = normalizeTenantId(actor.tenantId);
  const col = await ragRepo.getCollectionById(id, tenantId);
  if (!col) throw new PublicError(404, 'not_found', 'Collection not found');
  if (!canManageCollection(col, actor)) {
    throw new PublicError(
      403,
      'forbidden',
      'Forbidden: only the owner or an admin can delete this collection',
    );
  }

  const docs = await ragRepo.listDocumentsByCollectionIds([id], 5000, tenantId);
  await ragRepo.deleteCollection(id);

  for (const d of docs) {
    await deleteBlobFailOpen(d.s3RawKey);
    await deleteBlobFailOpen(d.s3MarkdownKey);
  }
}

export async function listAccessibleDocuments(
  opts: {
    collectionId?: string | null;
    kind?: string | null;
    tag?: string | null;
    limit?: number;
  },
  actor: RagActor,
): Promise<ResearchDocumentRecord[]> {
  const cols = await listAccessibleCollections(actor);
  let targetIds = cols.map((c) => c.id);

  if (opts.collectionId) {
    const matched = cols.find(
      (c) => c.id === opts.collectionId || c.slug === opts.collectionId,
    );
    if (!matched) return [];
    targetIds = [matched.id];
  }

  const docs = await ragRepo.listDocumentsByCollectionIds(
    targetIds,
    opts.limit ?? 200,
    normalizeTenantId(actor.tenantId),
  );

  return docs.filter((d) => {
    if (opts.kind && d.kind !== opts.kind) return false;
    if (opts.tag && !d.tags.includes(opts.tag.toLowerCase())) return false;
    return true;
  });
}

export async function getAccessibleDocument(
  id: string,
  actor: RagActor,
): Promise<{
  document: ResearchDocumentRecord;
  collection: ResearchCollectionRecord;
} | null> {
  const tenantId = normalizeTenantId(actor.tenantId);
  const doc = await ragRepo.getDocumentById(id, tenantId);
  if (!doc) return null;
  const col = await ragRepo.getCollectionById(doc.collectionId, tenantId);
  if (!col || !canReadCollection(col, actor)) return null;
  return { document: doc, collection: col };
}

export async function deleteAccessibleDocument(
  id: string,
  actor: RagActor,
): Promise<void> {
  const tenantId = normalizeTenantId(actor.tenantId);
  const doc = await ragRepo.getDocumentById(id, tenantId);
  if (!doc) throw new PublicError(404, 'not_found', 'Document not found');
  const col = await ragRepo.getCollectionById(doc.collectionId, tenantId);
  if (!col) throw new PublicError(404, 'not_found', 'Collection not found');

  const isDocOwner =
    Boolean(doc.ownerUserId && actor.userId && doc.ownerUserId === actor.userId);
  if (!isDocOwner && !canManageCollection(col, actor)) {
    throw new PublicError(403, 'forbidden', 'Forbidden: cannot delete this document');
  }

  await ragRepo.deleteDocument(id);
  await deleteBlobFailOpen(doc.s3RawKey);
  await deleteBlobFailOpen(doc.s3MarkdownKey);
}

/** A computed write: the record it leaves, and the statements that store it. */
interface PreparedWrite {
  document: ResearchDocumentRecord;
  write: (tx?: TransactionClient) => Promise<void>;
}

async function indexDocumentMarkdown(
  doc: ResearchDocumentRecord,
  overrideEmbedding?: BaseEmbedding<Record<string, unknown>>,
): Promise<ResearchDocumentRecord> {
  const prepared = await prepareIndex(doc, overrideEmbedding);
  await prepared.write();
  return prepared.document;
}

/** Embeds and archives; nothing reaches the database until `write`. */
async function prepareIndex(
  doc: ResearchDocumentRecord,
  overrideEmbedding?: BaseEmbedding<Record<string, unknown>>,
): Promise<PreparedWrite> {
  const chunks = chunkMarkdown(doc.markdown);
  const { vectors, modelName } = await embedTextsForRag(
    chunks.map((c) =>
      c.headingPath ? `${c.headingPath}\n\n${c.content}` : c.content,
    ),
    overrideEmbedding,
  );

  const mdKey = await archiveBlobFailOpen(
    `rag/${doc.collectionId}/${doc.id}/content.md`,
    Buffer.from(doc.markdown, 'utf8'),
    'text/markdown; charset=utf-8',
  );

  const finalDoc: ResearchDocumentRecord = {
    ...doc,
    s3MarkdownKey: mdKey ?? doc.s3MarkdownKey,
    embeddingModel: modelName ?? doc.embeddingModel,
    chunkCount: chunks.length,
    updatedAt: new Date().toISOString(),
  };

  return {
    document: finalDoc,
    write: async (tx) => {
      await ragRepo.upsertDocument(finalDoc, tx);
      await ragRepo.replaceDocumentChunks(
        finalDoc.id,
        finalDoc.collectionId,
        chunks.map((c, idx) => ({
          documentId: finalDoc.id,
          collectionId: finalDoc.collectionId,
          chunkIndex: c.chunkIndex,
          headingPath: c.headingPath,
          content: c.content,
          embedding: vectors[idx] || [],
        })),
        tx,
      );
    },
  };
}

export async function ingestReport(
  input: {
    collectionId?: string | null;
    title: string;
    query?: string;
    markdown: string;
    citations?: ResearchCitation[];
    tags?: string[] | string;
    summary?: string | null;
  },
  actor: RagActor,
): Promise<{ document: ResearchDocumentRecord; deduplicated: boolean }> {
  const col = await resolveCollectionForWrite(input.collectionId, actor);
  const title = (input.title || input.query || 'Saved Research Report').trim();
  const body = (input.markdown || '').trim();
  if (!body) throw new PublicError(400, 'invalid_request', 'Report markdown content is required');

  const citations = (input.citations || [])
    .filter((c) => c && typeof c.url === 'string')
    .map((c) => ({
      title: (c.title || c.url).trim(),
      url: c.url.trim(),
    }));

  const fullMarkdown = [
    `# ${title}`,
    input.query && input.query.trim() !== title ? `> Query: ${input.query.trim()}` : '',
    body,
    citations.length > 0
      ? `## Sources\n${citations.map((c, i) => `${i + 1}. [${c.title}](${c.url})`).join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const contentHash = hashContent(fullMarkdown);
  const dup = await ragRepo.findDocumentByContentHash(col.id, contentHash);
  if (dup) {
    return { document: dup, deduplicated: true };
  }

  const now = new Date().toISOString();
  const docId = crypto.randomUUID();
  const rawKey = await archiveBlobFailOpen(
    `rag/${col.id}/${docId}/report.json`,
    Buffer.from(
      JSON.stringify(
        { title, query: input.query, citations, savedAt: now },
        null,
        2,
      ),
      'utf8',
    ),
    'application/json',
  );

  const doc = await indexDocumentMarkdown({
    id: docId,
    collectionId: col.id,
    ownerUserId: actor.userId,
    kind: 'report',
    title,
    sourceUrl: null,
    canonicalUrl: null,
    contentHash,
    markdown: fullMarkdown,
    summary: input.summary?.trim() || body.slice(0, 280),
    tags: normalizeTags(input.tags),
    citations,
    s3RawKey: rawKey,
    s3MarkdownKey: null,
    mimeType: 'text/markdown',
    embeddingModel: null,
    chunkCount: 0,
    refreshIntervalHours: null,
    lastCrawledAt: null,
    nextCrawlAt: null,
    crawlStatus: 'idle',
    crawlError: null,
    tenantId: normalizeTenantId(actor.tenantId),
    createdAt: now,
    updatedAt: now,
  });

  return { document: doc, deduplicated: false };
}

export async function ingestUrl(
  input: {
    collectionId?: string | null;
    url: string;
    title?: string;
    tags?: string[] | string;
    refreshIntervalHours?: number | null;
    bypassCache?: boolean;
    backendOverride?: ScraperBackend;
  },
  actor: RagActor,
): Promise<{
  document: ResearchDocumentRecord;
  deduplicated: boolean;
  unchanged: boolean;
}> {
  const col = await resolveCollectionForWrite(input.collectionId, actor);
  const rawUrl = (input.url || '').trim();
  // 500, not 400: the MCP event ingest delivers a failure like this again.
  const crawlFailed = (err: unknown): never => {
    logger.warn('RAG URL crawl failed', errorFields(err));
    throw new PublicError(500, 'crawl_failed', 'Failed to crawl URL');
  };
  const check = await validateScrapeUrl(rawUrl).catch(crawlFailed);
  if (!check.allowed) {
    throw new PublicError(
      400,
      'invalid_request',
      check.reason || 'URL blocked by SSRF policy',
    );
  }

  const normalizedUrl = check.normalizedUrl || rawUrl;
  const canonicalUrl = canonicalizeUrl(normalizedUrl);
  const scraped = await Scraper.scrapeRich(normalizedUrl, {
    bypassCache: input.bypassCache,
    backendOverride: input.backendOverride,
  }).catch(crawlFailed);

  if (scraped.backend === 'blocked' || scraped.backend === 'error') {
    logger.warn('RAG URL crawl failed', {
      detail: scrapeErrorDetail(scraped.metadata.fallbackReason || scraped.markdown),
    });
    throw new PublicError(400, 'crawl_failed', 'Failed to crawl URL');
  }

  const markdown = (scraped.markdown || scraped.text || '').trim();
  if (!markdown) throw new PublicError(400, 'invalid_request', 'Scraped page contained no text');

  const contentHash = hashContent(markdown);
  const now = new Date();
  const nowIso = now.toISOString();
  const refreshHours =
    input.refreshIntervalHours && input.refreshIntervalHours > 0
      ? Math.round(input.refreshIntervalHours)
      : null;

  const existing = await ragRepo.findDocumentByCanonicalUrl(col.id, canonicalUrl);
  if (existing && existing.contentHash === contentHash) {
    const nextInterval = refreshHours ?? existing.refreshIntervalHours;
    const updated: ResearchDocumentRecord = {
      ...existing,
      title: input.title?.trim() || existing.title,
      tags:
        input.tags !== undefined
          ? normalizeTags([...existing.tags, ...normalizeTags(input.tags)])
          : existing.tags,
      refreshIntervalHours: nextInterval,
      lastCrawledAt: nowIso,
      nextCrawlAt: computeNextCrawlAt(nextInterval, now),
      crawlStatus: 'unchanged',
      crawlError: null,
      updatedAt: nowIso,
    };
    await ragRepo.upsertDocument(updated);
    return { document: updated, deduplicated: true, unchanged: true };
  }

  const docId = existing?.id || crypto.randomUUID();
  let s3RawKey = existing?.s3RawKey ?? null;
  if (scraped.pdfBuffer) {
    s3RawKey =
      (await archiveBlobFailOpen(
        `rag/${col.id}/${docId}/source.pdf`,
        scraped.pdfBuffer,
        'application/pdf',
      )) ?? s3RawKey;
  } else if (scraped.rawHtml) {
    s3RawKey =
      (await archiveBlobFailOpen(
        `rag/${col.id}/${docId}/snapshot.html`,
        Buffer.from(scraped.rawHtml, 'utf8'),
        'text/html; charset=utf-8',
      )) ?? s3RawKey;
  }

  const nextInterval = refreshHours ?? existing?.refreshIntervalHours ?? null;
  const doc = await indexDocumentMarkdown({
    id: docId,
    collectionId: col.id,
    ownerUserId: existing?.ownerUserId ?? actor.userId,
    kind: 'url',
    title: input.title?.trim() || scraped.title || canonicalUrl,
    sourceUrl: normalizedUrl,
    canonicalUrl,
    contentHash,
    markdown,
    summary: markdown.replace(/^#+\s+/gm, '').slice(0, 280),
    tags:
      input.tags !== undefined
        ? normalizeTags(input.tags)
        : existing?.tags ?? [],
    citations: [{ title: scraped.title || canonicalUrl, url: normalizedUrl }],
    s3RawKey,
    s3MarkdownKey: existing?.s3MarkdownKey ?? null,
    mimeType: scraped.metadata.contentType || 'text/markdown',
    embeddingModel: existing?.embeddingModel ?? null,
    chunkCount: 0,
    refreshIntervalHours: nextInterval,
    lastCrawledAt: nowIso,
    nextCrawlAt: computeNextCrawlAt(nextInterval, now),
    crawlStatus: 'ok',
    crawlError: null,
    tenantId: normalizeTenantId(actor.tenantId),
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  });

  return { document: doc, deduplicated: Boolean(existing), unchanged: false };
}

export async function recrawlDocument(
  documentId: string,
  actor: RagActor,
): Promise<{
  document: ResearchDocumentRecord;
  unchanged: boolean;
}> {
  const tenantId = normalizeTenantId(actor.tenantId);
  const existing = await ragRepo.getDocumentById(documentId, tenantId);
  if (!existing) throw new PublicError(404, 'not_found', 'Document not found');
  const col = await ragRepo.getCollectionById(existing.collectionId, tenantId);
  if (!col || !canWriteCollection(col, actor)) {
    throw new PublicError(403, 'forbidden', 'Forbidden: cannot recrawl this document');
  }
  if (!existing.sourceUrl) {
    throw new PublicError(400, 'invalid_request', 'Document has no source URL to recrawl');
  }

  const now = new Date();
  const nowIso = now.toISOString();
  try {
    const res = await ingestUrl(
      {
        collectionId: existing.collectionId,
        url: existing.sourceUrl,
        title: existing.title,
        tags: existing.tags,
        refreshIntervalHours: existing.refreshIntervalHours,
        bypassCache: true,
      },
      actor,
    );
    return { document: res.document, unchanged: res.unchanged };
  } catch (err: unknown) {
    if (!isPublicError(err)) logger.warn('RAG URL recrawl failed', errorFields(err));
    const failed: ResearchDocumentRecord = {
      ...existing,
      lastCrawledAt: nowIso,
      nextCrawlAt: computeNextCrawlAt(existing.refreshIntervalHours, now),
      crawlStatus: 'error',
      crawlError: isPublicError(err) ? err.message : 'Failed to crawl URL',
      updatedAt: nowIso,
    };
    await ragRepo.upsertDocument(failed);
    throw err;
  }
}

async function extractTextFromFileBuffer(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
): Promise<string> {
  const lowerMime = (mimeType || '').toLowerCase();
  const ext = (fileName.split('.').pop() || '').toLowerCase();

  if (
    lowerMime === 'text/markdown' ||
    lowerMime === 'text/plain' ||
    ext === 'md' ||
    ext === 'txt'
  ) {
    return buffer.toString('utf8');
  }

  if (lowerMime === 'application/pdf' || ext === 'pdf') {
    const pdf = new PDFParse({ data: buffer, CanvasFactory });
    const parsed = await pdf.getText();
    let text = (parsed.text || '').trim();
    if (text.length < 20) {
      const ocr = await extractTextWithOcr(buffer, 'application/pdf');
      if (ocr) text = ocr.trim();
    }
    return text;
  }

  if (
    lowerMime ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    ext === 'docx'
  ) {
    const tmpFile = path.join(
      os.tmpdir(),
      `af-rsch-rag-${crypto.randomBytes(8).toString('hex')}.docx`,
    );
    fs.writeFileSync(tmpFile, buffer);
    try {
      const parsed = await officeParser.parseOffice(tmpFile);
      return (await parsed.to('text')).value;
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }

  if (lowerMime.startsWith('image/')) {
    const ocr = await extractTextWithOcr(buffer, lowerMime);
    return ocr || `[Image: ${fileName}. OCR unavailable or returned no text.]`;
  }

  if (lowerMime.startsWith('audio/')) {
    const stt = await transcribeAudio(buffer, fileName, lowerMime);
    return (
      stt?.text || `[Audio: ${fileName}. STT unavailable or returned no text.]`
    );
  }

  throw new PublicError(400, 'unsupported_file_type', `Unsupported file type: ${mimeType || ext}`);
}

export async function ingestFile(
  input: {
    collectionId?: string | null;
    fileName: string;
    mimeType: string;
    buffer: Buffer;
    title?: string;
    tags?: string[] | string;
  },
  actor: RagActor,
): Promise<{ document: ResearchDocumentRecord; deduplicated: boolean }> {
  const col = await resolveCollectionForWrite(input.collectionId, actor);
  const extracted = (
    await extractTextFromFileBuffer(input.buffer, input.fileName, input.mimeType)
  ).trim();
  if (!extracted) {
    throw new PublicError(400, 'invalid_request', `No text could be extracted from "${input.fileName}"`);
  }

  const contentHash = hashContent(extracted);
  const dup = await ragRepo.findDocumentByContentHash(col.id, contentHash);
  if (dup) {
    return { document: dup, deduplicated: true };
  }

  const docId = crypto.randomUUID();
  const ext = (input.fileName.split('.').pop() || 'bin').toLowerCase();
  const rawKey = await archiveBlobFailOpen(
    `rag/${col.id}/${docId}/raw.${ext}`,
    input.buffer,
    input.mimeType || 'application/octet-stream',
  );

  const now = new Date().toISOString();
  const doc = await indexDocumentMarkdown({
    id: docId,
    collectionId: col.id,
    ownerUserId: actor.userId,
    kind: 'file',
    title: input.title?.trim() || input.fileName,
    sourceUrl: null,
    canonicalUrl: null,
    contentHash,
    markdown: extracted,
    summary: extracted.replace(/^#+\s+/gm, '').slice(0, 280),
    tags: normalizeTags(input.tags),
    citations: [],
    s3RawKey: rawKey,
    s3MarkdownKey: null,
    mimeType: input.mimeType || 'application/octet-stream',
    embeddingModel: null,
    chunkCount: 0,
    refreshIntervalHours: null,
    lastCrawledAt: null,
    nextCrawlAt: null,
    crawlStatus: 'idle',
    crawlError: null,
    tenantId: normalizeTenantId(actor.tenantId),
    createdAt: now,
    updatedAt: now,
  });

  return { document: doc, deduplicated: false };
}

function getRagIdempotencyTtlSeconds(): number {
  return Math.max(1, getEnvInt('AF_RSCH_RAG_IDEMPOTENCY_TTL_SECONDS', 86_400) ?? 86_400);
}

function computeNoteIdempotencyFingerprint(payload: {
  id: string | null;
  collectionId: string;
  title: string;
  markdown: string;
  sourceUrl: string | null;
  tags: string[] | null;
  summary: string | null;
}): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex');
}

export async function upsertNote(
  input: {
    id?: string;
    collectionId?: string | null;
    title: string;
    markdown: string;
    sourceUrl?: string | null;
    tags?: string[] | string;
    summary?: string | null;
    idempotencyKey?: string | null;
    boundedIndexing?: boolean;
    /** Skip the content-hash match, so that a note without `id` or `sourceUrl` is new. */
    alwaysCreate?: boolean;
  },
  actor: RagActor,
): Promise<{
  document: ResearchDocumentRecord;
  deduplicated: boolean;
  indexing: 'complete' | 'deferred';
}> {
  const tenantId = normalizeTenantId(actor.tenantId);
  const col = await resolveCollectionForWrite(input.collectionId, actor);
  const title = (input.title || '').trim();
  const markdown = (input.markdown || '').trim();
  if (!title) throw new PublicError(400, 'invalid_request', 'Note title is required');
  if (!markdown) throw new PublicError(400, 'invalid_request', 'Note markdown is required');

  const canonicalUrl = input.sourceUrl ? canonicalizeUrl(input.sourceUrl) : null;
  const contentHash = hashContent(markdown);
  const idempotencyKey = (input.idempotencyKey || '').trim() || null;

  type Result = {
    document: ResearchDocumentRecord;
    deduplicated: boolean;
    indexing: 'complete' | 'deferred';
  };
  type Prepared = {
    result: Result;
    write?: PreparedWrite['write'];
    afterCommit?: () => void;
  };

  const prepareUpsert = async (): Promise<Prepared> => {
    let existing: ResearchDocumentRecord | null = null;
    if (input.id) {
      existing = await ragRepo.getDocumentById(input.id, tenantId);
      if (existing && existing.collectionId !== col.id) {
        const existingCol = await ragRepo.getCollectionById(existing.collectionId, tenantId);
        if (!existingCol || !canWriteCollection(existingCol, actor)) {
          throw new PublicError(403, 'forbidden', 'Forbidden');
        }
      }
    } else if (canonicalUrl) {
      existing = await ragRepo.findDocumentByCanonicalUrl(col.id, canonicalUrl);
    }

    if (!existing && !input.alwaysCreate) {
      const dup = await ragRepo.findDocumentByContentHash(col.id, contentHash);
      if (dup) {
        return { result: { document: dup, deduplicated: true, indexing: 'complete' } };
      }
    }

    const now = new Date().toISOString();
    const doc: ResearchDocumentRecord = {
      id: existing?.id || crypto.randomUUID(),
      collectionId: col.id,
      ownerUserId: existing?.ownerUserId ?? actor.userId,
      kind: 'note',
      title,
      sourceUrl: input.sourceUrl?.trim() || existing?.sourceUrl || null,
      canonicalUrl,
      contentHash,
      markdown,
      summary: input.summary?.trim() || markdown.replace(/^#+\s+/gm, '').slice(0, 280),
      tags:
        input.tags !== undefined
          ? normalizeTags(input.tags)
          : existing?.tags ?? [],
      citations: input.sourceUrl
        ? [{ title, url: input.sourceUrl.trim() }]
        : existing?.citations ?? [],
      s3RawKey: existing?.s3RawKey ?? null,
      s3MarkdownKey: existing?.s3MarkdownKey ?? null,
      mimeType: 'text/markdown',
      embeddingModel: existing?.embeddingModel ?? null,
      chunkCount: 0,
      refreshIntervalHours: null,
      lastCrawledAt: null,
      nextCrawlAt: null,
      crawlStatus: 'idle',
      crawlError: null,
      tenantId,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    const indexed = ({ document, write }: PreparedWrite): Prepared => ({
      result: { document, deduplicated: Boolean(existing), indexing: 'complete' },
      write,
    });

    if (input.boundedIndexing) {
      const timeoutMs = getRagIndexTimeoutMs();
      const indexing = prepareIndex(doc);
      const result = await Promise.race([
        indexing.then((p) => ({ timedOut: false as const, prepared: p })),
        new Promise<{ timedOut: true }>((resolve) => {
          const timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
          indexing.catch(() => undefined).then(() => clearTimeout(timer));
        }),
      ]);

      if (!result.timedOut) return indexed(result.prepared);

      // Bounded latency: persist the record now (fast) and defer slow embedding.
      const persisted = await prepareDocumentRecordFast(doc);
      return {
        result: { document: persisted, deduplicated: Boolean(existing), indexing: 'deferred' },
        write: (tx) => ragRepo.upsertDocument(persisted, tx),
        afterCommit: () => scheduleDeferredIndex(persisted),
      };
    }

    return indexed(await prepareIndex(doc));
  };

  if (!idempotencyKey) {
    const prepared = await prepareUpsert();
    await prepared.write?.();
    prepared.afterCommit?.();
    return prepared.result;
  }

  const identity = getActorOwnerSubject(actor);
  const actorKey = identity ?? `key:${actor.keyId ?? 'anonymous'}`;
  const scopedKey = JSON.stringify([tenantId, actorKey, idempotencyKey]);
  const fingerprint = computeNoteIdempotencyFingerprint({
    id: input.id ?? null,
    collectionId: col.id,
    title,
    markdown,
    sourceUrl: canonicalUrl ?? (input.sourceUrl?.trim() || null),
    tags: input.tags !== undefined ? normalizeTags(input.tags) : null,
    summary: input.summary?.trim() || null,
  });
  const client = await ragRepo.getIdempotencyClient();
  // Runs `fn` and records its reply in one transaction, once per key.
  const once = (fn: (tx: TransactionClient) => Promise<Result>) =>
    withTransaction(client, (tx) =>
      idempotentInTransaction<Result>(
        tx,
        {
          key: scopedKey,
          fingerprint,
          ttlSeconds: getRagIdempotencyTtlSeconds(),
        },
        () => fn(tx),
      ),
    );

  // Ask for a stored reply first, so that a repeat does not embed again. The
  // throw rolls the claim back; embedding then runs outside any transaction.
  const unclaimed = new Error('unclaimed');
  try {
    const replay = await once(async () => {
      // A key stored in the service's own table before core kept them.
      const prior = await ragRepo.findDocumentByIdempotencyKey(
        tenantId,
        actorKey,
        idempotencyKey,
      );
      if (!prior) throw unclaimed;
      return { document: prior, deduplicated: true, indexing: 'complete' };
    });
    return { ...replay, deduplicated: true };
  } catch (err) {
    if (err !== unclaimed) throw err;
  }
  const prepared = await prepareUpsert();
  let executed = false;
  const result = await once(async (tx) => {
    executed = true;
    await prepared.write?.(tx);
    return prepared.result;
  });
  if (!executed) return { ...result, deduplicated: true };
  prepared.afterCommit?.();
  return result;
}

function lexicalScoreInMemory(query: string, text: string): number {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return 0;

  const hay = text.toLowerCase();
  let matched = 0;
  let freq = 0;
  for (const tok of tokens) {
    if (hay.includes(tok)) {
      matched++;
      const occurrences = hay.split(tok).length - 1;
      freq += Math.min(occurrences, 5);
    }
  }
  if (matched === 0) return 0;
  const coverage = matched / tokens.length;
  return coverage * 0.7 + Math.min(1, freq / (tokens.length * 3)) * 0.3;
}

export async function searchRag(
  input: {
    query: string;
    collectionId?: string | null;
    collectionSlug?: string | null;
    tags?: string[];
    topK?: number;
    overrideEmbedding?: BaseEmbedding<Record<string, unknown>>;
  },
  actor: RagActor,
): Promise<{ hits: RagSearchHit[]; reranked: boolean }> {
  const query = (input.query || '').trim();
  if (!query) return { hits: [], reranked: false };

  const topK = Math.max(1, Math.min(30, input.topK ?? 8));
  const accessibleCols = await listAccessibleCollections(actor);
  const colMap = new Map(accessibleCols.map((c) => [c.id, c]));

  let targetCols = accessibleCols;
  if (input.collectionId || input.collectionSlug) {
    const key = (input.collectionId || input.collectionSlug || '').trim();
    targetCols = accessibleCols.filter((c) => c.id === key || c.slug === key);
  }
  const collectionIds = targetCols.map((c) => c.id);
  if (collectionIds.length === 0) return { hits: [], reranked: false };

  // Compute query embedding (fail-open to lexical-only if unavailable)
  const { vectors } = await embedTextsForRag([query], input.overrideEmbedding);
  const queryVec = vectors[0] || [];

  const [pgDense, pgLexical] = await Promise.all([
    queryVec.length > 0
      ? ragRepo.searchChunksPgVector(collectionIds, queryVec, 40)
      : Promise.resolve(null),
    ragRepo.searchChunksPgLexical(collectionIds, query, 40),
  ]);

  let denseHits: DenseOrLexicalChunkHit[] = pgDense ?? [];
  let lexicalHits: DenseOrLexicalChunkHit[] = pgLexical ?? [];

  // Fallback in-memory search for SQLite or non-2560 embeddings
  if (pgDense === null || pgLexical === null) {
    const allChunks = await ragRepo.getChunksByCollectionIds(collectionIds);

    if (pgDense === null && queryVec.length > 0) {
      denseHits = allChunks
        .filter((c) => c.embedding.length === queryVec.length)
        .map((c) => ({
          chunkId: c.id ?? c.chunkIndex,
          documentId: c.documentId,
          collectionId: c.collectionId,
          chunkIndex: c.chunkIndex,
          headingPath: c.headingPath,
          content: c.content,
          score: computeSimilarity(queryVec, c.embedding),
        }))
        .filter((h) => h.score >= 0.35)
        .sort((a, b) => b.score - a.score)
        .slice(0, 40);
    }

    if (pgLexical === null) {
      lexicalHits = allChunks
        .map((c) => ({
          chunkId: c.id ?? c.chunkIndex,
          documentId: c.documentId,
          collectionId: c.collectionId,
          chunkIndex: c.chunkIndex,
          headingPath: c.headingPath,
          content: c.content,
          score: lexicalScoreInMemory(
            query,
            `${c.headingPath} ${c.content}`,
          ),
        }))
        .filter((h) => h.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 40);
    }
  }

  // Reciprocal Rank Fusion (top 40 candidates)
  const rrfK = 60;
  const fused = new Map<
    string,
    { hit: DenseOrLexicalChunkHit; rrfScore: number }
  >();

  const addList = (list: DenseOrLexicalChunkHit[]) => {
    list.forEach((hit, rank) => {
      const key = `${hit.documentId}:${hit.chunkIndex}`;
      const inc = 1 / (rrfK + rank + 1);
      const prev = fused.get(key);
      if (prev) {
        prev.rrfScore += inc;
      } else {
        fused.set(key, { hit, rrfScore: inc });
      }
    });
  };

  addList(denseHits);
  addList(lexicalHits);

  const candidates = Array.from(fused.values())
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, 40);

  if (candidates.length === 0) {
    return { hits: [], reranked: false };
  }

  const docIds = Array.from(new Set(candidates.map((c) => c.hit.documentId)));
  const docMap = await ragRepo.getDocumentsByIds(
    docIds,
    normalizeTenantId(actor.tenantId),
  );
  const requiredTags = normalizeTags(input.tags);

  const enriched: RagSearchHit[] = [];
  for (const { hit, rrfScore } of candidates) {
    const doc = docMap.get(hit.documentId);
    const col = colMap.get(hit.collectionId);
    if (!doc || !col) continue;
    if (
      requiredTags.length > 0 &&
      !requiredTags.every((t) => doc.tags.includes(t))
    ) {
      continue;
    }

    enriched.push({
      documentId: doc.id,
      collectionId: col.id,
      collectionSlug: col.slug,
      collectionName: col.name,
      title: doc.title,
      kind: doc.kind,
      headingPath: hit.headingPath,
      sourceUrl: doc.sourceUrl,
      content: hit.content,
      tags: doc.tags,
      score: rrfScore,
      updatedAt: doc.updatedAt,
    });
  }

  if (enriched.length === 0) {
    return { hits: [], reranked: false };
  }

  const { items: finalHits, reranked } = await rerankItems(
    query,
    enriched,
    (h) => `${h.title}${h.headingPath ? ` — ${h.headingPath}` : ''}\n${h.content}`,
    topK,
  );

  return {
    hits: finalHits.slice(0, topK),
    reranked,
  };
}

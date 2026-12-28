import { and, asc, desc, eq, inArray, lte } from 'drizzle-orm';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { idempotencyMigrations, runAdvisoryMigrations } from '@agent-fabric/core/db';
import { createSqlIdempotencyStore } from '@agent-fabric/core/ops';
import {
  connectDb,
  getCoreDbClient,
  getDbBackend,
  getPgDb,
  getPgPool,
  getPgReadDb,
  getSqliteDb,
  getSqliteInstance,
} from '../db/client';
import { PGVECTOR_HALFVEC_DIMS } from '../db/migrate';
import {
  researchChunks,
  researchCollections,
  researchDocuments,
  researchIdempotencyKeys,
} from '../db/schema.sqlite';
import {
  researchChunksPg,
  researchCollectionsPg,
  researchDocumentsPg,
  researchIdempotencyKeysPg,
} from '../db/schema.pg';
import type {
  ResearchChunkRecord,
  ResearchCollectionRecord,
  ResearchDocumentRecord,
} from './types';

const idempotencyStores = new WeakMap<
  object,
  Promise<ReturnType<typeof createSqlIdempotencyStore>>
>();

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function toNullableIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return toIso(value);
}

function toDbDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toNullableDbDate(
  value: Date | string | null | undefined,
): Date | null {
  if (value === null || value === undefined) return null;
  return toDbDate(value);
}

function mapCollection(row: any): ResearchCollectionRecord {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    ownerUserId: row.ownerUserId ?? null,
    visibility: row.visibility || 'private',
    allowedGroups: Array.isArray(row.allowedGroups) ? row.allowedGroups : [],
    tenantId: normalizeTenantId(row.tenantId),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

function mapDocument(row: any): ResearchDocumentRecord {
  return {
    id: row.id,
    collectionId: row.collectionId,
    ownerUserId: row.ownerUserId ?? null,
    kind: row.kind || 'note',
    title: row.title,
    sourceUrl: row.sourceUrl ?? null,
    canonicalUrl: row.canonicalUrl ?? null,
    contentHash: row.contentHash,
    markdown: row.markdown,
    summary: row.summary ?? null,
    tags: Array.isArray(row.tags) ? row.tags : [],
    citations: Array.isArray(row.citations) ? row.citations : [],
    s3RawKey: row.s3RawKey ?? null,
    s3MarkdownKey: row.s3MarkdownKey ?? null,
    mimeType: row.mimeType ?? null,
    embeddingModel: row.embeddingModel ?? null,
    chunkCount: Number(row.chunkCount ?? 0),
    refreshIntervalHours:
      row.refreshIntervalHours !== null && row.refreshIntervalHours !== undefined
        ? Number(row.refreshIntervalHours)
        : null,
    lastCrawledAt: toNullableIso(row.lastCrawledAt),
    nextCrawlAt: toNullableIso(row.nextCrawlAt),
    crawlStatus: row.crawlStatus || 'idle',
    crawlError: row.crawlError ?? null,
    tenantId: normalizeTenantId(row.tenantId),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

export type DenseOrLexicalChunkHit = {
  chunkId: number;
  documentId: string;
  collectionId: string;
  chunkIndex: number;
  headingPath: string;
  content: string;
  score: number;
};

export const ragRepo = {
  async listCollections(tenantId?: string): Promise<ResearchCollectionRecord[]> {
    await connectDb();
    const resolvedTenant =
      tenantId !== undefined ? normalizeTenantId(tenantId) : null;
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const baseQuery = db.select().from(researchCollectionsPg);
      const rows = await (
        resolvedTenant !== null
          ? baseQuery.where(eq(researchCollectionsPg.tenantId, resolvedTenant))
          : baseQuery
      ).orderBy(desc(researchCollectionsPg.updatedAt));
      const pool = getPgPool();
      const counts = resolvedTenant !== null
        ? await pool.query(
            'SELECT collection_id, COUNT(*)::int AS cnt FROM research_documents WHERE tenant_id = $1 GROUP BY collection_id',
            [resolvedTenant],
          )
        : await pool.query(
            'SELECT collection_id, COUNT(*)::int AS cnt FROM research_documents GROUP BY collection_id',
          );
      const countMap = new Map<string, number>();
      for (const r of counts.rows) {
        countMap.set(r.collection_id, Number(r.cnt));
      }
      return rows.map((r) => ({
        ...mapCollection(r),
        documentCount: countMap.get(r.id) ?? 0,
      }));
    }

    const db = getSqliteDb();
    const baseQuery = db.select().from(researchCollections);
    const rows = await (
      resolvedTenant !== null
        ? baseQuery.where(eq(researchCollections.tenantId, resolvedTenant))
        : baseQuery
    ).orderBy(desc(researchCollections.updatedAt));
    const sqlite = getSqliteInstance();
    const counts = (
      resolvedTenant !== null
        ? sqlite
            .prepare(
              'SELECT collectionId, COUNT(*) AS cnt FROM research_documents WHERE tenant_id = ? GROUP BY collectionId',
            )
            .all(resolvedTenant)
        : sqlite
            .prepare(
              'SELECT collectionId, COUNT(*) AS cnt FROM research_documents GROUP BY collectionId',
            )
            .all()
    ) as { collectionId: string; cnt: number }[];
    const countMap = new Map(counts.map((c) => [c.collectionId, Number(c.cnt)]));
    return rows.map((r) => ({
      ...mapCollection(r),
      documentCount: countMap.get(r.id) ?? 0,
    }));
  },

  async getCollectionById(
    id: string,
    tenantId?: string,
  ): Promise<ResearchCollectionRecord | null> {
    await connectDb();
    const resolvedTenant =
      tenantId !== undefined ? normalizeTenantId(tenantId) : null;
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchCollectionsPg)
        .where(
          resolvedTenant !== null
            ? and(
                eq(researchCollectionsPg.id, id),
                eq(researchCollectionsPg.tenantId, resolvedTenant),
              )
            : eq(researchCollectionsPg.id, id),
        )
        .limit(1);
      return rows[0] ? mapCollection(rows[0]) : null;
    }
    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchCollections)
      .where(
        resolvedTenant !== null
          ? and(
              eq(researchCollections.id, id),
              eq(researchCollections.tenantId, resolvedTenant),
            )
          : eq(researchCollections.id, id),
      )
      .limit(1);
    return rows[0] ? mapCollection(rows[0]) : null;
  },

  async getCollectionBySlug(
    slug: string,
    tenantId?: string,
  ): Promise<ResearchCollectionRecord | null> {
    await connectDb();
    const resolvedTenant =
      tenantId !== undefined ? normalizeTenantId(tenantId) : null;
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchCollectionsPg)
        .where(
          resolvedTenant !== null
            ? and(
                eq(researchCollectionsPg.slug, slug),
                eq(researchCollectionsPg.tenantId, resolvedTenant),
              )
            : eq(researchCollectionsPg.slug, slug),
        )
        .limit(1);
      return rows[0] ? mapCollection(rows[0]) : null;
    }
    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchCollections)
      .where(
        resolvedTenant !== null
          ? and(
              eq(researchCollections.slug, slug),
              eq(researchCollections.tenantId, resolvedTenant),
            )
          : eq(researchCollections.slug, slug),
      )
      .limit(1);
    return rows[0] ? mapCollection(rows[0]) : null;
  },

  async createCollection(
    col: ResearchCollectionRecord,
  ): Promise<ResearchCollectionRecord> {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db.insert(researchCollectionsPg).values({
        id: col.id,
        slug: col.slug,
        name: col.name,
        description: col.description,
        ownerUserId: col.ownerUserId,
        visibility: col.visibility,
        allowedGroups: col.allowedGroups,
        tenantId: normalizeTenantId(col.tenantId),
        createdAt: toDbDate(col.createdAt),
        updatedAt: toDbDate(col.updatedAt),
      });
      return col;
    }
    const db = getSqliteDb();
    await db.insert(researchCollections).values({
      id: col.id,
      slug: col.slug,
      name: col.name,
      description: col.description,
      ownerUserId: col.ownerUserId,
      visibility: col.visibility,
      allowedGroups: col.allowedGroups,
      tenantId: normalizeTenantId(col.tenantId),
      createdAt: toDbDate(col.createdAt),
      updatedAt: toDbDate(col.updatedAt),
    });
    return col;
  },

  async updateCollection(
    id: string,
    patch: Partial<
      Pick<
        ResearchCollectionRecord,
        'name' | 'description' | 'visibility' | 'allowedGroups' | 'updatedAt'
      >
    >,
  ): Promise<void> {
    await connectDb();
    const { updatedAt, ...rest } = patch;
    const values = {
      ...rest,
      ...(updatedAt !== undefined ? { updatedAt: toDbDate(updatedAt) } : {}),
    };
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .update(researchCollectionsPg)
        .set(values)
        .where(eq(researchCollectionsPg.id, id));
      return;
    }
    const db = getSqliteDb();
    await db
      .update(researchCollections)
      .set(values)
      .where(eq(researchCollections.id, id));
  },

  async deleteCollection(id: string): Promise<void> {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .delete(researchCollectionsPg)
        .where(eq(researchCollectionsPg.id, id));
      return;
    }
    const db = getSqliteDb();
    await db.delete(researchChunks).where(eq(researchChunks.collectionId, id));
    await db
      .delete(researchDocuments)
      .where(eq(researchDocuments.collectionId, id));
    await db
      .delete(researchCollections)
      .where(eq(researchCollections.id, id));
  },

  async listDocumentsByCollectionIds(
    collectionIds: string[],
    limit = 200,
    tenantId?: string,
  ): Promise<ResearchDocumentRecord[]> {
    await connectDb();
    if (collectionIds.length === 0) return [];
    const resolvedTenant =
      tenantId !== undefined ? normalizeTenantId(tenantId) : null;
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchDocumentsPg)
        .where(
          resolvedTenant !== null
            ? and(
                inArray(researchDocumentsPg.collectionId, collectionIds),
                eq(researchDocumentsPg.tenantId, resolvedTenant),
              )
            : inArray(researchDocumentsPg.collectionId, collectionIds),
        )
        .orderBy(desc(researchDocumentsPg.updatedAt))
        .limit(limit);
      return rows.map(mapDocument);
    }
    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchDocuments)
      .where(
        resolvedTenant !== null
          ? and(
              inArray(researchDocuments.collectionId, collectionIds),
              eq(researchDocuments.tenantId, resolvedTenant),
            )
          : inArray(researchDocuments.collectionId, collectionIds),
      )
      .orderBy(desc(researchDocuments.updatedAt))
      .limit(limit);
    return rows.map(mapDocument);
  },

  async getDocumentById(
    id: string,
    tenantId?: string,
  ): Promise<ResearchDocumentRecord | null> {
    await connectDb();
    const resolvedTenant =
      tenantId !== undefined ? normalizeTenantId(tenantId) : null;
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchDocumentsPg)
        .where(
          resolvedTenant !== null
            ? and(
                eq(researchDocumentsPg.id, id),
                eq(researchDocumentsPg.tenantId, resolvedTenant),
              )
            : eq(researchDocumentsPg.id, id),
        )
        .limit(1);
      return rows[0] ? mapDocument(rows[0]) : null;
    }
    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchDocuments)
      .where(
        resolvedTenant !== null
          ? and(
              eq(researchDocuments.id, id),
              eq(researchDocuments.tenantId, resolvedTenant),
            )
          : eq(researchDocuments.id, id),
      )
      .limit(1);
    return rows[0] ? mapDocument(rows[0]) : null;
  },

  async getDocumentsByIds(
    ids: string[],
    tenantId?: string,
  ): Promise<Map<string, ResearchDocumentRecord>> {
    await connectDb();
    const out = new Map<string, ResearchDocumentRecord>();
    if (ids.length === 0) return out;
    const resolvedTenant =
      tenantId !== undefined ? normalizeTenantId(tenantId) : null;
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchDocumentsPg)
        .where(
          resolvedTenant !== null
            ? and(
                inArray(researchDocumentsPg.id, ids),
                eq(researchDocumentsPg.tenantId, resolvedTenant),
              )
            : inArray(researchDocumentsPg.id, ids),
        );
      for (const r of rows) out.set(r.id, mapDocument(r));
      return out;
    }
    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchDocuments)
      .where(
        resolvedTenant !== null
          ? and(
              inArray(researchDocuments.id, ids),
              eq(researchDocuments.tenantId, resolvedTenant),
            )
          : inArray(researchDocuments.id, ids),
      );
    for (const r of rows) out.set(r.id, mapDocument(r));
    return out;
  },

  async findDocumentByCanonicalUrl(
    collectionId: string,
    canonicalUrl: string,
  ): Promise<ResearchDocumentRecord | null> {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchDocumentsPg)
        .where(
          and(
            eq(researchDocumentsPg.collectionId, collectionId),
            eq(researchDocumentsPg.canonicalUrl, canonicalUrl),
          ),
        )
        .limit(1);
      return rows[0] ? mapDocument(rows[0]) : null;
    }
    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchDocuments)
      .where(
        and(
          eq(researchDocuments.collectionId, collectionId),
          eq(researchDocuments.canonicalUrl, canonicalUrl),
        ),
      )
      .limit(1);
    return rows[0] ? mapDocument(rows[0]) : null;
  },

  async findDocumentByContentHash(
    collectionId: string,
    contentHash: string,
  ): Promise<ResearchDocumentRecord | null> {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchDocumentsPg)
        .where(
          and(
            eq(researchDocumentsPg.collectionId, collectionId),
            eq(researchDocumentsPg.contentHash, contentHash),
          ),
        )
        .limit(1);
      return rows[0] ? mapDocument(rows[0]) : null;
    }
    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchDocuments)
      .where(
        and(
          eq(researchDocuments.collectionId, collectionId),
          eq(researchDocuments.contentHash, contentHash),
        ),
      )
      .limit(1);
    return rows[0] ? mapDocument(rows[0]) : null;
  },

  async findDocumentByIdempotencyKey(
    tenantId: string,
    actorKey: string,
    idempotencyKey: string,
  ): Promise<ResearchDocumentRecord | null> {
    await connectDb();
    const resolvedTenant = normalizeTenantId(tenantId);
    try {
      if (getDbBackend() === 'postgres') {
        const db = getPgReadDb();
        const rows = await db
          .select({
            documentId: researchIdempotencyKeysPg.documentId,
          })
          .from(researchIdempotencyKeysPg)
          .where(
            and(
              eq(researchIdempotencyKeysPg.tenantId, resolvedTenant),
              eq(researchIdempotencyKeysPg.actorKey, actorKey),
              eq(researchIdempotencyKeysPg.idempotencyKey, idempotencyKey),
            ),
          )
          .limit(1);
        const docId = rows[0]?.documentId;
        if (!docId) return null;
        return this.getDocumentById(docId, resolvedTenant);
      }
      const db = getSqliteDb();
      const rows = await db
        .select({
          documentId: researchIdempotencyKeys.documentId,
        })
        .from(researchIdempotencyKeys)
        .where(
          and(
            eq(researchIdempotencyKeys.tenantId, resolvedTenant),
            eq(researchIdempotencyKeys.actorKey, actorKey),
            eq(researchIdempotencyKeys.idempotencyKey, idempotencyKey),
          ),
        )
        .limit(1);
      const docId = rows[0]?.documentId;
      if (!docId) return null;
      return this.getDocumentById(docId, resolvedTenant);
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (
        err?.code === '42P01' ||
        msg.includes('no such table') ||
        msg.includes('does not exist')
      ) {
        return null;
      }
      throw err;
    }
  },

  async getIdempotencyStore(): Promise<ReturnType<typeof createSqlIdempotencyStore>> {
    await connectDb();
    const client = getCoreDbClient();
    const connection = client.backend === 'postgres' ? client.pool : client.sqlite;
    let pending = idempotencyStores.get(connection);
    if (!pending) {
      pending = (async () => {
        await runAdvisoryMigrations(client, { migrations: idempotencyMigrations });
        return createSqlIdempotencyStore(client);
      })().catch((err) => {
        idempotencyStores.delete(connection);
        throw err;
      });
      idempotencyStores.set(connection, pending);
    }
    return pending;
  },

  async upsertDocument(doc: ResearchDocumentRecord): Promise<void> {
    await connectDb();
    const lastCrawledAt = toNullableDbDate(doc.lastCrawledAt);
    const nextCrawlAt = toNullableDbDate(doc.nextCrawlAt);
    const createdAt = toDbDate(doc.createdAt);
    const updatedAt = toDbDate(doc.updatedAt);

    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const existing = await db
        .select({ id: researchDocumentsPg.id })
        .from(researchDocumentsPg)
        .where(eq(researchDocumentsPg.id, doc.id))
        .limit(1);
      if (existing.length > 0) {
        await db
          .update(researchDocumentsPg)
          .set({
            collectionId: doc.collectionId,
            kind: doc.kind,
            title: doc.title,
            sourceUrl: doc.sourceUrl,
            canonicalUrl: doc.canonicalUrl,
            contentHash: doc.contentHash,
            markdown: doc.markdown,
            summary: doc.summary,
            tags: doc.tags,
            citations: doc.citations,
            s3RawKey: doc.s3RawKey,
            s3MarkdownKey: doc.s3MarkdownKey,
            mimeType: doc.mimeType,
            embeddingModel: doc.embeddingModel,
            chunkCount: doc.chunkCount,
            refreshIntervalHours: doc.refreshIntervalHours,
            lastCrawledAt,
            nextCrawlAt,
            crawlStatus: doc.crawlStatus,
            crawlError: doc.crawlError,
            updatedAt,
          })
          .where(eq(researchDocumentsPg.id, doc.id));
      } else {
        await db.insert(researchDocumentsPg).values({
          ...doc,
          lastCrawledAt,
          nextCrawlAt,
          createdAt,
          updatedAt,
          tenantId: normalizeTenantId(doc.tenantId),
        });
      }
      await db
        .update(researchCollectionsPg)
        .set({ updatedAt })
        .where(eq(researchCollectionsPg.id, doc.collectionId));
      return;
    }

    const db = getSqliteDb();
    const existing = await db
      .select({ id: researchDocuments.id })
      .from(researchDocuments)
      .where(eq(researchDocuments.id, doc.id))
      .limit(1);
    if (existing.length > 0) {
      await db
        .update(researchDocuments)
        .set({
          collectionId: doc.collectionId,
          kind: doc.kind,
          title: doc.title,
          sourceUrl: doc.sourceUrl,
          canonicalUrl: doc.canonicalUrl,
          contentHash: doc.contentHash,
          markdown: doc.markdown,
          summary: doc.summary,
          tags: doc.tags,
          citations: doc.citations,
          s3RawKey: doc.s3RawKey,
          s3MarkdownKey: doc.s3MarkdownKey,
          mimeType: doc.mimeType,
          embeddingModel: doc.embeddingModel,
          chunkCount: doc.chunkCount,
          refreshIntervalHours: doc.refreshIntervalHours,
          lastCrawledAt,
          nextCrawlAt,
          crawlStatus: doc.crawlStatus,
          crawlError: doc.crawlError,
          updatedAt,
        })
        .where(eq(researchDocuments.id, doc.id));
    } else {
      await db.insert(researchDocuments).values({
        ...doc,
        lastCrawledAt,
        nextCrawlAt,
        createdAt,
        updatedAt,
        tenantId: normalizeTenantId(doc.tenantId),
      });
    }
    await db
      .update(researchCollections)
      .set({ updatedAt })
      .where(eq(researchCollections.id, doc.collectionId));
  },

  async replaceDocumentChunks(
    documentId: string,
    collectionId: string,
    chunks: ResearchChunkRecord[],
  ): Promise<void> {
    await connectDb();
    const now = new Date();

    if (getDbBackend() === 'postgres') {
      const pool = getPgPool();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          'DELETE FROM research_chunks WHERE document_id = $1',
          [documentId],
        );
        for (const c of chunks) {
          const canStoreHalfvec =
            Array.isArray(c.embedding) &&
            c.embedding.length === PGVECTOR_HALFVEC_DIMS;
          const vecLiteral = canStoreHalfvec
            ? `[${c.embedding.join(',')}]`
            : null;
          await client.query(
            `INSERT INTO research_chunks
               (document_id, collection_id, chunk_index, heading_path, content, embedding_json, embedding, created_at)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::halfvec(${PGVECTOR_HALFVEC_DIMS}), $8)`,
            [
              documentId,
              collectionId,
              c.chunkIndex,
              c.headingPath || '',
              c.content,
              JSON.stringify(c.embedding || []),
              vecLiteral,
              now,
            ],
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      return;
    }

    const db = getSqliteDb();
    await db
      .delete(researchChunks)
      .where(eq(researchChunks.documentId, documentId));
    for (const c of chunks) {
      await db.insert(researchChunks).values({
        documentId,
        collectionId,
        chunkIndex: c.chunkIndex,
        headingPath: c.headingPath || '',
        content: c.content,
        embedding: c.embedding || [],
        createdAt: now,
      });
    }
  },

  async deleteDocument(id: string): Promise<void> {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .delete(researchDocumentsPg)
        .where(eq(researchDocumentsPg.id, id));
      return;
    }
    const db = getSqliteDb();
    await db.delete(researchChunks).where(eq(researchChunks.documentId, id));
    await db.delete(researchDocuments).where(eq(researchDocuments.id, id));
  },

  async listDueDocumentsForRecrawl(
    nowIso: string,
    limit = 5,
  ): Promise<ResearchDocumentRecord[]> {
    await connectDb();
    const nowDate = toDbDate(nowIso);
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const rows = await db
        .select()
        .from(researchDocumentsPg)
        .where(
          and(
            eq(researchDocumentsPg.kind, 'url'),
            lte(researchDocumentsPg.nextCrawlAt, nowDate),
          ),
        )
        .orderBy(asc(researchDocumentsPg.nextCrawlAt))
        .limit(limit);
      return rows.map(mapDocument);
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchDocuments)
      .where(
        and(
          eq(researchDocuments.kind, 'url'),
          lte(researchDocuments.nextCrawlAt, nowDate),
        ),
      )
      .orderBy(asc(researchDocuments.nextCrawlAt))
      .limit(limit);
    return rows.map(mapDocument);
  },

  async getChunksByCollectionIds(
    collectionIds: string[],
  ): Promise<ResearchChunkRecord[]> {
    await connectDb();
    if (collectionIds.length === 0) return [];
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchChunksPg)
        .where(inArray(researchChunksPg.collectionId, collectionIds));
      return rows.map((r) => ({
        id: r.id,
        documentId: r.documentId,
        collectionId: r.collectionId,
        chunkIndex: r.chunkIndex,
        headingPath: r.headingPath || '',
        content: r.content,
        embedding: r.embeddingJson || [],
        createdAt: toIso(r.createdAt),
      }));
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchChunks)
      .where(inArray(researchChunks.collectionId, collectionIds));
    return rows.map((r) => ({
      id: r.id,
      documentId: r.documentId,
      collectionId: r.collectionId,
      chunkIndex: r.chunkIndex,
      headingPath: r.headingPath || '',
      content: r.content,
      embedding: r.embedding || [],
      createdAt: toIso(r.createdAt),
    }));
  },

  async searchChunksPgVector(
    collectionIds: string[],
    queryEmbedding: number[],
    topK: number,
  ): Promise<DenseOrLexicalChunkHit[] | null> {
    await connectDb();
    if (
      getDbBackend() !== 'postgres' ||
      collectionIds.length === 0 ||
      queryEmbedding.length !== PGVECTOR_HALFVEC_DIMS
    ) {
      return null;
    }

    try {
      const pool = getPgPool();
      const vecLiteral = `[${queryEmbedding.join(',')}]`;
      const res = await pool.query(
        `SELECT id, document_id, collection_id, chunk_index, heading_path, content,
                1 - (embedding <=> $1::halfvec(${PGVECTOR_HALFVEC_DIMS})) AS score
         FROM research_chunks
         WHERE collection_id = ANY($2::text[]) AND embedding IS NOT NULL
         ORDER BY embedding <=> $1::halfvec(${PGVECTOR_HALFVEC_DIMS}) ASC
         LIMIT $3`,
        [vecLiteral, collectionIds, topK],
      );
      return res.rows
        .map((r) => ({
          chunkId: Number(r.id),
          documentId: r.document_id,
          collectionId: r.collection_id,
          chunkIndex: Number(r.chunk_index),
          headingPath: r.heading_path || '',
          content: r.content,
          score: Number(r.score),
        }))
        .filter((h) => h.score >= 0.35);
    } catch (err) {
      console.warn(
        'pgvector RAG search failed, falling back to in-memory cosine:',
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  },

  async searchChunksPgLexical(
    collectionIds: string[],
    query: string,
    topK: number,
  ): Promise<DenseOrLexicalChunkHit[] | null> {
    await connectDb();
    if (
      getDbBackend() !== 'postgres' ||
      collectionIds.length === 0 ||
      !query.trim()
    ) {
      return null;
    }

    try {
      const pool = getPgPool();
      // Combine full-text ts_rank_cd with pg_trgm similarity (gracefully falling back to tsvector-only if pg_trgm absent)
      try {
        const res = await pool.query(
          `SELECT id, document_id, collection_id, chunk_index, heading_path, content,
                  (ts_rank_cd(tsv, websearch_to_tsquery('english', $1)) * 2.0 +
                   COALESCE(similarity(content, $1), 0)) AS score
           FROM research_chunks
           WHERE collection_id = ANY($2::text[])
             AND (tsv @@ websearch_to_tsquery('english', $1) OR content % $1)
           ORDER BY score DESC
           LIMIT $3`,
          [query, collectionIds, topK],
        );
        return res.rows.map((r) => ({
          chunkId: Number(r.id),
          documentId: r.document_id,
          collectionId: r.collection_id,
          chunkIndex: Number(r.chunk_index),
          headingPath: r.heading_path || '',
          content: r.content,
          score: Number(r.score),
        }));
      } catch {
        const res = await pool.query(
          `SELECT id, document_id, collection_id, chunk_index, heading_path, content,
                  ts_rank_cd(tsv, websearch_to_tsquery('english', $1)) AS score
           FROM research_chunks
           WHERE collection_id = ANY($2::text[])
             AND tsv @@ websearch_to_tsquery('english', $1)
           ORDER BY score DESC
           LIMIT $3`,
          [query, collectionIds, topK],
        );
        return res.rows.map((r) => ({
          chunkId: Number(r.id),
          documentId: r.document_id,
          collectionId: r.collection_id,
          chunkIndex: Number(r.chunk_index),
          headingPath: r.heading_path || '',
          content: r.content,
          score: Number(r.score),
        }));
      }
    } catch (err) {
      console.warn(
        'Postgres lexical RAG search failed, falling back to in-memory lexical:',
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  },
};

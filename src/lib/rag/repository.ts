import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, lte, or } from 'drizzle-orm';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { errorFields, logger } from '../logger';
import {
  idempotencyMigrations,
  runAdvisoryMigrations,
  searchFullText,
  withTransaction,
  type DbClient,
  type TransactionClient,
} from '@agent-fabric/core/db';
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

const idempotencyTables = new WeakMap<object, Promise<void>>();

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

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuidString(value: string): boolean {
  return UUID_RE.test(value);
}

async function resolveCollectionInternalId(
  idOrExternalId: string,
): Promise<string> {
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const rows = await db
      .select({ id: researchCollectionsPg.id })
      .from(researchCollectionsPg)
      .where(
        isUuidString(idOrExternalId)
          ? or(
              eq(researchCollectionsPg.id, idOrExternalId),
              eq(researchCollectionsPg.externalId, idOrExternalId),
            )
          : eq(researchCollectionsPg.externalId, idOrExternalId),
      )
      .limit(1);
    return rows[0]?.id ?? idOrExternalId;
  }
  const db = getSqliteDb();
  const rows = await db
    .select({ id: researchCollections.id })
    .from(researchCollections)
    .where(
      or(
        eq(researchCollections.id, idOrExternalId),
        eq(researchCollections.externalId, idOrExternalId),
      ),
    )
    .limit(1);
  return rows[0]?.id ?? idOrExternalId;
}

async function resolveCollectionInternalIds(
  idsOrExternalIds: string[],
): Promise<string[]> {
  if (idsOrExternalIds.length === 0) return [];
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const uuidIds = idsOrExternalIds.filter(isUuidString);
    const rows = await db
      .select({ id: researchCollectionsPg.id })
      .from(researchCollectionsPg)
      .where(
        uuidIds.length > 0
          ? or(
              inArray(researchCollectionsPg.id, uuidIds),
              inArray(researchCollectionsPg.externalId, idsOrExternalIds),
            )
          : inArray(researchCollectionsPg.externalId, idsOrExternalIds),
      );
    return rows.map((r) => r.id);
  }
  const db = getSqliteDb();
  const rows = await db
    .select({ id: researchCollections.id })
    .from(researchCollections)
    .where(
      or(
        inArray(researchCollections.id, idsOrExternalIds),
        inArray(researchCollections.externalId, idsOrExternalIds),
      ),
    );
  return rows.map((r) => r.id);
}

/** The transaction's drizzle handle, else the given default. */
function pgDbOf(
  tx: TransactionClient | undefined,
  fallback: () => ReturnType<typeof getPgDb>,
): ReturnType<typeof getPgDb> {
  return tx ? (tx.db as unknown as ReturnType<typeof getPgDb>) : fallback();
}

async function resolveDocumentInternalId(
  idOrExternalId: string,
  tx?: TransactionClient,
): Promise<string> {
  if (getDbBackend() === 'postgres') {
    const db = pgDbOf(tx, getPgReadDb);
    const rows = await db
      .select({ id: researchDocumentsPg.id })
      .from(researchDocumentsPg)
      .where(
        isUuidString(idOrExternalId)
          ? or(
              eq(researchDocumentsPg.id, idOrExternalId),
              eq(researchDocumentsPg.externalId, idOrExternalId),
            )
          : eq(researchDocumentsPg.externalId, idOrExternalId),
      )
      .limit(1);
    return rows[0]?.id ?? idOrExternalId;
  }
  const db = getSqliteDb();
  const rows = await db
    .select({ id: researchDocuments.id })
    .from(researchDocuments)
    .where(
      or(
        eq(researchDocuments.id, idOrExternalId),
        eq(researchDocuments.externalId, idOrExternalId),
      ),
    )
    .limit(1);
  return rows[0]?.id ?? idOrExternalId;
}

type RawCollectionRow = {
  id: string;
  externalId?: string | null;
  slug: string;
  name: string;
  description?: string | null;
  ownerUserId?: string | null;
  visibility?: string | null;
  allowedGroups?: unknown;
  tenantId?: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
};

function mapCollection(row: RawCollectionRow): ResearchCollectionRecord {
  return {
    id: row.externalId ?? row.id,
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    ownerUserId: row.ownerUserId ?? null,
    visibility: (row.visibility || 'private') as ResearchCollectionRecord['visibility'],
    allowedGroups: Array.isArray(row.allowedGroups) ? row.allowedGroups : [],
    tenantId: normalizeTenantId(row.tenantId),
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

type RawDocumentRow = {
  id: string;
  externalId?: string | null;
  collectionId: string;
  ownerUserId?: string | null;
  kind?: string | null;
  title: string;
  sourceUrl?: string | null;
  canonicalUrl?: string | null;
  contentHash: string;
  markdown: string;
  summary?: string | null;
  tags?: unknown;
  citations?: unknown;
  s3RawKey?: string | null;
  s3MarkdownKey?: string | null;
  mimeType?: string | null;
  embeddingModel?: string | null;
  chunkCount?: number | null;
  refreshIntervalHours?: number | null;
  lastCrawledAt?: Date | string | null;
  nextCrawlAt?: Date | string | null;
  crawlStatus?: string | null;
  crawlError?: string | null;
  tenantId?: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
};

function mapDocument(row: RawDocumentRow): ResearchDocumentRecord {
  return {
    id: row.externalId ?? row.id,
    collectionId: row.collectionId,
    ownerUserId: row.ownerUserId ?? null,
    kind: (row.kind || 'note') as ResearchDocumentRecord['kind'],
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
    crawlStatus: (row.crawlStatus || 'idle') as ResearchDocumentRecord['crawlStatus'],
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

/**
 * True when `err` or one of its causes reports a missing table. Drizzle wraps
 * the driver error, so the PostgreSQL `42P01` code is on `cause`.
 */
function isMissingTableError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const { code, message, query, cause } = current as {
      code?: unknown;
      message?: unknown;
      query?: unknown;
      cause?: unknown;
    };
    if (code === '42P01') return true;
    // A Drizzle wrapper's message repeats the query parameters, which the
    // caller chooses, so only the driver's own message is read.
    if (
      query === undefined &&
      typeof message === 'string' &&
      (message.includes('no such table') || message.includes('does not exist'))
    ) {
      return true;
    }
    current = cause;
  }
  return false;
}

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
              'SELECT collection_id, COUNT(*) AS cnt FROM research_documents WHERE tenant_id = ? GROUP BY collection_id',
            )
            .all(resolvedTenant)
        : sqlite
            .prepare(
              'SELECT collection_id, COUNT(*) AS cnt FROM research_documents GROUP BY collection_id',
            )
            .all()
    ) as { collection_id: string; cnt: number }[];
    const countMap = new Map(counts.map((c) => [c.collection_id, Number(c.cnt)]));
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
      const idCond = isUuidString(id)
        ? or(
            eq(researchCollectionsPg.id, id),
            eq(researchCollectionsPg.externalId, id),
          )
        : eq(researchCollectionsPg.externalId, id);
      const rows = await db
        .select()
        .from(researchCollectionsPg)
        .where(
          resolvedTenant !== null
            ? and(idCond, eq(researchCollectionsPg.tenantId, resolvedTenant))
            : idCond,
        )
        .limit(1);
      return rows[0] ? mapCollection(rows[0]) : null;
    }
    const db = getSqliteDb();
    const idCond = or(
      eq(researchCollections.id, id),
      eq(researchCollections.externalId, id),
    );
    const rows = await db
      .select()
      .from(researchCollections)
      .where(
        resolvedTenant !== null
          ? and(idCond, eq(researchCollections.tenantId, resolvedTenant))
          : idCond,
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
    const isUuid = isUuidString(col.id);
    const id = isUuid ? col.id : crypto.randomUUID();
    const externalId = isUuid ? null : col.id;
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db.insert(researchCollectionsPg).values({
        id,
        externalId,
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
      id,
      externalId,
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
    const internalId = await resolveCollectionInternalId(id);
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
        .where(eq(researchCollectionsPg.id, internalId));
      return;
    }
    const db = getSqliteDb();
    await db
      .update(researchCollections)
      .set(values)
      .where(eq(researchCollections.id, internalId));
  },

  async deleteCollection(id: string): Promise<void> {
    await connectDb();
    const internalId = await resolveCollectionInternalId(id);
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .delete(researchCollectionsPg)
        .where(eq(researchCollectionsPg.id, internalId));
      return;
    }
    const db = getSqliteDb();
    await db
      .delete(researchChunks)
      .where(eq(researchChunks.collectionId, internalId));
    await db
      .delete(researchDocuments)
      .where(eq(researchDocuments.collectionId, internalId));
    await db
      .delete(researchCollections)
      .where(eq(researchCollections.id, internalId));
  },

  async listDocumentsByCollectionIds(
    collectionIds: string[],
    limit = 200,
    tenantId?: string,
  ): Promise<ResearchDocumentRecord[]> {
    await connectDb();
    if (collectionIds.length === 0) return [];
    const internalColIds = await resolveCollectionInternalIds(collectionIds);
    if (internalColIds.length === 0) return [];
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
                inArray(researchDocumentsPg.collectionId, internalColIds),
                eq(researchDocumentsPg.tenantId, resolvedTenant),
              )
            : inArray(researchDocumentsPg.collectionId, internalColIds),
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
              inArray(researchDocuments.collectionId, internalColIds),
              eq(researchDocuments.tenantId, resolvedTenant),
            )
          : inArray(researchDocuments.collectionId, internalColIds),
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
      const idCond = isUuidString(id)
        ? or(
            eq(researchDocumentsPg.id, id),
            eq(researchDocumentsPg.externalId, id),
          )
        : eq(researchDocumentsPg.externalId, id);
      const rows = await db
        .select()
        .from(researchDocumentsPg)
        .where(
          resolvedTenant !== null
            ? and(idCond, eq(researchDocumentsPg.tenantId, resolvedTenant))
            : idCond,
        )
        .limit(1);
      return rows[0] ? mapDocument(rows[0]) : null;
    }
    const db = getSqliteDb();
    const idCond = or(
      eq(researchDocuments.id, id),
      eq(researchDocuments.externalId, id),
    );
    const rows = await db
      .select()
      .from(researchDocuments)
      .where(
        resolvedTenant !== null
          ? and(idCond, eq(researchDocuments.tenantId, resolvedTenant))
          : idCond,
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
      const uuidIds = ids.filter(isUuidString);
      const idCond =
        uuidIds.length > 0
          ? or(
              inArray(researchDocumentsPg.id, uuidIds),
              inArray(researchDocumentsPg.externalId, ids),
            )
          : inArray(researchDocumentsPg.externalId, ids);
      const rows = await db
        .select()
        .from(researchDocumentsPg)
        .where(
          resolvedTenant !== null
            ? and(idCond, eq(researchDocumentsPg.tenantId, resolvedTenant))
            : idCond,
        );
      for (const r of rows) {
        const mapped = mapDocument(r);
        out.set(r.id, mapped);
        if (r.externalId) out.set(r.externalId, mapped);
      }
      return out;
    }
    const db = getSqliteDb();
    const idCond = or(
      inArray(researchDocuments.id, ids),
      inArray(researchDocuments.externalId, ids),
    );
    const rows = await db
      .select()
      .from(researchDocuments)
      .where(
        resolvedTenant !== null
          ? and(idCond, eq(researchDocuments.tenantId, resolvedTenant))
          : idCond,
      );
    for (const r of rows) {
      const mapped = mapDocument(r);
      out.set(r.id, mapped);
      if (r.externalId) out.set(r.externalId, mapped);
    }
    return out;
  },

  async findDocumentByCanonicalUrl(
    collectionId: string,
    canonicalUrl: string,
  ): Promise<ResearchDocumentRecord | null> {
    await connectDb();
    const internalColId = await resolveCollectionInternalId(collectionId);
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchDocumentsPg)
        .where(
          and(
            eq(researchDocumentsPg.collectionId, internalColId),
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
          eq(researchDocuments.collectionId, internalColId),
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
    const internalColId = await resolveCollectionInternalId(collectionId);
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchDocumentsPg)
        .where(
          and(
            eq(researchDocumentsPg.collectionId, internalColId),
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
          eq(researchDocuments.collectionId, internalColId),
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
    } catch (err: unknown) {
      if (isMissingTableError(err)) return null;
      throw err;
    }
  },

  /** The database for core's idempotency records, their table in place. */
  async getIdempotencyClient(): Promise<DbClient> {
    await connectDb();
    const client = getCoreDbClient();
    const connection = client.backend === 'postgres' ? client.pool : client.sqlite;
    let pending = idempotencyTables.get(connection);
    if (!pending) {
      pending = runAdvisoryMigrations(client, {
        migrations: idempotencyMigrations,
      }).then(
        () => undefined,
        (err) => {
          idempotencyTables.delete(connection);
          throw err;
        },
      );
      idempotencyTables.set(connection, pending);
    }
    await pending;
    return client;
  },

  async upsertDocument(
    doc: ResearchDocumentRecord,
    tx?: TransactionClient,
  ): Promise<void> {
    await connectDb();
    const internalColId = await resolveCollectionInternalId(doc.collectionId);
    const isUuid = isUuidString(doc.id);
    const lastCrawledAt = toNullableDbDate(doc.lastCrawledAt);
    const nextCrawlAt = toNullableDbDate(doc.nextCrawlAt);
    const createdAt = toDbDate(doc.createdAt);
    const updatedAt = toDbDate(doc.updatedAt);

    if (getDbBackend() === 'postgres') {
      const db = pgDbOf(tx, getPgDb);
      const idCond = isUuid
        ? or(
            eq(researchDocumentsPg.id, doc.id),
            eq(researchDocumentsPg.externalId, doc.id),
          )
        : eq(researchDocumentsPg.externalId, doc.id);
      const existing = await db
        .select({ id: researchDocumentsPg.id })
        .from(researchDocumentsPg)
        .where(idCond)
        .limit(1);
      const [stored] = existing;
      if (stored) {
        await db
          .update(researchDocumentsPg)
          .set({
            collectionId: internalColId,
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
          .where(eq(researchDocumentsPg.id, stored.id));
      } else {
        await db.insert(researchDocumentsPg).values({
          ...doc,
          id: isUuid ? doc.id : crypto.randomUUID(),
          externalId: isUuid ? null : doc.id,
          collectionId: internalColId,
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
        .where(eq(researchCollectionsPg.id, internalColId));
      return;
    }

    const db = getSqliteDb();
    const existing = await db
      .select({ id: researchDocuments.id })
      .from(researchDocuments)
      .where(
        or(
          eq(researchDocuments.id, doc.id),
          eq(researchDocuments.externalId, doc.id),
        ),
      )
      .limit(1);
    const [stored] = existing;
    if (stored) {
      await db
        .update(researchDocuments)
        .set({
          collectionId: internalColId,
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
        .where(eq(researchDocuments.id, stored.id));
    } else {
      await db.insert(researchDocuments).values({
        ...doc,
        id: isUuid ? doc.id : crypto.randomUUID(),
        externalId: isUuid ? null : doc.id,
        collectionId: internalColId,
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
      .where(eq(researchCollections.id, internalColId));
  },

  async replaceDocumentChunks(
    documentId: string,
    collectionId: string,
    chunks: ResearchChunkRecord[],
    tx?: TransactionClient,
  ): Promise<void> {
    await connectDb();
    const internalDocId = await resolveDocumentInternalId(documentId, tx);
    const internalColId = await resolveCollectionInternalId(collectionId);
    const now = new Date();

    await withTransaction(tx ?? getCoreDbClient(), async (activeTx) => {
      if (activeTx.backend === 'postgres') {
        await activeTx.client.query(
          'DELETE FROM research_chunks WHERE document_id = $1',
          [internalDocId],
        );
        for (const c of chunks) {
          const canStoreHalfvec =
            Array.isArray(c.embedding) &&
            c.embedding.length === PGVECTOR_HALFVEC_DIMS;
          const vecLiteral = canStoreHalfvec
            ? `[${c.embedding.join(',')}]`
            : null;
          await activeTx.client.query(
            `INSERT INTO research_chunks
               (document_id, collection_id, chunk_index, heading_path, content, embedding_json, embedding, created_at)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::halfvec(${PGVECTOR_HALFVEC_DIMS}), $8)`,
            [
              internalDocId,
              internalColId,
              c.chunkIndex,
              c.headingPath || '',
              c.content,
              JSON.stringify(c.embedding || []),
              vecLiteral,
              now,
            ],
          );
        }
        return;
      }

      const db = getSqliteDb();
      await db
        .delete(researchChunks)
        .where(eq(researchChunks.documentId, internalDocId));
      for (const c of chunks) {
        await db.insert(researchChunks).values({
          documentId: internalDocId,
          collectionId: internalColId,
          chunkIndex: c.chunkIndex,
          headingPath: c.headingPath || '',
          content: c.content,
          embedding: c.embedding || [],
          createdAt: now,
        });
      }
    });
  },

  async deleteDocument(id: string): Promise<void> {
    await connectDb();
    const internalDocId = await resolveDocumentInternalId(id);
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .delete(researchDocumentsPg)
        .where(eq(researchDocumentsPg.id, internalDocId));
      return;
    }
    const db = getSqliteDb();
    await db
      .delete(researchChunks)
      .where(eq(researchChunks.documentId, internalDocId));
    await db
      .delete(researchDocuments)
      .where(eq(researchDocuments.id, internalDocId));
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
      logger.warn(
        'pgvector RAG search failed; falling back to in-memory cosine',
        errorFields(err),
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
    if (topK <= 0) {
      return [];
    }

    try {
      const client = getCoreDbClient();
      const pool = getPgPool();
      const trimmedQuery = query.trim();
      const fetchLimit = Math.max(4, Math.floor(topK) * 4);

      const fullTextHits = await searchFullText(client, {
        table: 'research_chunks',
        query: trimmedQuery,
        where: {
          sql: 'collection_id = ANY($1::text[])',
          params: [collectionIds],
        },
        limit: fetchLimit,
      });

      const trgmRes = await pool.query(
        `SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`,
      );
      const hasPgTrgm = (trgmRes.rowCount ?? trgmRes.rows.length) > 0;

      type ChunkRow = {
        id: number | string;
        document_id: string;
        collection_id: string;
        chunk_index: number | string;
        heading_path: string | null;
        content: string;
        similarity?: number | string;
      };

      const trgmRows: ChunkRow[] = hasPgTrgm
        ? (
            await pool.query<ChunkRow>(
              `SELECT id, document_id, collection_id, chunk_index, heading_path, content,
                      similarity(content, $1) AS similarity
               FROM research_chunks
               WHERE collection_id = ANY($2::text[])
                 AND content % $1
               ORDER BY similarity DESC
               LIMIT $3`,
              [trimmedQuery, collectionIds, fetchLimit],
            )
          ).rows
        : [];

      const rankById = new Map<number, number>();
      for (const hit of fullTextHits) {
        rankById.set(Number(hit.id), Number(hit.rank));
      }

      const simById = new Map<number, number>();
      const rowById = new Map<number, DenseOrLexicalChunkHit>();
      for (const r of trgmRows) {
        const chunkId = Number(r.id);
        simById.set(chunkId, Number(r.similarity ?? 0));
        rowById.set(chunkId, {
          chunkId,
          documentId: r.document_id,
          collectionId: r.collection_id,
          chunkIndex: Number(r.chunk_index),
          headingPath: r.heading_path || '',
          content: r.content,
          score: 0,
        });
      }

      const allIds = new Set<number>([...rankById.keys(), ...simById.keys()]);
      if (allIds.size === 0) {
        return [];
      }

      const scored = Array.from(allIds, (chunkId) => ({
        chunkId,
        score: 2 * (rankById.get(chunkId) ?? 0) + (simById.get(chunkId) ?? 0),
      }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);

      const missingIds = scored
        .map((s) => s.chunkId)
        .filter((id) => !rowById.has(id));

      if (missingIds.length > 0) {
        const missingRes = await pool.query<ChunkRow>(
          `SELECT id, document_id, collection_id, chunk_index, heading_path, content
           FROM research_chunks
           WHERE id = ANY($1::int[])`,
          [missingIds],
        );
        for (const r of missingRes.rows) {
          const chunkId = Number(r.id);
          rowById.set(chunkId, {
            chunkId,
            documentId: r.document_id,
            collectionId: r.collection_id,
            chunkIndex: Number(r.chunk_index),
            headingPath: r.heading_path || '',
            content: r.content,
            score: 0,
          });
        }
      }

      const results: DenseOrLexicalChunkHit[] = [];
      for (const { chunkId, score } of scored) {
        const row = rowById.get(chunkId);
        if (row) {
          results.push({ ...row, score });
        }
      }
      return results;
    } catch (err) {
      logger.warn(
        'Postgres lexical RAG search failed; falling back to in-memory lexical',
        errorFields(err),
      );
      return null;
    }
  },
};

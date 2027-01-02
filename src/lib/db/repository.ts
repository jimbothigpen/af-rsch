import crypto from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { normalizeTenantId } from '@agent-fabric/core/auth';
import { redactDbError, withTransaction } from '@agent-fabric/core/db';
import type { Block } from '../types';
import type { SearchSources } from '../agents/search/types';
import {
  connectDb,
  getCoreDbClient,
  getDbBackend,
  getPgDb,
  getPgPool,
  getPgReadDb,
  getSqliteDb,
  getSqliteInstance,
} from './client';
import { errorFields, logger } from '../logger';
import {
  BRIEF_FILE,
  RUN_FILE_KIND,
  briefText,
  buildBriefFile,
} from '../agents/deep/runFiles';
import {
  chats,
  DBFile,
  messages,
  researchJobArtifacts,
  researchJobs,
  researchJobSubagents,
  uploadChunks,
  uploadFiles,
  users,
} from './schema.sqlite';
import {
  chatsPg,
  messagesPg,
  researchJobArtifactsPg,
  researchJobsPg,
  researchJobSubagentsPg,
  uploadChunksPg,
  uploadFilesPg,
  usersPg,
} from './schema.pg';

export interface ChatRecord {
  id: string;
  userId?: string | null;
  tenantId?: string | null;
  title: string;
  createdAt: string;
  sources: SearchSources[];
  files: DBFile[];
  mcpServerIds?: string[];
}

export interface MessageRecord {
  id: string;
  messageId: string;
  chatId: string;
  backendId: string;
  query: string;
  createdAt: string;
  responseBlocks: Block[];
  agenticDigest?: string | null;
  status: 'answering' | 'completed' | 'error';
}

export interface UploadFileRecord {
  id: string;
  userId?: string | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  s3Key?: string | null;
  localPath?: string | null;
  embeddingModel?: string | null;
  createdAt: string;
  tenantId?: string | null;
}

export interface UploadChunkRecord {
  fileId: string;
  chunkIndex: number;
  content: string;
  embedding: number[];
}

export interface UserRecord {
  id: string;
  oidcSub: string;
  issuer: string;
  username: string;
  email?: string | null;
  name?: string | null;
  groups: string[];
  role: 'admin' | 'user';
  preferences: Record<string, unknown>;
  personalization: Record<string, unknown>;
  createdAt: string;
  lastLoginAt: string;
  tenantId?: string;
}

export interface ResearchJobRecord {
  id: string;
  chatId?: string | null;
  messageId?: string | null;
  userId?: string | null;
  createdBy?: string;
  tenantId?: string;
  status: string;
  effort: string;
  query: string;
  configJson: Record<string, unknown>;
  planJson?: Record<string, unknown> | null;
  sourceRegistryJson: Record<string, unknown>[];
  agenticDigest?: string | null;
  error?: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
  /** System instructions for the job's brief.json; not a column of the job. */
  instructions?: string;
}

export interface ResearchJobSubagentRecord {
  id: string;
  jobId: string;
  specialist: string;
  goal: string;
  modelRole: string;
  status: string;
  stepsUsed: number;
  maxSteps: number;
  summary?: string | null;
  scratchpadKey?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string | null;
}

export interface ResearchJobArtifactRecord {
  id: string;
  jobId: string;
  key: string;
  kind: string;
  contentText?: string | null;
  s3Key?: string | null;
  createdBy: string;
  createdAt: string;
}

export interface DbHealthInfo {
  backend: 'sqlite' | 'postgres';
  ok: boolean;
  latencyMs: number;
  version?: string;
  pgvectorVersion?: string | null;
  error?: string;
}

const PGVECTOR_HALFVEC_DIMS = 2560;

/**
 * H4 IDOR fix: an explicit `null`/`undefined` `userId` means "no rows", so an
 * API key whose actor has no userId can no longer list, read or delete every
 * user's chats. Callers that legitimately need the cross-user view (auth
 * disabled, admin ownership checks) must say so by passing `ALL_CHATS` together
 * with an explicit tenant; `ALL_CHATS` without a tenant yields no rows.
 */
export const ALL_CHATS = Symbol('allChats');

/** Internal zero-arg/one-arg calls keep the legacy tenant-agnostic view. */
const LEGACY_UNSCOPED = Symbol('legacyUnscoped');

export type ChatUserScope =
  | string
  | null
  | undefined
  | typeof ALL_CHATS
  | typeof LEGACY_UNSCOPED;

function splitUserPreferences(raw: unknown): {
  preferences: Record<string, unknown>;
  personalization: Record<string, unknown>;
} {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
  const rawPers = obj.personalization;
  const personalization =
    rawPers && typeof rawPers === 'object' && !Array.isArray(rawPers)
      ? { ...(rawPers as Record<string, unknown>) }
      : {};
  delete obj.personalization;
  return { preferences: obj, personalization };
}

function mergeUserPreferences(
  preferences: Record<string, unknown>,
  personalization: Record<string, unknown>,
): Record<string, unknown> {
  if (Object.keys(personalization).length > 0) {
    return { ...preferences, personalization };
  }
  return { ...preferences };
}

function toIsoString(value: Date | string | null | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return new Date().toISOString();
}

function toNullableIsoString(
  value: Date | string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  return toIsoString(value);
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

type RawUserRow = {
  id: string;
  oidcSubject?: string | null;
  issuer?: string | null;
  username?: string | null;
  email?: string | null;
  displayName?: string | null;
  groups?: unknown;
  role?: string | null;
  preferences?: unknown;
  createdAt?: Date | string | null;
  lastLoginAt?: Date | string | null;
  tenantId?: string | null;
};

function mapUserRow(r: RawUserRow): UserRecord {
  const { preferences, personalization } = splitUserPreferences(r.preferences);
  return {
    id: r.id,
    oidcSub: r.oidcSubject ?? '',
    issuer: r.issuer ?? '',
    username: r.username ?? '',
    email: r.email ?? null,
    name: r.displayName ?? null,
    groups: Array.isArray(r.groups) ? (r.groups as string[]) : [],
    role: r.role === 'admin' ? 'admin' : 'user',
    preferences,
    personalization,
    createdAt: toIsoString(r.createdAt),
    lastLoginAt: toIsoString(r.lastLoginAt ?? r.createdAt),
    tenantId: r.tenantId ?? 'default',
  };
}

const REPO_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuidString(value: string): boolean {
  return REPO_UUID_RE.test(value);
}

async function resolveChatRow(
  chatIdOrExternalId: string,
): Promise<{ id: string; externalId: string | null; tenantId: string } | null> {
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const cond = isUuidString(chatIdOrExternalId)
      ? or(
          eq(chatsPg.id, chatIdOrExternalId),
          eq(chatsPg.externalId, chatIdOrExternalId),
        )
      : eq(chatsPg.externalId, chatIdOrExternalId);
    const rows = await db
      .select({
        id: chatsPg.id,
        externalId: chatsPg.externalId,
        tenantId: chatsPg.tenantId,
      })
      .from(chatsPg)
      .where(cond)
      .limit(1);
    return rows[0] ?? null;
  }

  const db = getSqliteDb();
  const cond = isUuidString(chatIdOrExternalId)
    ? or(
        eq(chats.id, chatIdOrExternalId),
        eq(chats.externalId, chatIdOrExternalId),
      )
    : eq(chats.externalId, chatIdOrExternalId);
  const rows = await db
    .select({
      id: chats.id,
      externalId: chats.externalId,
      tenantId: chats.tenantId,
    })
    .from(chats)
    .where(cond)
    .limit(1);
  return rows[0] ?? null;
}

async function insertResearchJob(job: ResearchJobRecord): Promise<void> {
  await connectDb();
  const isUuid = isUuidString(job.id);
  const id = isUuid ? job.id : crypto.randomUUID();
  const externalId = isUuid ? null : job.id;
  const rawSubject = job.createdBy ?? job.userId ?? null;
  const createdBy = rawSubject ?? '';
  const resolvedChat = job.chatId ? await resolveChatRow(job.chatId) : null;
  const resolvedMsg = job.messageId
    ? await resolveMessageRow(job.messageId, resolvedChat?.id ?? null)
    : null;
  const resolvedUserId = await resolveUsersRowId(
    job.userId !== undefined ? job.userId : rawSubject,
  );

  if (getDbBackend() === 'postgres') {
    const db = getPgDb();
    await db
      .insert(researchJobsPg)
      .values({
        id,
        externalId,
        chatId: resolvedChat?.id ?? null,
        messageId: resolvedMsg?.id ?? null,
        userId: resolvedUserId,
        createdBy,
        tenantId: normalizeTenantId(job.tenantId),
        status: job.status,
        effort: job.effort,
        query: job.query,
        configJson: job.configJson || {},
        planJson: job.planJson ?? null,
        sourceRegistryJson: job.sourceRegistryJson || [],
        agenticDigest: job.agenticDigest ?? null,
        error: job.error ?? null,
        createdAt: toDbDate(job.createdAt),
        updatedAt: toDbDate(job.updatedAt),
        completedAt: toNullableDbDate(job.completedAt),
      })
      .onConflictDoNothing();
    return;
  }

  const db = getSqliteDb();
  await db
    .insert(researchJobs)
    .values({
      id,
      externalId,
      chatId: resolvedChat?.id ?? null,
      messageId: resolvedMsg?.id ?? null,
      userId: resolvedUserId,
      createdBy,
      tenantId: normalizeTenantId(job.tenantId),
      status: job.status,
      effort: job.effort,
      query: job.query,
      configJson: job.configJson || {},
      planJson: job.planJson ?? null,
      sourceRegistryJson: job.sourceRegistryJson || [],
      agenticDigest: job.agenticDigest ?? null,
      error: job.error ?? null,
      createdAt: toDbDate(job.createdAt),
      updatedAt: toDbDate(job.updatedAt),
      completedAt: toNullableDbDate(job.completedAt),
    })
    .onConflictDoNothing()
    .execute();
}

/**
 * Writes the job's brief.json artifact. The brief of an existing file is kept.
 * A failure is logged and never fails the job.
 */
async function saveRunFile(jobId: string, brief?: string): Promise<void> {
  try {
    const job = await dbRepo.getResearchJob(jobId);
    if (!job) return;
    const stored = (await dbRepo.listResearchJobArtifacts(job.id)).find(
      (a) => a.kind === RUN_FILE_KIND && a.key === BRIEF_FILE,
    );
    const kept = stored?.contentText
      ? (JSON.parse(stored.contentText) as { brief: string }).brief
      : brief;
    // A job from before run files has no brief to keep.
    if (kept === undefined) return;
    await dbRepo.putResearchJobArtifact({
      id: crypto
        .createHash('sha1')
        // Scratchpad keys cannot hold ':', so a note never takes this id.
        .update(`${job.id}:run-file:${BRIEF_FILE}`)
        .digest('hex')
        .slice(0, 24),
      jobId: job.id,
      key: BRIEF_FILE,
      kind: RUN_FILE_KIND,
      contentText: buildBriefFile(
        kept,
        job,
        await dbRepo.listResearchJobSubagents(job.id),
      ),
      s3Key: null,
      createdBy: 'system',
      createdAt: job.createdAt,
    });
  } catch (err) {
    logger.warn('failed to save research job run file', {
      jobId,
      ...errorFields(err),
    });
  }
}

function researchJobPgWhere(idOrExternalId: string) {
  return isUuidString(idOrExternalId)
    ? or(
        eq(researchJobsPg.id, idOrExternalId),
        eq(researchJobsPg.externalId, idOrExternalId),
      )
    : eq(researchJobsPg.externalId, idOrExternalId);
}

function researchJobSqliteWhere(idOrExternalId: string) {
  return isUuidString(idOrExternalId)
    ? or(
        eq(researchJobs.id, idOrExternalId),
        eq(researchJobs.externalId, idOrExternalId),
      )
    : eq(researchJobs.externalId, idOrExternalId);
}

async function resolveResearchJobRow(
  idOrExternalId: string,
): Promise<{ id: string; externalId: string | null; tenantId: string } | null> {
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const rows = await db
      .select({
        id: researchJobsPg.id,
        externalId: researchJobsPg.externalId,
        tenantId: researchJobsPg.tenantId,
      })
      .from(researchJobsPg)
      .where(researchJobPgWhere(idOrExternalId))
      .limit(1);
    return rows[0] ?? null;
  }

  const db = getSqliteDb();
  const rows = await db
    .select({
      id: researchJobs.id,
      externalId: researchJobs.externalId,
      tenantId: researchJobs.tenantId,
    })
    .from(researchJobs)
    .where(researchJobSqliteWhere(idOrExternalId))
    .limit(1);
  return rows[0] ?? null;
}

async function resolveMessageRow(
  idOrExternalId: string,
  chatId?: string | null,
): Promise<{ id: string } | null> {
  if (getDbBackend() === 'postgres') {
    const db = getPgReadDb();
    const idCond = isUuidString(idOrExternalId)
      ? or(
          eq(messagesPg.id, idOrExternalId),
          eq(messagesPg.externalId, idOrExternalId),
        )
      : eq(messagesPg.externalId, idOrExternalId);
    const cond = chatId ? and(idCond, eq(messagesPg.chatId, chatId)) : idCond;
    const rows = await db
      .select({ id: messagesPg.id })
      .from(messagesPg)
      .where(cond)
      .limit(1);
    return rows[0] ?? null;
  }

  const db = getSqliteDb();
  const idCond = isUuidString(idOrExternalId)
    ? or(
        eq(messages.id, idOrExternalId),
        eq(messages.externalId, idOrExternalId),
      )
    : eq(messages.externalId, idOrExternalId);
  const cond = chatId ? and(idCond, eq(messages.chatId, chatId)) : idCond;
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(cond)
    .limit(1);
  return rows[0] ?? null;
}

async function resolveUsersRowId(
  candidate: string | null | undefined,
): Promise<string | null> {
  if (!candidate) return null;
  if (getDbBackend() === 'postgres') {
    if (!isUuidString(candidate)) return null;
    const db = getPgDb();
    const rows = await db
      .select({ id: usersPg.id })
      .from(usersPg)
      .where(eq(usersPg.id, candidate))
      .limit(1);
    return rows[0]?.id ?? null;
  }
  const db = getSqliteDb();
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, candidate))
    .limit(1);
  return rows[0]?.id ?? null;
}

export const dbRepo = {
  chatScope(
    userId: ChatUserScope,
    tenantId?: string,
  ): 'none' | ReturnType<typeof eq>[] {
    if (userId === LEGACY_UNSCOPED) {
      const pg = getDbBackend() === 'postgres';
      return tenantId == null
        ? []
        : [eq(pg ? chatsPg.tenantId : chats.tenantId, tenantId)];
    }
    if (userId === ALL_CHATS) {
      if (tenantId == null) return 'none';
      const pg = getDbBackend() === 'postgres';
      return [eq(pg ? chatsPg.tenantId : chats.tenantId, tenantId)];
    }
    if (userId == null) return 'none';
    const pg = getDbBackend() === 'postgres';
    const conditions: ReturnType<typeof eq>[] = [
      pg
        ? sql`coalesce(${chatsPg.ownerSubject}, ${chatsPg.userId}::text) = ${userId}`
        : sql`coalesce(${chats.ownerSubject}, ${chats.userId}) = ${userId}`,
    ];
    if (tenantId != null) {
      conditions.push(eq(pg ? chatsPg.tenantId : chats.tenantId, tenantId));
    }
    return conditions;
  },
  async listChats(
    userId?: ChatUserScope,
    tenantId?: string,
  ): Promise<ChatRecord[]> {
    // Zero-arg calls are internal/test-only and keep the legacy unscoped view.
    await connectDb();
    const conditions = this.chatScope(
      arguments.length === 0 ? LEGACY_UNSCOPED : userId,
      tenantId,
    );
    if (conditions === 'none') return [];

    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(chatsPg)
        .where(and(...conditions))
        .orderBy(desc(chatsPg.createdAt));
      return rows.map((r) => ({
        id: r.externalId ?? r.id,
        userId: r.ownerSubject ?? r.userId,
        tenantId: r.tenantId,
        title: r.title,
        createdAt: toIsoString(r.createdAt),
        sources: r.sources || [],
        files: r.files || [],
        mcpServerIds: Array.isArray(r.mcpServerIds) ? r.mcpServerIds : [],
      }));
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(chats)
      .where(and(...conditions))
      .orderBy(desc(chats.createdAt));
    return rows.map((r) => ({
      id: r.externalId ?? r.id,
      userId: r.ownerSubject ?? r.userId,
      tenantId: r.tenantId,
      title: r.title,
      createdAt: toIsoString(r.createdAt),
      sources: r.sources || [],
      files: r.files || [],
      mcpServerIds: Array.isArray(r.mcpServerIds) ? r.mcpServerIds : [],
    }));
  },

  async findChatById(
    id: string,
    userId?: ChatUserScope,
    tenantId?: string,
  ): Promise<ChatRecord | null> {
    // Zero-arg-free signature: `findChatById(id)` stays unscoped for internal
    // ownership checks; any explicit userId is enforced.
    await connectDb();
    const conditions = this.chatScope(
      arguments.length === 1 ? LEGACY_UNSCOPED : userId,
      tenantId,
    );
    if (conditions === 'none') return null;

    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const idCond = isUuidString(id)
        ? or(eq(chatsPg.id, id), eq(chatsPg.externalId, id))
        : eq(chatsPg.externalId, id);
      const whereClause = and(idCond, ...conditions);
      const rows = await db.select().from(chatsPg).where(whereClause).limit(1);
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.externalId ?? r.id,
        userId: r.ownerSubject ?? r.userId,
        tenantId: r.tenantId,
        title: r.title,
        createdAt: toIsoString(r.createdAt),
        sources: r.sources || [],
        files: r.files || [],
        mcpServerIds: Array.isArray(r.mcpServerIds) ? r.mcpServerIds : [],
      };
    }

    const db = getSqliteDb();
    const idCond = isUuidString(id)
      ? or(eq(chats.id, id), eq(chats.externalId, id))
      : eq(chats.externalId, id);
    const whereClause = and(idCond, ...conditions);
    const rows = await db.select().from(chats).where(whereClause).limit(1);
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.externalId ?? r.id,
      userId: r.ownerSubject ?? r.userId,
      tenantId: r.tenantId,
      title: r.title,
      createdAt: toIsoString(r.createdAt),
      sources: r.sources || [],
      files: r.files || [],
      mcpServerIds: Array.isArray(r.mcpServerIds) ? r.mcpServerIds : [],
    };
  },

  async ensureChatExists(chat: ChatRecord): Promise<void> {
    await connectDb();
    const tenantId = normalizeTenantId(chat.tenantId);
    const mcpServerIds = Array.isArray(chat.mcpServerIds)
      ? chat.mcpServerIds
      : [];
    const existing = await resolveChatRow(chat.id);
    if (existing) return;

    const isUuid = isUuidString(chat.id);
    const internalId = isUuid ? chat.id : crypto.randomUUID();
    const externalId = isUuid ? null : chat.id;
    const ownerSubject = chat.userId ?? null;
    // `user_id` references `users`; local sign-in subjects have no row there.
    const userId = await resolveUsersRowId(ownerSubject);

    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .insert(chatsPg)
        .values({
          id: internalId,
          externalId,
          userId,
          ownerSubject,
          tenantId,
          title: chat.title,
          createdAt: toDbDate(chat.createdAt),
          sources: chat.sources,
          files: chat.files,
          mcpServerIds,
        })
        .onConflictDoNothing({ target: chatsPg.id });
      return;
    }

    const db = getSqliteDb();
    await db
      .insert(chats)
      .values({
        id: internalId,
        externalId,
        userId,
        ownerSubject,
        tenantId,
        title: chat.title,
        createdAt: toDbDate(chat.createdAt),
        sources: chat.sources,
        files: chat.files,
        mcpServerIds,
      })
      .onConflictDoNothing({ target: chats.id });
  },

  async updateChatSources(
    id: string,
    sources: SearchSources[],
    mcpServerIds?: string[],
  ): Promise<void> {
    await connectDb();
    const resolved = await resolveChatRow(id);
    if (!resolved) return;
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const setObj: {
        sources: Array<
          'web' | 'discussions' | 'academic' | 'research_kb' | 'mcp'
        >;
        mcpServerIds?: string[];
      } = {
        sources: sources as Array<
          'web' | 'discussions' | 'academic' | 'research_kb' | 'mcp'
        >,
      };
      if (mcpServerIds !== undefined) {
        setObj.mcpServerIds = mcpServerIds;
      }
      await db.update(chatsPg).set(setObj).where(eq(chatsPg.id, resolved.id));
      return;
    }

    const db = getSqliteDb();
    const setObj: {
      sources: Array<
        'web' | 'discussions' | 'academic' | 'research_kb' | 'mcp'
      >;
      mcpServerIds?: string[];
    } = {
      sources: sources as Array<
        'web' | 'discussions' | 'academic' | 'research_kb' | 'mcp'
      >,
    };
    if (mcpServerIds !== undefined) {
      setObj.mcpServerIds = mcpServerIds;
    }
    await db.update(chats).set(setObj).where(eq(chats.id, resolved.id));
  },

  async deleteChatWithMessages(
    id: string,
    userId?: ChatUserScope,
    tenantId?: string,
  ): Promise<boolean> {
    await connectDb();
    const existing = await this.findChatById(
      id,
      arguments.length === 1 ? LEGACY_UNSCOPED : userId,
      tenantId,
    );
    if (!existing) return false;
    const resolved = await resolveChatRow(id);
    if (!resolved) return false;

    await withTransaction(getCoreDbClient(), async (tx) => {
      if (tx.backend === 'postgres') {
        const db = tx.db as unknown as ReturnType<typeof getPgDb>;
        await db
          .delete(messagesPg)
          .where(eq(messagesPg.chatId, resolved.id));
        await db.delete(chatsPg).where(eq(chatsPg.id, resolved.id));
        return;
      }

      const db = getSqliteDb();
      await db.delete(messages).where(eq(messages.chatId, resolved.id)).execute();
      await db.delete(chats).where(eq(chats.id, resolved.id)).execute();
    });
    return true;
  },

  async listMessagesByChatId(chatId: string): Promise<MessageRecord[]> {
    await connectDb();
    const resolved = await resolveChatRow(chatId);
    if (!resolved) return [];
    const publicChatId = resolved.externalId ?? resolved.id;

    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(messagesPg)
        .where(eq(messagesPg.chatId, resolved.id))
        .orderBy(asc(messagesPg.createdAt), asc(messagesPg.id));
      return rows.map((r) => ({
        id: r.id,
        messageId: r.externalId,
        chatId: publicChatId,
        backendId: r.backendId,
        query: r.query,
        createdAt: toIsoString(r.createdAt),
        responseBlocks: r.responseBlocks || [],
        agenticDigest: r.agenticDigest ?? null,
        status: r.status || 'answering',
      }));
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(messages)
      .where(eq(messages.chatId, resolved.id))
      .orderBy(asc(messages.createdAt), asc(messages.id));
    return rows.map((r) => ({
      id: r.id,
      messageId: r.externalId,
      chatId: publicChatId,
      backendId: r.backendId,
      query: r.query,
      createdAt: toIsoString(r.createdAt),
      responseBlocks: r.responseBlocks || [],
      agenticDigest: r.agenticDigest ?? null,
      status: r.status || 'answering',
    }));
  },

  async findMessageById(
    chatId: string,
    messageId: string,
  ): Promise<MessageRecord | null> {
    await connectDb();
    const resolved = await resolveChatRow(chatId);
    if (!resolved) return null;
    const publicChatId = resolved.externalId ?? resolved.id;

    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(messagesPg)
        .where(
          and(
            eq(messagesPg.chatId, resolved.id),
            eq(messagesPg.externalId, messageId),
          ),
        )
        .limit(1);
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.id,
        messageId: r.externalId,
        chatId: publicChatId,
        backendId: r.backendId,
        query: r.query,
        createdAt: toIsoString(r.createdAt),
        responseBlocks: r.responseBlocks || [],
        agenticDigest: r.agenticDigest ?? null,
        status: r.status || 'answering',
      };
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.chatId, resolved.id),
          eq(messages.externalId, messageId),
        ),
      )
      .limit(1);
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      messageId: r.externalId,
      chatId: publicChatId,
      backendId: r.backendId,
      query: r.query,
      createdAt: toIsoString(r.createdAt),
      responseBlocks: r.responseBlocks || [],
      agenticDigest: r.agenticDigest ?? null,
      status: r.status || 'answering',
    };
  },

  async updateMessageAgenticDigest(
    chatId: string,
    messageId: string,
    digest: string,
    expected?: { humanAnswer: string; backendId?: string },
  ): Promise<void> {
    await connectDb();
    const resolved = await resolveChatRow(chatId);
    if (!resolved) return;

    const isPostgres = getDbBackend() === 'postgres';
    const table = isPostgres ? messagesPg : messages;
    let guard: ReturnType<typeof and> = undefined;
    if (expected) {
      const rows = isPostgres
        ? await getPgDb()
            .select()
            .from(messagesPg)
            .where(
              and(
                eq(messagesPg.chatId, resolved.id),
                eq(messagesPg.externalId, messageId),
              ),
            )
            .limit(1)
        : await getSqliteDb()
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.chatId, resolved.id),
                eq(messages.externalId, messageId),
              ),
            )
            .limit(1);
      const current = rows[0];
      if (
        !current ||
        current.status !== 'completed' ||
        (expected.backendId !== undefined &&
          current.backendId !== expected.backendId) ||
        (current.responseBlocks || [])
          .filter((b) => b.type === 'text')
          .map((b) => b.data)
          .join('') !== expected.humanAnswer
      )
        return;
      const snapshotBlocks = JSON.stringify(current.responseBlocks || []);
      guard = and(
        eq(table.status, 'completed'),
        eq(table.backendId, current.backendId),
        isPostgres
          ? sql`${table.responseBlocks} = ${snapshotBlocks}::jsonb`
          : sql`${table.responseBlocks} = ${snapshotBlocks}`,
      );
    }
    if (isPostgres) {
      const db = getPgDb();
      await db
        .update(messagesPg)
        .set({ agenticDigest: digest })
        .where(
          and(
            eq(messagesPg.chatId, resolved.id),
            eq(messagesPg.externalId, messageId),
            guard,
          ),
        );
      return;
    }

    const db = getSqliteDb();
    await db
      .update(messages)
      .set({ agenticDigest: digest })
      .where(
        and(
          eq(messages.chatId, resolved.id),
          eq(messages.externalId, messageId),
          guard,
        ),
      )
      .execute();
  },

  async updateResearchJobAgenticDigest(
    jobId: string,
    digest: string,
  ): Promise<void> {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .update(researchJobsPg)
        .set({ agenticDigest: digest, updatedAt: new Date() })
        .where(researchJobPgWhere(jobId));
      return;
    }

    const db = getSqliteDb();
    await db
      .update(researchJobs)
      .set({ agenticDigest: digest, updatedAt: new Date() })
      .where(researchJobSqliteWhere(jobId))
      .execute();
  },

  async upsertMessageAnswering(input: {
    chatId: string;
    messageId: string;
    backendId: string;
    query: string;
  }): Promise<void> {
    await connectDb();
    const resolved = await resolveChatRow(input.chatId);
    if (!resolved) {
      throw new Error(`Chat not found for message: ${input.chatId}`);
    }

    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const existingRows = await db
        .select()
        .from(messagesPg)
        .where(
          and(
            eq(messagesPg.chatId, resolved.id),
            eq(messagesPg.externalId, input.messageId),
          ),
        )
        .limit(1);
      const exists = existingRows[0];

      if (!exists) {
        const latestRows = await db
          .select({ createdAt: messagesPg.createdAt })
          .from(messagesPg)
          .where(eq(messagesPg.chatId, resolved.id))
          .orderBy(desc(messagesPg.createdAt))
          .limit(1);
        const nowMs = Date.now();
        const prevMs = latestRows[0]?.createdAt
          ? new Date(latestRows[0].createdAt).getTime()
          : 0;
        const createdAt = new Date(Math.max(nowMs, prevMs + 1));
        await db.insert(messagesPg).values({
          chatId: resolved.id,
          externalId: input.messageId,
          backendId: input.backendId,
          query: input.query,
          createdAt,
          status: 'answering',
          responseBlocks: [],
          tenantId: resolved.tenantId,
        });
      } else {
        await withTransaction(getCoreDbClient(), async (tx) => {
          const txDb = tx.db as unknown as ReturnType<typeof getPgDb>;
          await txDb
            .delete(messagesPg)
            .where(
              and(
                eq(messagesPg.chatId, resolved.id),
                gt(messagesPg.createdAt, exists.createdAt),
              ),
            );
          await txDb
            .update(messagesPg)
            .set({
              status: 'answering',
              backendId: input.backendId,
              responseBlocks: [],
              agenticDigest: null,
            })
            .where(
              and(
                eq(messagesPg.chatId, resolved.id),
                eq(messagesPg.externalId, input.messageId),
              ),
            );
        });
      }
      return;
    }

    const db = getSqliteDb();
    const exists = await db.query.messages.findFirst({
      where: and(
        eq(messages.chatId, resolved.id),
        eq(messages.externalId, input.messageId),
      ),
    });

    if (!exists) {
      const latestRows = await db
        .select({ createdAt: messages.createdAt })
        .from(messages)
        .where(eq(messages.chatId, resolved.id))
        .orderBy(desc(messages.createdAt))
        .limit(1);
      const nowMs = Date.now();
      const prevMs = latestRows[0]?.createdAt
        ? new Date(latestRows[0].createdAt).getTime()
        : 0;
      const createdAt = new Date(Math.max(nowMs, prevMs + 1));
      await db.insert(messages).values({
        id: crypto.randomUUID(),
        chatId: resolved.id,
        externalId: input.messageId,
        backendId: input.backendId,
        query: input.query,
        createdAt,
        status: 'answering',
        responseBlocks: [],
        tenantId: resolved.tenantId,
      });
    } else {
      await withTransaction(getCoreDbClient(), async () => {
        await db
          .delete(messages)
          .where(
            and(
              eq(messages.chatId, resolved.id),
              gt(messages.createdAt, exists.createdAt),
            ),
          )
          .execute();
        await db
          .update(messages)
          .set({
            status: 'answering',
            backendId: input.backendId,
            responseBlocks: [],
            agenticDigest: null,
          })
          .where(
            and(
              eq(messages.chatId, resolved.id),
              eq(messages.externalId, input.messageId),
            ),
          )
          .execute();
      });
    }
  },

  async updateMessageResult(input: {
    chatId: string;
    messageId: string;
    status: 'answering' | 'completed' | 'error';
    responseBlocks: Block[];
  }): Promise<void> {
    await connectDb();
    const resolved = await resolveChatRow(input.chatId);
    if (!resolved) return;

    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .update(messagesPg)
        .set({
          status: input.status,
          responseBlocks: input.responseBlocks,
        })
        .where(
          and(
            eq(messagesPg.chatId, resolved.id),
            eq(messagesPg.externalId, input.messageId),
          ),
        );
      return;
    }

    const db = getSqliteDb();
    await db
      .update(messages)
      .set({
        status: input.status,
        responseBlocks: input.responseBlocks,
      })
      .where(
        and(
          eq(messages.chatId, resolved.id),
          eq(messages.externalId, input.messageId),
        ),
      )
      .execute();
  },

  async createUploadFile(record: UploadFileRecord): Promise<void> {
    await connectDb();
    const isUuid = isUuidString(record.id);
    const id = isUuid ? record.id : crypto.randomUUID();
    const externalId = isUuid ? null : record.id;
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const existing = externalId
        ? await db
            .select({ id: uploadFilesPg.id })
            .from(uploadFilesPg)
            .where(eq(uploadFilesPg.externalId, externalId))
            .limit(1)
        : [];
      if (existing.length > 0) return;
      await db
        .insert(uploadFilesPg)
        .values({
          id,
          externalId,
          userId: record.userId ?? null,
          name: record.name,
          mimeType: record.mimeType,
          sizeBytes: record.sizeBytes,
          s3Key: record.s3Key ?? null,
          localPath: record.localPath ?? null,
          embeddingModel: record.embeddingModel ?? null,
          createdAt: toDbDate(record.createdAt),
          tenantId: normalizeTenantId(record.tenantId),
        })
        .onConflictDoNothing({ target: uploadFilesPg.id });
      return;
    }

    const db = getSqliteDb();
    const existing = externalId
      ? await db
          .select({ id: uploadFiles.id })
          .from(uploadFiles)
          .where(eq(uploadFiles.externalId, externalId))
          .limit(1)
      : [];
    if (existing.length > 0) return;
    await db
      .insert(uploadFiles)
      .values({
        id,
        externalId,
        userId: record.userId ?? null,
        name: record.name,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        s3Key: record.s3Key ?? null,
        localPath: record.localPath ?? null,
        embeddingModel: record.embeddingModel ?? null,
        createdAt: toDbDate(record.createdAt),
        tenantId: normalizeTenantId(record.tenantId),
      })
      .onConflictDoNothing({ target: uploadFiles.id });
  },

  async getUploadFile(
    id: string,
    userId?: string | null,
  ): Promise<UploadFileRecord | null> {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const idCond = isUuidString(id)
        ? or(eq(uploadFilesPg.id, id), eq(uploadFilesPg.externalId, id))
        : eq(uploadFilesPg.externalId, id);
      const whereClause = userId
        ? and(idCond, eq(uploadFilesPg.userId, userId))
        : idCond;
      const rows = await db
        .select()
        .from(uploadFilesPg)
        .where(whereClause)
        .limit(1);
      const r = rows[0];
      return r
        ? {
            ...r,
            id: r.externalId ?? r.id,
            createdAt: toIsoString(r.createdAt),
          }
        : null;
    }

    const db = getSqliteDb();
    const idCond = isUuidString(id)
      ? or(eq(uploadFiles.id, id), eq(uploadFiles.externalId, id))
      : eq(uploadFiles.externalId, id);
    const whereClause = userId
      ? and(idCond, eq(uploadFiles.userId, userId))
      : idCond;
    const rows = await db
      .select()
      .from(uploadFiles)
      .where(whereClause)
      .limit(1);
    const r = rows[0];
    return r
      ? {
          ...r,
          id: r.externalId ?? r.id,
          createdAt: toIsoString(r.createdAt),
        }
      : null;
  },

  async insertUploadChunks(chunks: UploadChunkRecord[]): Promise<void> {
    await connectDb();
    if (chunks.length === 0) return;
    const now = new Date();
    const uniqueIds = Array.from(new Set(chunks.map((c) => c.fileId)));
    const fileIdMap = new Map<string, string>();

    if (getDbBackend() === 'postgres') {
      const pgDb = getPgReadDb();
      const uuidIds = uniqueIds.filter(isUuidString);
      const rows = await pgDb
        .select({ id: uploadFilesPg.id, externalId: uploadFilesPg.externalId })
        .from(uploadFilesPg)
        .where(
          uuidIds.length > 0
            ? or(
                inArray(uploadFilesPg.id, uuidIds),
                inArray(uploadFilesPg.externalId, uniqueIds),
              )
            : inArray(uploadFilesPg.externalId, uniqueIds),
        );
      for (const r of rows) {
        fileIdMap.set(r.id, r.id);
        if (r.externalId) fileIdMap.set(r.externalId, r.id);
      }
      await withTransaction(getCoreDbClient(), async (tx) => {
        if (tx.backend !== 'postgres') return;
        for (const c of chunks) {
          const canStoreHalfvec =
            Array.isArray(c.embedding) &&
            c.embedding.length === PGVECTOR_HALFVEC_DIMS;
          const vecLiteral = canStoreHalfvec
            ? `[${c.embedding.join(',')}]`
            : null;
          await tx.client.query(
            `INSERT INTO upload_chunks (file_id, chunk_index, content, embedding_json, embedding, created_at)
             VALUES ($1, $2, $3, $4::jsonb, $5::halfvec(${PGVECTOR_HALFVEC_DIMS}), $6)`,
            [
              fileIdMap.get(c.fileId) ?? c.fileId,
              c.chunkIndex,
              c.content,
              JSON.stringify(c.embedding),
              vecLiteral,
              now,
            ],
          );
        }
      });
      return;
    }

    const db = getSqliteDb();
    const rows = await db
      .select({ id: uploadFiles.id, externalId: uploadFiles.externalId })
      .from(uploadFiles)
      .where(
        or(
          inArray(uploadFiles.id, uniqueIds),
          inArray(uploadFiles.externalId, uniqueIds),
        ),
      );
    for (const r of rows) {
      fileIdMap.set(r.id, r.id);
      if (r.externalId) fileIdMap.set(r.externalId, r.id);
    }
    await withTransaction(getCoreDbClient(), async () => {
      for (const c of chunks) {
        await db.insert(uploadChunks).values({
          fileId: fileIdMap.get(c.fileId) ?? c.fileId,
          chunkIndex: c.chunkIndex,
          content: c.content,
          embedding: c.embedding,
          createdAt: now,
        });
      }
    });
  },

  async getUploadChunksByFileIds(
    fileIds: string[],
  ): Promise<UploadChunkRecord[]> {
    await connectDb();
    if (fileIds.length === 0) return [];

    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const uuidIds = fileIds.filter(isUuidString);
      const fileRows = await db
        .select({ id: uploadFilesPg.id, externalId: uploadFilesPg.externalId })
        .from(uploadFilesPg)
        .where(
          uuidIds.length > 0
            ? or(
                inArray(uploadFilesPg.id, uuidIds),
                inArray(uploadFilesPg.externalId, fileIds),
              )
            : inArray(uploadFilesPg.externalId, fileIds),
        );
      const internalIds = fileRows.map((r) => r.id);
      if (internalIds.length === 0) return [];
      const publicByInternal = new Map(
        fileRows.map((r) => [r.id, r.externalId ?? r.id]),
      );
      const rows = await db
        .select()
        .from(uploadChunksPg)
        .where(inArray(uploadChunksPg.fileId, internalIds))
        .orderBy(asc(uploadChunksPg.fileId), asc(uploadChunksPg.chunkIndex));
      return rows.map((r) => ({
        fileId: publicByInternal.get(r.fileId) ?? r.fileId,
        chunkIndex: r.chunkIndex,
        content: r.content,
        embedding: r.embeddingJson || [],
      }));
    }

    const db = getSqliteDb();
    const fileRows = await db
      .select({ id: uploadFiles.id, externalId: uploadFiles.externalId })
      .from(uploadFiles)
      .where(
        or(
          inArray(uploadFiles.id, fileIds),
          inArray(uploadFiles.externalId, fileIds),
        ),
      );
    const internalIds = fileRows.map((r) => r.id);
    if (internalIds.length === 0) return [];
    const publicByInternal = new Map(
      fileRows.map((r) => [r.id, r.externalId ?? r.id]),
    );
    const rows = await db
      .select()
      .from(uploadChunks)
      .where(inArray(uploadChunks.fileId, internalIds))
      .orderBy(asc(uploadChunks.fileId), asc(uploadChunks.chunkIndex));
    return rows.map((r) => ({
      fileId: publicByInternal.get(r.fileId) ?? r.fileId,
      chunkIndex: r.chunkIndex,
      content: r.content,
      embedding: r.embedding || [],
    }));
  },

  async searchUploadChunksPgVector(
    fileIds: string[],
    queryEmbedding: number[],
    topK: number,
  ): Promise<
    { fileId: string; chunkIndex: number; content: string; score: number }[] | null
  > {
    await connectDb();
    if (
      getDbBackend() !== 'postgres' ||
      fileIds.length === 0 ||
      queryEmbedding.length !== PGVECTOR_HALFVEC_DIMS
    ) {
      return null;
    }

    try {
      const pool = getPgPool();
      const vecLiteral = `[${queryEmbedding.join(',')}]`;
      const res = await pool.query(
        `SELECT file_id, chunk_index, content,
                1 - (embedding <=> $1::halfvec(${PGVECTOR_HALFVEC_DIMS})) AS score
         FROM upload_chunks
         WHERE file_id = ANY($2::text[]) AND embedding IS NOT NULL
         ORDER BY embedding <=> $1::halfvec(${PGVECTOR_HALFVEC_DIMS}) ASC
         LIMIT $3`,
        [vecLiteral, fileIds, topK],
      );
      if (res.rows.length === 0) return null;
      return res.rows.map((row) => ({
        fileId: row.file_id,
        chunkIndex: Number(row.chunk_index),
        content: row.content,
        score: Number(row.score),
      }));
    } catch (err) {
      logger.warn(
        'pgvector upload search failed, falling back to in-memory similarity',
        { ...errorFields(err), error: redactDbError(err) },
      );
      return null;
    }
  },

  async countUsers(): Promise<number> {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const pool = getPgPool();
      const res = await pool.query('SELECT COUNT(*)::int AS cnt FROM users');
      return Number(res.rows[0]?.cnt ?? 0);
    }
    const sqlite = getSqliteInstance();
    const row = sqlite.prepare('SELECT COUNT(*) AS cnt FROM users').get() as {
      cnt?: number;
    };
    return Number(row?.cnt ?? 0);
  },

  async upsertOidcUser(input: {
    oidcSub: string;
    issuer: string;
    username: string;
    email?: string | null;
    name?: string | null;
    groups: string[];
    role: 'admin' | 'user';
  }): Promise<UserRecord> {
    await connectDb();
    const now = new Date();

    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const existing = await db
        .select()
        .from(usersPg)
        .where(
          and(
            eq(usersPg.issuer, input.issuer),
            eq(usersPg.oidcSubject, input.oidcSub),
          ),
        )
        .limit(1);

      if (existing[0]) {
        const updated = await db
          .update(usersPg)
          .set({
            username: input.username,
            email: input.email ?? null,
            displayName: input.name ?? null,
            groups: input.groups,
            role: input.role,
            lastLoginAt: now,
            updatedAt: now,
          })
          .where(eq(usersPg.id, existing[0].id))
          .returning();
        return mapUserRow(updated[0]!);
      }

      const id = crypto.randomUUID();
      const inserted = await db
        .insert(usersPg)
        .values({
          id,
          oidcSubject: input.oidcSub,
          issuer: input.issuer,
          username: input.username,
          email: input.email ?? null,
          displayName: input.name ?? null,
          groups: input.groups,
          role: input.role,
          preferences: {},
          createdAt: now,
          updatedAt: now,
          lastLoginAt: now,
        })
        .returning();
      return mapUserRow(inserted[0]!);
    }

    const db = getSqliteDb();
    const existing = await db
      .select()
      .from(users)
      .where(
        and(eq(users.issuer, input.issuer), eq(users.oidcSubject, input.oidcSub)),
      )
      .limit(1);

    if (existing[0]) {
      await db
        .update(users)
        .set({
          username: input.username,
          email: input.email ?? null,
          displayName: input.name ?? null,
          groups: input.groups,
          role: input.role,
          lastLoginAt: now,
          updatedAt: now,
        })
        .where(eq(users.id, existing[0].id))
        .execute();
      return (await this.findUserById(existing[0].id))!;
    }

    const id = crypto.randomUUID();
    await db
      .insert(users)
      .values({
        id,
        oidcSubject: input.oidcSub,
        issuer: input.issuer,
        username: input.username,
        email: input.email ?? null,
        displayName: input.name ?? null,
        groups: input.groups,
        role: input.role,
        preferences: {},
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now,
      })
      .execute();

    return (await this.findUserById(id))!;
  },

  async findUserById(id: string): Promise<UserRecord | null> {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return null;
      }
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(usersPg)
        .where(eq(usersPg.id, id))
        .limit(1);
      return rows[0] ? mapUserRow(rows[0]) : null;
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    return rows[0] ? mapUserRow(rows[0]) : null;
  },

  async updateUserSettings(
    userId: string,
    patch: {
      preferences?: Record<string, unknown>;
      personalization?: Record<string, unknown>;
    },
  ): Promise<UserRecord | null> {
    await connectDb();
    const existing = await this.findUserById(userId);
    if (!existing) return null;

    const nextPreferences = patch.preferences
      ? { ...existing.preferences, ...patch.preferences }
      : existing.preferences;
    const nextPersonalization = patch.personalization
      ? { ...existing.personalization, ...patch.personalization }
      : existing.personalization;
    const storedPreferences = mergeUserPreferences(
      nextPreferences,
      nextPersonalization,
    );
    const now = new Date();

    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .update(usersPg)
        .set({
          preferences: storedPreferences,
          updatedAt: now,
        })
        .where(eq(usersPg.id, userId));
    } else {
      const db = getSqliteDb();
      await db
        .update(users)
        .set({
          preferences: storedPreferences,
          updatedAt: now,
        })
        .where(eq(users.id, userId))
        .execute();
    }

    return this.findUserById(userId);
  },

  async healthCheck(): Promise<DbHealthInfo> {
    const backend = getDbBackend();
    const start = Date.now();

    if (backend === 'postgres') {
      try {
        await connectDb();
        const pool = getPgPool();
        const verRes = await pool.query('SELECT version() AS version');
        const extRes = await pool.query(
          "SELECT extversion FROM pg_extension WHERE extname = 'vector' LIMIT 1",
        );
        return {
          backend: 'postgres',
          ok: true,
          latencyMs: Date.now() - start,
          version: verRes.rows[0]?.version,
          pgvectorVersion: extRes.rows[0]?.extversion ?? null,
        };
      } catch (err) {
        return {
          backend: 'postgres',
          ok: false,
          latencyMs: Date.now() - start,
          error: redactDbError(err),
        };
      }
    }

    try {
      await connectDb();
      const sqlite = getSqliteInstance();
      const row = sqlite.prepare('SELECT sqlite_version() AS version').get() as
        | { version?: string }
        | undefined;
      return {
        backend: 'sqlite',
        ok: true,
        latencyMs: Date.now() - start,
        version: row?.version ? `SQLite ${row.version}` : 'SQLite',
      };
    } catch (err) {
      return {
        backend: 'sqlite',
        ok: false,
        latencyMs: Date.now() - start,
        error: redactDbError(err),
      };
    }
  },

  async createResearchJob(job: ResearchJobRecord): Promise<void> {
    await insertResearchJob(job);
    await saveRunFile(job.id, briefText(job.query, job.instructions));
  },

  async updateResearchJob(
    id: string,
    patch: Partial<
      Pick<
        ResearchJobRecord,
        'status' | 'planJson' | 'sourceRegistryJson' | 'error' | 'completedAt'
      >
    >,
  ): Promise<void> {
    await connectDb();
    const updatedAt = new Date();
    const values: {
      updatedAt: Date;
      status?: string;
      planJson?: Record<string, unknown> | null;
      sourceRegistryJson?: Record<string, unknown>[];
      error?: string | null;
      completedAt?: Date | null;
    } = { updatedAt };
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.planJson !== undefined) values.planJson = patch.planJson;
    if (patch.sourceRegistryJson !== undefined) {
      values.sourceRegistryJson = patch.sourceRegistryJson;
    }
    if (patch.error !== undefined) values.error = patch.error;
    if (patch.completedAt !== undefined) {
      values.completedAt = toNullableDbDate(patch.completedAt);
    }

    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .update(researchJobsPg)
        .set(values)
        .where(researchJobPgWhere(id));
    } else {
      const db = getSqliteDb();
      await db
        .update(researchJobs)
        .set(values)
        .where(researchJobSqliteWhere(id))
        .execute();
    }
    if (patch.status !== undefined) await saveRunFile(id);
  },

  async getResearchJob(id: string): Promise<ResearchJobRecord | null> {
    await connectDb();
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const rows = await db
        .select()
        .from(researchJobsPg)
        .where(researchJobPgWhere(id))
        .limit(1);
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.externalId ?? r.id,
        chatId: r.chatId ?? null,
        messageId: r.messageId ?? null,
        userId: r.userId ?? null,
        createdBy: r.createdBy,
        tenantId: normalizeTenantId(r.tenantId),
        status: r.status,
        effort: r.effort,
        query: r.query,
        configJson: r.configJson || {},
        planJson: r.planJson ?? null,
        sourceRegistryJson: r.sourceRegistryJson || [],
        agenticDigest: r.agenticDigest ?? null,
        error: r.error,
        createdAt: toIsoString(r.createdAt),
        updatedAt: toIsoString(r.updatedAt),
        completedAt: toNullableIsoString(r.completedAt),
      };
    }

    const db = getSqliteDb();
    const r = await db.query.researchJobs.findFirst({
      where: researchJobSqliteWhere(id),
    });
    if (!r) return null;
    return {
      id: r.externalId ?? r.id,
      chatId: r.chatId ?? null,
      messageId: r.messageId ?? null,
      userId: r.userId ?? null,
      createdBy: r.createdBy,
      tenantId: normalizeTenantId(r.tenantId),
      status: r.status,
      effort: r.effort,
      query: r.query,
      configJson: r.configJson || {},
      planJson: r.planJson ?? null,
      sourceRegistryJson: r.sourceRegistryJson || [],
      agenticDigest: r.agenticDigest ?? null,
      error: r.error,
      createdAt: toIsoString(r.createdAt),
      updatedAt: toIsoString(r.updatedAt),
      completedAt: toNullableIsoString(r.completedAt),
    };
  },

  async listResearchJobsByChat(chatId: string): Promise<ResearchJobRecord[]> {
    await connectDb();
    const resolvedChat = await resolveChatRow(chatId);
    if (!resolvedChat) return [];
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(researchJobsPg)
        .where(eq(researchJobsPg.chatId, resolvedChat.id))
        .orderBy(desc(researchJobsPg.createdAt));
      return rows.map((r) => ({
        id: r.externalId ?? r.id,
        chatId: r.chatId ?? null,
        messageId: r.messageId ?? null,
        userId: r.userId ?? null,
        createdBy: r.createdBy,
        tenantId: normalizeTenantId(r.tenantId),
        status: r.status,
        effort: r.effort,
        query: r.query,
        configJson: r.configJson || {},
        planJson: r.planJson ?? null,
        sourceRegistryJson: r.sourceRegistryJson || [],
        agenticDigest: r.agenticDigest ?? null,
        error: r.error,
        createdAt: toIsoString(r.createdAt),
        updatedAt: toIsoString(r.updatedAt),
        completedAt: toNullableIsoString(r.completedAt),
      }));
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchJobs)
      .where(eq(researchJobs.chatId, resolvedChat.id))
      .orderBy(desc(researchJobs.createdAt));
    return rows.map((r) => ({
      id: r.externalId ?? r.id,
      chatId: r.chatId ?? null,
      messageId: r.messageId ?? null,
      userId: r.userId ?? null,
      createdBy: r.createdBy,
      tenantId: normalizeTenantId(r.tenantId),
      status: r.status,
      effort: r.effort,
      query: r.query,
      configJson: r.configJson || {},
      planJson: r.planJson ?? null,
      sourceRegistryJson: r.sourceRegistryJson || [],
      agenticDigest: r.agenticDigest ?? null,
      error: r.error,
      createdAt: toIsoString(r.createdAt),
      updatedAt: toIsoString(r.updatedAt),
      completedAt: toNullableIsoString(r.completedAt),
    }));
  },

  async upsertResearchJobSubagent(
    sub: ResearchJobSubagentRecord,
  ): Promise<void> {
    await connectDb();
    const resolvedJob = await resolveResearchJobRow(sub.jobId);
    const jobId = resolvedJob?.id ?? sub.jobId;
    const tenantId = normalizeTenantId(resolvedJob?.tenantId);
    const isUuid = isUuidString(sub.id);
    const id = isUuid ? sub.id : crypto.randomUUID();
    const externalId = isUuid ? null : sub.id;
    const startedAt = toNullableDbDate(sub.startedAt);
    const finishedAt = toNullableDbDate(sub.finishedAt);
    const createdAt = new Date();
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .insert(researchJobSubagentsPg)
        .values({
          id,
          externalId,
          jobId,
          specialist: sub.specialist,
          goal: sub.goal,
          modelRole: sub.modelRole,
          status: sub.status,
          stepsUsed: sub.stepsUsed,
          maxSteps: sub.maxSteps,
          summary: sub.summary ?? null,
          scratchpadKey: sub.scratchpadKey ?? null,
          startedAt,
          finishedAt,
          error: sub.error ?? null,
          createdAt,
          tenantId,
        })
        .onConflictDoUpdate({
          target: isUuid
            ? researchJobSubagentsPg.id
            : researchJobSubagentsPg.externalId,
          set: {
            status: sub.status,
            stepsUsed: sub.stepsUsed,
            maxSteps: sub.maxSteps,
            summary: sub.summary ?? null,
            scratchpadKey: sub.scratchpadKey ?? null,
            startedAt,
            finishedAt,
            error: sub.error ?? null,
          },
        });
      return;
    }

    const db = getSqliteDb();
    await db
      .insert(researchJobSubagents)
      .values({
        id,
        externalId,
        jobId,
        specialist: sub.specialist,
        goal: sub.goal,
        modelRole: sub.modelRole,
        status: sub.status,
        stepsUsed: sub.stepsUsed,
        maxSteps: sub.maxSteps,
        summary: sub.summary ?? null,
        scratchpadKey: sub.scratchpadKey ?? null,
        startedAt,
        finishedAt,
        error: sub.error ?? null,
        createdAt,
        tenantId,
      })
      .onConflictDoUpdate({
        target: isUuid
          ? researchJobSubagents.id
          : researchJobSubagents.externalId,
        set: {
          status: sub.status,
          stepsUsed: sub.stepsUsed,
          maxSteps: sub.maxSteps,
          summary: sub.summary ?? null,
          scratchpadKey: sub.scratchpadKey ?? null,
          startedAt,
          finishedAt,
          error: sub.error ?? null,
        },
      })
      .execute();
  },

  async listResearchJobSubagents(
    jobId: string,
  ): Promise<ResearchJobSubagentRecord[]> {
    await connectDb();
    const resolved = await resolveResearchJobRow(jobId);
    if (!resolved) return [];
    const publicJobId = resolved.externalId ?? resolved.id;
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const rows = await db
        .select()
        .from(researchJobSubagentsPg)
        .where(eq(researchJobSubagentsPg.jobId, resolved.id));
      return rows.map((r) => ({
        id: r.externalId ?? r.id,
        jobId: publicJobId,
        specialist: r.specialist,
        goal: r.goal,
        modelRole: r.modelRole,
        status: r.status,
        stepsUsed: r.stepsUsed,
        maxSteps: r.maxSteps,
        summary: r.summary,
        scratchpadKey: r.scratchpadKey,
        startedAt: toNullableIsoString(r.startedAt),
        finishedAt: toNullableIsoString(r.finishedAt),
        error: r.error,
      }));
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchJobSubagents)
      .where(eq(researchJobSubagents.jobId, resolved.id));
    return rows.map((r) => ({
      id: r.externalId ?? r.id,
      jobId: publicJobId,
      specialist: r.specialist,
      goal: r.goal,
      modelRole: r.modelRole,
      status: r.status,
      stepsUsed: r.stepsUsed,
      maxSteps: r.maxSteps,
      summary: r.summary,
      scratchpadKey: r.scratchpadKey,
      startedAt: toNullableIsoString(r.startedAt),
      finishedAt: toNullableIsoString(r.finishedAt),
      error: r.error,
    }));
  },

  async putResearchJobArtifact(
    artifact: ResearchJobArtifactRecord,
  ): Promise<void> {
    await connectDb();
    const resolvedJob = await resolveResearchJobRow(artifact.jobId);
    const jobId = resolvedJob?.id ?? artifact.jobId;
    const tenantId = normalizeTenantId(resolvedJob?.tenantId);
    const isUuid = isUuidString(artifact.id);
    const id = isUuid ? artifact.id : crypto.randomUUID();
    const externalId = isUuid ? null : artifact.id;
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .insert(researchJobArtifactsPg)
        .values({
          id,
          externalId,
          jobId,
          key: artifact.key,
          kind: artifact.kind,
          contentText: artifact.contentText ?? null,
          s3Key: artifact.s3Key ?? null,
          createdBy: artifact.createdBy,
          createdAt: toDbDate(artifact.createdAt),
          tenantId,
        })
        .onConflictDoUpdate({
          target: isUuid
            ? researchJobArtifactsPg.id
            : researchJobArtifactsPg.externalId,
          set: {
            kind: artifact.kind,
            contentText: artifact.contentText ?? null,
            s3Key: artifact.s3Key ?? null,
            createdBy: artifact.createdBy,
          },
        });
      return;
    }

    const db = getSqliteDb();
    await db
      .insert(researchJobArtifacts)
      .values({
        id,
        externalId,
        jobId,
        key: artifact.key,
        kind: artifact.kind,
        contentText: artifact.contentText ?? null,
        s3Key: artifact.s3Key ?? null,
        createdBy: artifact.createdBy,
        createdAt: toDbDate(artifact.createdAt),
        tenantId,
      })
      .onConflictDoUpdate({
        target: isUuid
          ? researchJobArtifacts.id
          : researchJobArtifacts.externalId,
        set: {
          kind: artifact.kind,
          contentText: artifact.contentText ?? null,
          s3Key: artifact.s3Key ?? null,
          createdBy: artifact.createdBy,
        },
      })
      .execute();
  },

  async listResearchJobArtifacts(
    jobId: string,
  ): Promise<ResearchJobArtifactRecord[]> {
    await connectDb();
    const resolved = await resolveResearchJobRow(jobId);
    if (!resolved) return [];
    const publicJobId = resolved.externalId ?? resolved.id;
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const rows = await db
        .select()
        .from(researchJobArtifactsPg)
        .where(eq(researchJobArtifactsPg.jobId, resolved.id))
        .orderBy(asc(researchJobArtifactsPg.createdAt));
      return rows.map((r) => ({
        id: r.externalId ?? r.id,
        jobId: publicJobId,
        key: r.key,
        kind: r.kind,
        contentText: r.contentText,
        s3Key: r.s3Key,
        createdBy: r.createdBy,
        createdAt: toIsoString(r.createdAt),
      }));
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(researchJobArtifacts)
      .where(eq(researchJobArtifacts.jobId, resolved.id))
      .orderBy(asc(researchJobArtifacts.createdAt));
    return rows.map((r) => ({
      id: r.externalId ?? r.id,
      jobId: publicJobId,
      key: r.key,
      kind: r.kind,
      contentText: r.contentText,
      s3Key: r.s3Key,
      createdBy: r.createdBy,
      createdAt: toIsoString(r.createdAt),
    }));
  },
};

export default dbRepo;

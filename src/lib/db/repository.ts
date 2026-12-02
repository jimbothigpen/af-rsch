import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { Block } from '../types';
import type { SearchSources } from '../agents/search/types';
import {
  getDbBackend,
  getPgDb,
  getPgPool,
  getPgReadDb,
  getSqliteDb,
  getSqliteInstance,
} from './client';
import {
  appConfig,
  chats,
  DBFile,
  messages,
  uploadChunks,
  uploadFiles,
  users,
  userSessions,
} from './schema.sqlite';
import {
  appConfigPg,
  chatsPg,
  messagesPg,
  uploadChunksPg,
  uploadFilesPg,
  usersPg,
  userSessionsPg,
} from './schema.pg';

export interface ChatRecord {
  id: string;
  userId?: string | null;
  title: string;
  createdAt: string;
  sources: SearchSources[];
  files: DBFile[];
}

export interface MessageRecord {
  id: number;
  messageId: string;
  chatId: string;
  backendId: string;
  query: string;
  createdAt: string;
  responseBlocks: Block[];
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
  preferences: Record<string, any>;
  personalization: Record<string, any>;
  createdAt: string;
  lastLoginAt: string;
}

export interface UserSessionRecord {
  id: string;
  userId: string;
  expiresAt: string;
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

export const dbRepo = {
  async listChats(userId?: string | null): Promise<ChatRecord[]> {
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = userId
        ? await db
            .select()
            .from(chatsPg)
            .where(eq(chatsPg.userId, userId))
            .orderBy(desc(chatsPg.createdAt))
        : await db.select().from(chatsPg).orderBy(desc(chatsPg.createdAt));
      return rows.map((r) => ({
        id: r.id,
        userId: r.userId,
        title: r.title,
        createdAt: r.createdAt,
        sources: r.sources || [],
        files: r.files || [],
      }));
    }

    const db = getSqliteDb();
    const rows = userId
      ? await db
          .select()
          .from(chats)
          .where(eq(chats.userId, userId))
          .orderBy(desc(chats.createdAt))
      : await db.select().from(chats).orderBy(desc(chats.createdAt));
    return rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      title: r.title,
      createdAt: r.createdAt,
      sources: r.sources || [],
      files: r.files || [],
    }));
  },

  async findChatById(
    id: string,
    userId?: string | null,
  ): Promise<ChatRecord | null> {
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const whereClause = userId
        ? and(eq(chatsPg.id, id), eq(chatsPg.userId, userId))
        : eq(chatsPg.id, id);
      const rows = await db.select().from(chatsPg).where(whereClause).limit(1);
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.id,
        userId: r.userId,
        title: r.title,
        createdAt: r.createdAt,
        sources: r.sources || [],
        files: r.files || [],
      };
    }

    const db = getSqliteDb();
    const whereClause = userId
      ? and(eq(chats.id, id), eq(chats.userId, userId))
      : eq(chats.id, id);
    const rows = await db.select().from(chats).where(whereClause).limit(1);
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      userId: r.userId,
      title: r.title,
      createdAt: r.createdAt,
      sources: r.sources || [],
      files: r.files || [],
    };
  },

  async ensureChatExists(chat: ChatRecord): Promise<void> {
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .insert(chatsPg)
        .values({
          id: chat.id,
          userId: chat.userId ?? null,
          title: chat.title,
          createdAt: chat.createdAt,
          sources: chat.sources,
          files: chat.files,
        })
        .onConflictDoNothing({ target: chatsPg.id });
      return;
    }

    const db = getSqliteDb();
    await db
      .insert(chats)
      .values({
        id: chat.id,
        userId: chat.userId ?? null,
        title: chat.title,
        createdAt: chat.createdAt,
        sources: chat.sources,
        files: chat.files,
      })
      .onConflictDoNothing({ target: chats.id });
  },

  async deleteChatWithMessages(
    id: string,
    userId?: string | null,
  ): Promise<boolean> {
    const existing = await this.findChatById(id, userId);
    if (!existing) return false;

    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db.transaction(async (tx) => {
        await tx.delete(messagesPg).where(eq(messagesPg.chatId, id));
        await tx.delete(chatsPg).where(eq(chatsPg.id, id));
      });
      return true;
    }

    const db = getSqliteDb();
    await db.delete(messages).where(eq(messages.chatId, id)).execute();
    await db.delete(chats).where(eq(chats.id, id)).execute();
    return true;
  },

  async listMessagesByChatId(chatId: string): Promise<MessageRecord[]> {
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(messagesPg)
        .where(eq(messagesPg.chatId, chatId))
        .orderBy(asc(messagesPg.id));
      return rows.map((r) => ({
        id: r.id,
        messageId: r.messageId,
        chatId: r.chatId,
        backendId: r.backendId,
        query: r.query,
        createdAt: r.createdAt,
        responseBlocks: r.responseBlocks || [],
        status: r.status || 'answering',
      }));
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(messages)
      .where(eq(messages.chatId, chatId))
      .orderBy(asc(messages.id));
    return rows.map((r) => ({
      id: r.id,
      messageId: r.messageId,
      chatId: r.chatId,
      backendId: r.backendId,
      query: r.query,
      createdAt: r.createdAt,
      responseBlocks: r.responseBlocks || [],
      status: r.status || 'answering',
    }));
  },

  async upsertMessageAnswering(input: {
    chatId: string;
    messageId: string;
    backendId: string;
    query: string;
  }): Promise<void> {
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const existingRows = await db
        .select()
        .from(messagesPg)
        .where(
          and(
            eq(messagesPg.chatId, input.chatId),
            eq(messagesPg.messageId, input.messageId),
          ),
        )
        .limit(1);
      const exists = existingRows[0];

      if (!exists) {
        await db.insert(messagesPg).values({
          chatId: input.chatId,
          messageId: input.messageId,
          backendId: input.backendId,
          query: input.query,
          createdAt: new Date().toISOString(),
          status: 'answering',
          responseBlocks: [],
        });
      } else {
        await db.transaction(async (tx) => {
          await tx
            .delete(messagesPg)
            .where(
              and(
                eq(messagesPg.chatId, input.chatId),
                gt(messagesPg.id, exists.id),
              ),
            );
          await tx
            .update(messagesPg)
            .set({
              status: 'answering',
              backendId: input.backendId,
              responseBlocks: [],
            })
            .where(
              and(
                eq(messagesPg.chatId, input.chatId),
                eq(messagesPg.messageId, input.messageId),
              ),
            );
        });
      }
      return;
    }

    const db = getSqliteDb();
    const exists = await db.query.messages.findFirst({
      where: and(
        eq(messages.chatId, input.chatId),
        eq(messages.messageId, input.messageId),
      ),
    });

    if (!exists) {
      await db.insert(messages).values({
        chatId: input.chatId,
        messageId: input.messageId,
        backendId: input.backendId,
        query: input.query,
        createdAt: new Date().toISOString(),
        status: 'answering',
        responseBlocks: [],
      });
    } else {
      await db
        .delete(messages)
        .where(
          and(eq(messages.chatId, input.chatId), gt(messages.id, exists.id)),
        )
        .execute();
      await db
        .update(messages)
        .set({
          status: 'answering',
          backendId: input.backendId,
          responseBlocks: [],
        })
        .where(
          and(
            eq(messages.chatId, input.chatId),
            eq(messages.messageId, input.messageId),
          ),
        )
        .execute();
    }
  },

  async updateMessageResult(input: {
    chatId: string;
    messageId: string;
    status: 'answering' | 'completed' | 'error';
    responseBlocks: Block[];
  }): Promise<void> {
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
            eq(messagesPg.chatId, input.chatId),
            eq(messagesPg.messageId, input.messageId),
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
          eq(messages.chatId, input.chatId),
          eq(messages.messageId, input.messageId),
        ),
      )
      .execute();
  },

  async getAppConfig<T = Record<string, any>>(
    key: string,
  ): Promise<{ value: T; version: number; updatedAt: string } | null> {
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const rows = await db
        .select()
        .from(appConfigPg)
        .where(eq(appConfigPg.key, key))
        .limit(1);
      const r = rows[0];
      return r
        ? { value: r.value as T, version: r.version, updatedAt: r.updatedAt }
        : null;
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(appConfig)
      .where(eq(appConfig.key, key))
      .limit(1);
    const r = rows[0];
    return r
      ? { value: r.value as T, version: r.version, updatedAt: r.updatedAt }
      : null;
  },

  async setAppConfig(
    key: string,
    value: Record<string, any>,
    version = 1,
  ): Promise<void> {
    const now = new Date().toISOString();
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .insert(appConfigPg)
        .values({ key, value, version, updatedAt: now })
        .onConflictDoUpdate({
          target: appConfigPg.key,
          set: { value, version, updatedAt: now },
        });
      return;
    }

    const db = getSqliteDb();
    await db
      .insert(appConfig)
      .values({ key, value, version, updatedAt: now })
      .onConflictDoUpdate({
        target: appConfig.key,
        set: { value, version, updatedAt: now },
      });
  },

  async createUploadFile(record: UploadFileRecord): Promise<void> {
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .insert(uploadFilesPg)
        .values({
          id: record.id,
          userId: record.userId ?? null,
          name: record.name,
          mimeType: record.mimeType,
          sizeBytes: record.sizeBytes,
          s3Key: record.s3Key ?? null,
          localPath: record.localPath ?? null,
          embeddingModel: record.embeddingModel ?? null,
          createdAt: record.createdAt,
        })
        .onConflictDoNothing({ target: uploadFilesPg.id });
      return;
    }

    const db = getSqliteDb();
    await db
      .insert(uploadFiles)
      .values({
        id: record.id,
        userId: record.userId ?? null,
        name: record.name,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        s3Key: record.s3Key ?? null,
        localPath: record.localPath ?? null,
        embeddingModel: record.embeddingModel ?? null,
        createdAt: record.createdAt,
      })
      .onConflictDoNothing({ target: uploadFiles.id });
  },

  async getUploadFile(
    id: string,
    userId?: string | null,
  ): Promise<UploadFileRecord | null> {
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const whereClause = userId
        ? and(eq(uploadFilesPg.id, id), eq(uploadFilesPg.userId, userId))
        : eq(uploadFilesPg.id, id);
      const rows = await db
        .select()
        .from(uploadFilesPg)
        .where(whereClause)
        .limit(1);
      const r = rows[0];
      return r ?? null;
    }

    const db = getSqliteDb();
    const whereClause = userId
      ? and(eq(uploadFiles.id, id), eq(uploadFiles.userId, userId))
      : eq(uploadFiles.id, id);
    const rows = await db
      .select()
      .from(uploadFiles)
      .where(whereClause)
      .limit(1);
    const r = rows[0];
    return r ?? null;
  },

  async insertUploadChunks(chunks: UploadChunkRecord[]): Promise<void> {
    if (chunks.length === 0) return;
    const now = new Date().toISOString();

    if (getDbBackend() === 'postgres') {
      const pool = getPgPool();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const c of chunks) {
          const canStoreHalfvec =
            Array.isArray(c.embedding) &&
            c.embedding.length === PGVECTOR_HALFVEC_DIMS;
          const vecLiteral = canStoreHalfvec
            ? `[${c.embedding.join(',')}]`
            : null;
          await client.query(
            `INSERT INTO upload_chunks (file_id, chunk_index, content, embedding_json, embedding, created_at)
             VALUES ($1, $2, $3, $4::jsonb, $5::halfvec(${PGVECTOR_HALFVEC_DIMS}), $6)`,
            [
              c.fileId,
              c.chunkIndex,
              c.content,
              JSON.stringify(c.embedding),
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
    for (const c of chunks) {
      await db.insert(uploadChunks).values({
        fileId: c.fileId,
        chunkIndex: c.chunkIndex,
        content: c.content,
        embedding: c.embedding,
        createdAt: now,
      });
    }
  },

  async getUploadChunksByFileIds(
    fileIds: string[],
  ): Promise<UploadChunkRecord[]> {
    if (fileIds.length === 0) return [];

    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(uploadChunksPg)
        .where(inArray(uploadChunksPg.fileId, fileIds))
        .orderBy(asc(uploadChunksPg.fileId), asc(uploadChunksPg.chunkIndex));
      return rows.map((r) => ({
        fileId: r.fileId,
        chunkIndex: r.chunkIndex,
        content: r.content,
        embedding: r.embeddingJson || [],
      }));
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(uploadChunks)
      .where(inArray(uploadChunks.fileId, fileIds))
      .orderBy(asc(uploadChunks.fileId), asc(uploadChunks.chunkIndex));
    return rows.map((r) => ({
      fileId: r.fileId,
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
      console.warn(
        'pgvector upload search failed, falling back to in-memory similarity:',
        err instanceof Error ? err.message : err,
      );
      return null;
    }
  },

  async countUsers(): Promise<number> {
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
    const now = new Date().toISOString();

    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      const existing = await db
        .select()
        .from(usersPg)
        .where(
          and(
            eq(usersPg.issuer, input.issuer),
            eq(usersPg.oidcSub, input.oidcSub),
          ),
        )
        .limit(1);

      if (existing[0]) {
        const updated = await db
          .update(usersPg)
          .set({
            username: input.username,
            email: input.email ?? null,
            name: input.name ?? null,
            groups: input.groups,
            role: input.role,
            lastLoginAt: now,
          })
          .where(eq(usersPg.id, existing[0].id))
          .returning();
        const r = updated[0];
        return {
          ...r,
          groups: r.groups || [],
          preferences: r.preferences || {},
          personalization: r.personalization || {},
        };
      }

      const id = crypto.randomUUID();
      const inserted = await db
        .insert(usersPg)
        .values({
          id,
          oidcSub: input.oidcSub,
          issuer: input.issuer,
          username: input.username,
          email: input.email ?? null,
          name: input.name ?? null,
          groups: input.groups,
          role: input.role,
          preferences: {},
          personalization: {},
          createdAt: now,
          lastLoginAt: now,
        })
        .returning();
      const r = inserted[0];
      return {
        ...r,
        groups: r.groups || [],
        preferences: r.preferences || {},
        personalization: r.personalization || {},
      };
    }

    const db = getSqliteDb();
    const existing = await db
      .select()
      .from(users)
      .where(
        and(eq(users.issuer, input.issuer), eq(users.oidcSub, input.oidcSub)),
      )
      .limit(1);

    if (existing[0]) {
      await db
        .update(users)
        .set({
          username: input.username,
          email: input.email ?? null,
          name: input.name ?? null,
          groups: input.groups,
          role: input.role,
          lastLoginAt: now,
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
        oidcSub: input.oidcSub,
        issuer: input.issuer,
        username: input.username,
        email: input.email ?? null,
        name: input.name ?? null,
        groups: input.groups,
        role: input.role,
        preferences: {},
        personalization: {},
        createdAt: now,
        lastLoginAt: now,
      })
      .execute();

    return (await this.findUserById(id))!;
  },

  async findUserById(id: string): Promise<UserRecord | null> {
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(usersPg)
        .where(eq(usersPg.id, id))
        .limit(1);
      const r = rows[0];
      if (!r) return null;
      return {
        ...r,
        groups: r.groups || [],
        preferences: r.preferences || {},
        personalization: r.personalization || {},
      };
    }

    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    const r = rows[0];
    if (!r) return null;
    return {
      ...r,
      groups: r.groups || [],
      preferences: r.preferences || {},
      personalization: r.personalization || {},
    };
  },

  async updateUserSettings(
    userId: string,
    patch: {
      preferences?: Record<string, any>;
      personalization?: Record<string, any>;
    },
  ): Promise<UserRecord | null> {
    const existing = await this.findUserById(userId);
    if (!existing) return null;

    const nextPreferences = patch.preferences
      ? { ...existing.preferences, ...patch.preferences }
      : existing.preferences;
    const nextPersonalization = patch.personalization
      ? { ...existing.personalization, ...patch.personalization }
      : existing.personalization;

    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db
        .update(usersPg)
        .set({
          preferences: nextPreferences,
          personalization: nextPersonalization,
        })
        .where(eq(usersPg.id, userId));
    } else {
      const db = getSqliteDb();
      await db
        .update(users)
        .set({
          preferences: nextPreferences,
          personalization: nextPersonalization,
        })
        .where(eq(users.id, userId))
        .execute();
    }

    return this.findUserById(userId);
  },

  async createUserSession(session: UserSessionRecord): Promise<void> {
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db.insert(userSessionsPg).values(session);
      return;
    }
    const db = getSqliteDb();
    await db.insert(userSessions).values(session).execute();
  },

  async getUserSession(id: string): Promise<UserSessionRecord | null> {
    if (getDbBackend() === 'postgres') {
      const db = getPgReadDb();
      const rows = await db
        .select()
        .from(userSessionsPg)
        .where(eq(userSessionsPg.id, id))
        .limit(1);
      return rows[0] ?? null;
    }
    const db = getSqliteDb();
    const rows = await db
      .select()
      .from(userSessions)
      .where(eq(userSessions.id, id))
      .limit(1);
    return rows[0] ?? null;
  },

  async deleteUserSession(id: string): Promise<void> {
    if (getDbBackend() === 'postgres') {
      const db = getPgDb();
      await db.delete(userSessionsPg).where(eq(userSessionsPg.id, id));
      return;
    }
    const db = getSqliteDb();
    await db.delete(userSessions).where(eq(userSessions.id, id)).execute();
  },

  async healthCheck(): Promise<DbHealthInfo> {
    const backend = getDbBackend();
    const start = Date.now();

    if (backend === 'postgres') {
      try {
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
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    try {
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
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export default dbRepo;

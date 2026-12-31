import crypto from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import {
  convertTable,
  coreMigrations,
  fullTextMigrations,
  isoTextToTimestamp,
  mcpServersMigrations,
  normalizeColumns,
  runAdvisoryMigrations,
  toJsonText,
  withTransaction,
  type DbClient,
  type Migration,
  type TransactionClient,
} from '@agent-fabric/core/db';
import { getEnvInt, getEnvOrFile } from '../config/env';
import { connectDb, getCoreDbClient } from './client';
import { errorFields, logger } from '../logger';

export const PGVECTOR_HALFVEC_DIMS = 2560;

let migrationsPromise: Promise<void> | null = null;

function sanitizeSql(content: string) {
  const statements = content
    .split(/--> statement-breakpoint/g)
    .map((stmt) =>
      stmt
        .split(/\r?\n/)
        .filter((l) => !l.trim().startsWith('-->'))
        .join('\n')
        .trim(),
    )
    .filter((stmt) => stmt.length > 0);

  return statements;
}

/**
 * Core records a step in `ran_migrations` when its `run` returns, so a step
 * whose objects an older database already has returns without running its SQL.
 */
function step(
  id: string,
  present: (tx: TransactionClient) => boolean | Promise<boolean>,
  apply: (tx: TransactionClient) => unknown,
): Migration {
  return {
    id: `af_rsch_schema_${id}`,
    pg: [],
    sqlite: [],
    run: (tx) =>
      tx.backend === 'postgres'
        ? Promise.resolve(present(tx)).then((done) => (done ? undefined : apply(tx)))
        : present(tx)
          ? undefined
          : apply(tx),
  };
}

function execSql(tx: TransactionClient, sql: string): unknown {
  return tx.backend === 'postgres' ? tx.client.query(sql) : tx.sqlite.exec(sql);
}

/** Whether a table or index of this name is there. */
function hasRelation(tx: TransactionClient, name: string): boolean | Promise<boolean> {
  return tx.backend === 'postgres'
    ? tx.client
        .query('SELECT to_regclass($1) IS NOT NULL AS found', [name])
        .then((res) => res.rows[0].found as boolean)
    : Boolean(tx.sqlite.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name));
}

/** A step of `CREATE ... IF NOT EXISTS` statements: present when all they name are. */
function createStep(id: string, sql: string): Migration {
  const names = [
    ...sql.matchAll(/CREATE (?:UNIQUE )?TABLE IF NOT EXISTS\s+(\w+)/g),
  ].flatMap((match) => match.slice(1));
  const indexNames = [
    ...sql.matchAll(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS\s+(\w+)/g),
  ].flatMap((match) => match.slice(1));
  const checkNames = names.length > 0 ? names : indexNames;
  return step(
    id,
    (tx) =>
      tx.backend === 'postgres'
        ? Promise.all(checkNames.map((n) => hasRelation(tx, n))).then((found) => found.every(Boolean))
        : checkNames.every((n) => hasRelation(tx, n)),
    (tx) => execSql(tx, sql),
  );
}

/** Whether any of the named columns exists on `table`. */
function hasAnyColumn(
  tx: TransactionClient,
  table: string,
  columns: readonly string[],
): boolean | Promise<boolean> {
  if (tx.backend === 'postgres') {
    return tx.client
      .query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = $1 AND column_name = ANY($2::text[]) LIMIT 1`,
        [table, [...columns]],
      )
      .then((res) => res.rows.length > 0);
  }
  const cols = tx.sqlite
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name: string }>;
  const set = new Set(cols.map((c) => c.name));
  return columns.some((c) => set.has(c));
}

/** One added column: core records it without running when the column exists. */
function columnStep(table: string, column: string, sql: string): Migration {
  return {
    id: `af_rsch_schema_${table}_${column.toLowerCase()}`,
    pg: [sql],
    sqlite: [sql],
    satisfiedBy: { table, column },
  };
}

const TENANT_TABLES = [
  'chats',
  'research_collections',
  'research_documents',
  'upload_files',
  'mcp_client_servers',
  'research_jobs',
];

/** The file-specific conversions and statements of one `DATA_DIR/drizzle` file. */
function applySqlFile(
  db: BetterSqlite3.Database,
  filePath: string,
  migrationName: string,
) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const statements = sanitizeSql(content);

  if (migrationName === '0001') {
    const messages = db
      .prepare(
        'SELECT id, type, metadata, content, chatId, messageId FROM messages',
      )
      .all();

    db.exec(`
                    CREATE TABLE IF NOT EXISTS messages_with_sources (
                        id INTEGER PRIMARY KEY,
                        type TEXT NOT NULL,
                        chatId TEXT NOT NULL,
                        createdAt TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        messageId TEXT NOT NULL,
                        content TEXT,
                        sources TEXT DEFAULT '[]'
                    );
                `);

    const insertMessage = db.prepare(`
                    INSERT INTO messages_with_sources (type, chatId, createdAt, messageId, content, sources)
                    VALUES (?, ?, ?, ?, ?, ?)
                `);

    (
      messages as Array<{
        type: string;
        chatId: string;
        messageId: string;
        content: string;
        metadata: string | { createdAt?: unknown; sources?: unknown[] };
      }>
    ).forEach((msg) => {
      while (typeof msg.metadata === 'string') {
        msg.metadata = JSON.parse(msg.metadata || '{}') as {
          createdAt?: unknown;
          sources?: unknown[];
        };
      }
      if (msg.type === 'user') {
        insertMessage.run(
          'user',
          msg.chatId,
          msg.metadata['createdAt'],
          msg.messageId,
          msg.content,
          '[]',
        );
      } else if (msg.type === 'assistant') {
        insertMessage.run(
          'assistant',
          msg.chatId,
          msg.metadata['createdAt'],
          msg.messageId,
          msg.content,
          '[]',
        );
        const sources = msg.metadata['sources'] || '[]';
        if (sources && sources.length > 0) {
          insertMessage.run(
            'source',
            msg.chatId,
            msg.metadata['createdAt'],
            `${msg.messageId}-source`,
            '',
            JSON.stringify(sources),
          );
        }
      }
    });

    db.exec('DROP TABLE messages;');
    db.exec('ALTER TABLE messages_with_sources RENAME TO messages;');
  } else if (migrationName === '0002') {
    /* Migrate chat */
    db.exec(`
          CREATE TABLE IF NOT EXISTS chats_new (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            createdAt TEXT NOT NULL,
            sources TEXT DEFAULT '[]',
            files TEXT DEFAULT '[]'
          );
        `);

    const chats = db
      .prepare('SELECT id, title, createdAt, files FROM chats')
      .all();

    const insertChat = db.prepare(`
            INSERT INTO chats_new (id, title, createdAt, sources, files)
            VALUES (?, ?, ?, ?, ?)
          `);

    (
      chats as Array<{
        id: string;
        title: string;
        createdAt: string;
        files: unknown;
      }>
    ).forEach((chat) => {
      let files = chat.files;
      while (typeof files === 'string') {
        files = JSON.parse(files || '[]');
      }

      insertChat.run(
        chat.id,
        chat.title,
        chat.createdAt,
        '["web"]',
        JSON.stringify(files),
      );
    });

    db.exec('DROP TABLE chats;');
    db.exec('ALTER TABLE chats_new RENAME TO chats;');

    /* Migrate messages */

    db.exec(`
          CREATE TABLE IF NOT EXISTS messages_new (
            id INTEGER PRIMARY KEY,
            messageId TEXT NOT NULL,
            chatId TEXT NOT NULL,
            backendId TEXT NOT NULL,
            query TEXT NOT NULL,
            createdAt TEXT NOT NULL,
            responseBlocks TEXT DEFAULT '[]',
            status TEXT DEFAULT 'answering'
          );
        `);

    const messages = db
      .prepare(
        'SELECT id, messageId, chatId, type, content, createdAt, sources FROM messages ORDER BY id ASC',
      )
      .all();

    const insertMessage = db.prepare(`
            INSERT INTO messages_new (messageId, chatId, backendId, query, createdAt, responseBlocks, status)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `);

    let currentMessageData: {
      sources?: unknown[];
      response?: string;
      query?: string;
      messageId?: string;
      chatId?: string;
      createdAt?: string;
    } = {};
    let lastCompleted = true;

    (
      messages as Array<{
        type: string;
        messageId: string;
        chatId: string;
        content: string;
        createdAt: string;
        sources?: unknown;
      }>
    ).forEach((msg) => {
      if (msg.type === 'user' && lastCompleted) {
        currentMessageData = {};
        currentMessageData.messageId = msg.messageId;
        currentMessageData.chatId = msg.chatId;
        currentMessageData.query = msg.content;
        currentMessageData.createdAt = msg.createdAt;
        lastCompleted = false;
      } else if (msg.type === 'source' && !lastCompleted) {
        let sources = msg.sources;

        while (typeof sources === 'string') {
          sources = JSON.parse(sources || '[]');
        }

        currentMessageData.sources = Array.isArray(sources) ? sources : [];
      } else if (msg.type === 'assistant' && !lastCompleted) {
        currentMessageData.response = msg.content;
        insertMessage.run(
          currentMessageData.messageId,
          currentMessageData.chatId,
          `${currentMessageData.messageId}-backend`,
          currentMessageData.query,
          currentMessageData.createdAt,
          JSON.stringify([
            {
              id: crypto.randomUUID(),
              type: 'text',
              data: currentMessageData.response || '',
            },
            ...(currentMessageData.sources &&
            currentMessageData.sources.length > 0
              ? [
                  {
                    id: crypto.randomUUID(),
                    type: 'source',
                    data: currentMessageData.sources,
                  },
                ]
              : []),
          ]),
          'completed',
        );

        lastCompleted = true;
      } else if (msg.type === 'user' && !lastCompleted) {
        /* Message wasn't completed so we'll just create the record with empty response */
        insertMessage.run(
          currentMessageData.messageId,
          currentMessageData.chatId,
          `${currentMessageData.messageId}-backend`,
          currentMessageData.query,
          currentMessageData.createdAt,
          JSON.stringify([
            {
              id: crypto.randomUUID(),
              type: 'text',
              data: '',
            },
            ...(currentMessageData.sources &&
            currentMessageData.sources.length > 0
              ? [
                  {
                    id: crypto.randomUUID(),
                    type: 'source',
                    data: currentMessageData.sources,
                  },
                ]
              : []),
          ]),
          'completed',
        );

        lastCompleted = true;
      }
    });

    db.exec('DROP TABLE messages;');
    db.exec('ALTER TABLE messages_new RENAME TO messages;');
  } else {
    // Execute each statement separately
    statements.forEach((stmt) => {
      if (stmt.trim()) {
        db.exec(stmt);
      }
    });
  }
}

/**
 * Whether the `drizzle_migrations` table of an older database names this file.
 * Core's `ran_migrations` records the files now; the old table is only read.
 */
function ranBeforeCoreLedger(db: BetterSqlite3.Database, migrationName: string): boolean {
  const hasOldTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'drizzle_migrations'")
    .get();
  return Boolean(
    hasOldTable &&
      db.prepare('SELECT 1 FROM drizzle_migrations WHERE name = ?').get(migrationName),
  );
}

function sqlFileSteps(): Migration[] {
  const dataDir = getEnvOrFile('DATA_DIR') || process.cwd();
  const dataDrizzle = path.join(dataDir, 'drizzle');
  const cwdDrizzle = path.join(process.cwd(), 'drizzle');
  const migrationsFolder = fs.existsSync(dataDrizzle) ? dataDrizzle : cwdDrizzle;
  if (!fs.existsSync(migrationsFolder)) return [];

  return fs
    .readdirSync(migrationsFolder)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((file) => {
      const migrationName = file.split('_')[0] || file;
      return step(
        `drizzle_${migrationName}`,
        (tx) => tx.backend === 'sqlite' && ranBeforeCoreLedger(tx.sqlite, migrationName),
        (tx) => {
          if (tx.backend !== 'sqlite') return;
          try {
            applySqlFile(tx.sqlite, path.join(migrationsFolder, file), migrationName);
            logger.info('Applied migration', { file });
          } catch (err) {
            logger.error('Failed to apply migration', {
              file,
              ...errorFields(err),
            });
            throw err;
          }
        },
      );
    });
}

/**
 * Move legacy drizzle ledger out of `ran_migrations` so @agent-fabric/core's
 * `runAdvisoryMigrations` can own `ran_migrations (id text PRIMARY KEY, applied_at integer)`.
 * The runner reads that table before its first step, so this cannot be a step.
 */
function moveLegacyLedger(db: BetterSqlite3.Database) {
  db.transaction(() => {
    const ranCols = db
      .prepare('PRAGMA table_info(ran_migrations)')
      .all() as { name: string }[];
    if (
      ranCols.some((c) => c.name === 'name') &&
      !ranCols.some((c) => c.name === 'applied_at')
    ) {
      db.exec('ALTER TABLE ran_migrations RENAME TO drizzle_migrations;');
    }
  }).immediate();
}

/** F29: a legacy global UNIQUE(slug) on research_collections. */
function hasGlobalSlugAutoIndex(db: BetterSqlite3.Database): boolean {
  const collectionIndexes = db
    .prepare("PRAGMA index_list('research_collections')")
    .all() as { name: string; unique: number; origin: string }[];
  return collectionIndexes.some((idx) => {
    if (!idx.unique || idx.origin !== 'u') return false;
    const cols = db
      .prepare(`PRAGMA index_info('${idx.name.replace(/'/g, "''")}')`)
      .all() as { name: string }[];
    return cols.length === 1 && cols[0]?.name === 'slug';
  });
}

function sqliteSteps(): Migration[] {
  return [
    ...sqlFileSteps(),
    createStep('tables', `
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      userId TEXT,
      title TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      sources TEXT DEFAULT '[]',
      files TEXT DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY,
      messageId TEXT NOT NULL,
      chatId TEXT NOT NULL,
      backendId TEXT NOT NULL,
      query TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      responseBlocks TEXT DEFAULT '[]',
      agenticDigest TEXT,
      status TEXT DEFAULT 'answering'
    );
    CREATE TABLE IF NOT EXISTS upload_files (
      id TEXT PRIMARY KEY,
      userId TEXT,
      name TEXT NOT NULL,
      mimeType TEXT NOT NULL DEFAULT 'application/octet-stream',
      sizeBytes INTEGER NOT NULL DEFAULT 0,
      s3Key TEXT,
      localPath TEXT,
      embeddingModel TEXT,
      createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS upload_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fileId TEXT NOT NULL,
      chunkIndex INTEGER NOT NULL,
      content TEXT NOT NULL,
      embedding TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS research_collections (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      ownerUserId TEXT,
      visibility TEXT NOT NULL DEFAULT 'private',
      allowedGroups TEXT NOT NULL DEFAULT '[]',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      tenant_id TEXT NOT NULL DEFAULT 'default'
    );
    CREATE TABLE IF NOT EXISTS research_documents (
      id TEXT PRIMARY KEY,
      collectionId TEXT NOT NULL,
      ownerUserId TEXT,
      kind TEXT NOT NULL DEFAULT 'note',
      title TEXT NOT NULL,
      sourceUrl TEXT,
      canonicalUrl TEXT,
      contentHash TEXT NOT NULL,
      markdown TEXT NOT NULL,
      summary TEXT,
      tags TEXT NOT NULL DEFAULT '[]',
      citations TEXT NOT NULL DEFAULT '[]',
      s3RawKey TEXT,
      s3MarkdownKey TEXT,
      mimeType TEXT,
      embeddingModel TEXT,
      chunkCount INTEGER NOT NULL DEFAULT 0,
      refreshIntervalHours INTEGER,
      lastCrawledAt TEXT,
      nextCrawlAt TEXT,
      crawlStatus TEXT NOT NULL DEFAULT 'idle',
      crawlError TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS research_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      documentId TEXT NOT NULL,
      collectionId TEXT NOT NULL,
      chunkIndex INTEGER NOT NULL,
      headingPath TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      embedding TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_client_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      authHeaderName TEXT NOT NULL DEFAULT 'Authorization',
      authHeaderEnc TEXT,
      allowedTools TEXT NOT NULL DEFAULT '[]',
      allowedGroups TEXT NOT NULL DEFAULT '[]',
      timeoutMs INTEGER NOT NULL DEFAULT 10000,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS research_jobs (
      id TEXT PRIMARY KEY,
      chatId TEXT NOT NULL,
      messageId TEXT NOT NULL,
      userId TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      effort TEXT NOT NULL DEFAULT 'deep',
      query TEXT NOT NULL,
      configJson TEXT NOT NULL DEFAULT '{}',
      planJson TEXT,
      sourceRegistryJson TEXT NOT NULL DEFAULT '[]',
      agenticDigest TEXT,
      error TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      completedAt TEXT,
      tenant_id TEXT NOT NULL DEFAULT 'default'
    );
    CREATE TABLE IF NOT EXISTS research_job_subagents (
      id TEXT PRIMARY KEY,
      jobId TEXT NOT NULL,
      specialist TEXT NOT NULL,
      goal TEXT NOT NULL,
      modelRole TEXT NOT NULL DEFAULT 'deepSubagent',
      status TEXT NOT NULL DEFAULT 'queued',
      stepsUsed INTEGER NOT NULL DEFAULT 0,
      maxSteps INTEGER NOT NULL DEFAULT 5,
      summary TEXT,
      scratchpadKey TEXT,
      startedAt TEXT,
      finishedAt TEXT,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS research_job_artifacts (
      id TEXT PRIMARY KEY,
      jobId TEXT NOT NULL,
      key TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'note',
      contentText TEXT,
      s3Key TEXT,
      createdBy TEXT NOT NULL DEFAULT 'orchestrator',
      createdAt TEXT NOT NULL
    );
  `),
    step(
      'messages_agenticdigest',
      (tx) => hasAnyColumn(tx, 'messages', ['agenticDigest', 'agentic_digest']),
      (tx) =>
        hasAnyColumn(tx, 'messages', ['external_id'])
          ? execSql(tx, 'ALTER TABLE messages ADD COLUMN agentic_digest TEXT;')
          : execSql(tx, 'ALTER TABLE messages ADD COLUMN agenticDigest TEXT;'),
    ),
    step(
      'research_jobs_agenticdigest',
      (tx) => hasAnyColumn(tx, 'research_jobs', ['agenticDigest', 'agentic_digest']),
      (tx) =>
        hasAnyColumn(tx, 'research_jobs', ['external_id'])
          ? execSql(tx, 'ALTER TABLE research_jobs ADD COLUMN agentic_digest TEXT;')
          : execSql(tx, 'ALTER TABLE research_jobs ADD COLUMN agenticDigest TEXT;'),
    ),
    step(
      'chats_userid',
      (tx) => hasAnyColumn(tx, 'chats', ['userId', 'user_id']),
      (tx) => execSql(tx, 'ALTER TABLE chats ADD COLUMN userId TEXT;'),
    ),
    step(
      'chats_mcpserverids',
      (tx) => hasAnyColumn(tx, 'chats', ['mcpServerIds', 'mcp_server_ids']),
      (tx) => execSql(tx, "ALTER TABLE chats ADD COLUMN mcpServerIds TEXT DEFAULT '[]';"),
    ),
    columnStep(
      'mcp_client_servers',
      'scope',
      "ALTER TABLE mcp_client_servers ADD COLUMN scope TEXT NOT NULL DEFAULT 'global_optional';",
    ),
    step(
      'mcp_client_servers_owneruserid',
      // Core's table names the owner `owner_subject`.
      (tx) => hasAnyColumn(tx, 'mcp_client_servers', ['ownerUserId', 'owner_user_id', 'owner_subject']),
      (tx) => execSql(tx, 'ALTER TABLE mcp_client_servers ADD COLUMN ownerUserId TEXT;'),
    ),
    step(
      'mcp_client_servers_defaultenabled',
      (tx) => hasAnyColumn(tx, 'mcp_client_servers', ['defaultEnabled', 'is_default_enabled']),
      (tx) => execSql(tx, 'ALTER TABLE mcp_client_servers ADD COLUMN defaultEnabled INTEGER NOT NULL DEFAULT 0;'),
    ),
    // Phase 2 core: additive tenant_id on core tables + audit_logs
    ...TENANT_TABLES.map((table) =>
      columnStep(
        table,
        'tenant_id',
        `ALTER TABLE ${table} ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';`,
      ),
    ),
    // F29: migrate legacy global UNIQUE(slug) on research_collections to UNIQUE(tenant_id, slug)
    step(
      'research_collections_rebuild',
      (tx) => tx.backend === 'sqlite' && !hasGlobalSlugAutoIndex(tx.sqlite),
      (tx) => execSql(tx, `
        CREATE TABLE research_collections_new (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          ownerUserId TEXT,
          visibility TEXT NOT NULL DEFAULT 'private',
          allowedGroups TEXT NOT NULL DEFAULT '[]',
          createdAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL,
          tenant_id TEXT NOT NULL DEFAULT 'default'
        );
        INSERT INTO research_collections_new (
          id, slug, name, description, ownerUserId, visibility, allowedGroups, createdAt, updatedAt, tenant_id
        )
        SELECT
          id, slug, name, description, ownerUserId, visibility, allowedGroups, createdAt, updatedAt, COALESCE(tenant_id, 'default')
        FROM research_collections;
        DROP TABLE research_collections;
        ALTER TABLE research_collections_new RENAME TO research_collections;
      `),
    ),
    step(
      'research_collections_slug_index',
      (tx) => !hasRelation(tx, 'idx_research_collections_slug'),
      (tx) => execSql(tx, 'DROP INDEX IF EXISTS idx_research_collections_slug;'),
    ),
    createStep('audit_logs', `
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor TEXT,
      auth_method TEXT,
      resource_type TEXT,
      resource_id TEXT,
      action TEXT NOT NULL,
      summary TEXT,
      detail TEXT,
      tenant_id TEXT NOT NULL DEFAULT 'default',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs(created_at);
  `),
    step(
      'indexes',
      (tx) =>
        (hasRelation(tx, 'idx_chats_user_id') || hasRelation(tx, 'chats_user_id_idx')) &&
        (hasRelation(tx, 'idx_upload_files_user_id') || hasRelation(tx, 'upload_files_user_id_idx')) &&
        (hasRelation(tx, 'idx_research_job_artifacts_job_key') ||
          hasRelation(tx, 'research_job_artifacts_job_id_key_key')),
      (tx) =>
        execSql(
          tx,
          `
    CREATE INDEX IF NOT EXISTS idx_chats_user_id ON chats(userId);
    CREATE INDEX IF NOT EXISTS idx_chats_created_at ON chats(createdAt);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chatId);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_msg ON messages(chatId, messageId);
    CREATE INDEX IF NOT EXISTS idx_upload_files_user_id ON upload_files(userId);
    CREATE INDEX IF NOT EXISTS idx_upload_chunks_file_id ON upload_chunks(fileId);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_research_collections_tenant_slug ON research_collections(tenant_id, slug);
    CREATE INDEX IF NOT EXISTS idx_research_collections_owner ON research_collections(ownerUserId);
    CREATE INDEX IF NOT EXISTS idx_research_documents_collection ON research_documents(collectionId);
    CREATE INDEX IF NOT EXISTS idx_research_documents_canonical ON research_documents(collectionId, canonicalUrl);
    CREATE INDEX IF NOT EXISTS idx_research_documents_next_crawl ON research_documents(nextCrawlAt);
    CREATE INDEX IF NOT EXISTS idx_research_chunks_doc ON research_chunks(documentId);
    CREATE INDEX IF NOT EXISTS idx_research_chunks_collection ON research_chunks(collectionId);
    CREATE INDEX IF NOT EXISTS idx_research_jobs_chat ON research_jobs(chatId);
    CREATE INDEX IF NOT EXISTS idx_research_jobs_user ON research_jobs(userId);
    CREATE INDEX IF NOT EXISTS idx_research_jobs_status ON research_jobs(status);
    CREATE INDEX IF NOT EXISTS idx_research_job_subagents_job ON research_job_subagents(jobId);
    CREATE INDEX IF NOT EXISTS idx_research_job_artifacts_job ON research_job_artifacts(jobId);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_research_job_artifacts_job_key ON research_job_artifacts(jobId, key);
  `,
        ),
    ),
  ];
}

/**
 * An optional step that could not run. It is not recorded, so a later start
 * tries it again (the extension may have been installed by then).
 */
export class StepUnavailable extends Error {
  constructor(
    readonly stepId: string,
    readonly warning?: string,
    readonly reason?: unknown,
  ) {
    super(warning ?? `Step ${stepId} is not available`);
  }
}

async function hasExtension(tx: TransactionClient, name: string): Promise<boolean> {
  if (tx.backend !== 'postgres') return false;
  const res = await tx.client.query(
    'SELECT 1 FROM pg_extension WHERE extname = $1 LIMIT 1',
    [name],
  );
  return Boolean(res.rowCount);
}

/** A step that may fail without stopping the start, optionally needing an extension. */
function optionalStep(
  id: string,
  options: {
    needs?: string;
    warning: string;
    present: (tx: TransactionClient) => boolean | Promise<boolean>;
    sql: string;
  },
): Migration {
  const stepId = `af_rsch_schema_${id}`;
  return {
    id: stepId,
    pg: [],
    sqlite: [],
    run: async (tx) => {
      if (options.needs && !(await hasExtension(tx, options.needs))) {
        throw new StepUnavailable(stepId);
      }
      if (await options.present(tx)) return;
      try {
        await execSql(tx, options.sql);
      } catch (err) {
        throw new StepUnavailable(stepId, options.warning, err);
      }
    },
  };
}

async function hasColumn(tx: TransactionClient, table: string, column: string) {
  if (tx.backend !== 'postgres') return false;
  const res = await tx.client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2`,
    [table, column],
  );
  return Boolean(res.rowCount);
}

function postgresSteps(): Migration[] {
  const trgmWarning = 'pg_trgm index setup skipped:';
  const vectorWarning =
    'pgvector halfvec index setup skipped (fallback cosine search will still work):';
  const vectorColumn = (table: string, sql: string) =>
    optionalStep(`${table}_embedding`, {
      needs: 'vector',
      warning: vectorWarning,
      present: (tx) => hasColumn(tx, table, 'embedding'),
      sql,
    });
  const vectorIndex = (table: string, sql: string) =>
    optionalStep(`${table}_embedding_hnsw`, {
      needs: 'vector',
      warning: vectorWarning,
      present: (tx) => hasRelation(tx, `idx_${table}_embedding_hnsw`),
      sql,
    });

  return [
    ...['vector', 'pg_trgm', 'pgcrypto'].map((ext) =>
      optionalStep(`extension_${ext}`, {
        warning: `Extension "${ext}" creation skipped (may already exist or require superuser):`,
        present: (tx) => hasExtension(tx, ext),
        sql: `CREATE EXTENSION IF NOT EXISTS ${ext}`,
      }),
    ),
    createStep('tables', `
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        sources JSONB NOT NULL DEFAULT '[]'::jsonb,
        files JSONB NOT NULL DEFAULT '[]'::jsonb
      );

      CREATE TABLE IF NOT EXISTS messages (
        id SERIAL PRIMARY KEY,
        message_id TEXT NOT NULL,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        backend_id TEXT NOT NULL,
        query TEXT NOT NULL,
        created_at TEXT NOT NULL,
        response_blocks JSONB NOT NULL DEFAULT '[]'::jsonb,
        agentic_digest TEXT,
        status TEXT NOT NULL DEFAULT 'answering'
      );


      CREATE TABLE IF NOT EXISTS upload_files (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        s3_key TEXT,
        local_path TEXT,
        embedding_model TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upload_chunks (
        id SERIAL PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES upload_files(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        content TEXT NOT NULL,
        embedding_json JSONB NOT NULL,
        tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS research_collections (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        owner_user_id TEXT,
        visibility TEXT NOT NULL DEFAULT 'private',
        allowed_groups JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );

      CREATE TABLE IF NOT EXISTS research_documents (
        id TEXT PRIMARY KEY,
        collection_id TEXT NOT NULL REFERENCES research_collections(id) ON DELETE CASCADE,
        owner_user_id TEXT,
        kind TEXT NOT NULL DEFAULT 'note',
        title TEXT NOT NULL,
        source_url TEXT,
        canonical_url TEXT,
        content_hash TEXT NOT NULL,
        markdown TEXT NOT NULL,
        summary TEXT,
        tags JSONB NOT NULL DEFAULT '[]'::jsonb,
        citations JSONB NOT NULL DEFAULT '[]'::jsonb,
        s3_raw_key TEXT,
        s3_markdown_key TEXT,
        mime_type TEXT,
        embedding_model TEXT,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        refresh_interval_hours INTEGER,
        last_crawled_at TEXT,
        next_crawl_at TEXT,
        crawl_status TEXT NOT NULL DEFAULT 'idle',
        crawl_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS research_chunks (
        id SERIAL PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES research_documents(id) ON DELETE CASCADE,
        collection_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        heading_path TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        embedding_json JSONB NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_client_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        auth_header_name TEXT NOT NULL DEFAULT 'Authorization',
        auth_header_enc TEXT,
        allowed_tools JSONB NOT NULL DEFAULT '[]'::jsonb,
        allowed_groups JSONB NOT NULL DEFAULT '[]'::jsonb,
        timeout_ms INTEGER NOT NULL DEFAULT 10000,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS research_jobs (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        user_id TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        effort TEXT NOT NULL DEFAULT 'deep',
        query TEXT NOT NULL,
        config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        plan_json JSONB,
        source_registry_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        agentic_digest TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );

      CREATE TABLE IF NOT EXISTS research_job_subagents (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
        specialist TEXT NOT NULL,
        goal TEXT NOT NULL,
        model_role TEXT NOT NULL DEFAULT 'deepSubagent',
        status TEXT NOT NULL DEFAULT 'queued',
        steps_used INTEGER NOT NULL DEFAULT 0,
        max_steps INTEGER NOT NULL DEFAULT 5,
        summary TEXT,
        scratchpad_key TEXT,
        started_at TEXT,
        finished_at TEXT,
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS research_job_artifacts (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        content_text TEXT,
        s3_key TEXT,
        created_by TEXT NOT NULL DEFAULT 'orchestrator',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chats_user_id ON chats(user_id);
      CREATE INDEX IF NOT EXISTS idx_chats_created_at ON chats(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chat_id);
      CREATE INDEX IF NOT EXISTS idx_messages_chat_msg ON messages(chat_id, message_id);
      CREATE INDEX IF NOT EXISTS idx_upload_files_user_id ON upload_files(user_id);
      CREATE INDEX IF NOT EXISTS idx_upload_chunks_file_id ON upload_chunks(file_id);
      CREATE INDEX IF NOT EXISTS idx_upload_chunks_tsv ON upload_chunks USING GIN (tsv);
      CREATE INDEX IF NOT EXISTS idx_research_collections_owner ON research_collections(owner_user_id);
      CREATE INDEX IF NOT EXISTS idx_research_documents_collection ON research_documents(collection_id);
      CREATE INDEX IF NOT EXISTS idx_research_documents_canonical ON research_documents(collection_id, canonical_url);
      CREATE INDEX IF NOT EXISTS idx_research_documents_next_crawl ON research_documents(next_crawl_at);
      CREATE INDEX IF NOT EXISTS idx_research_chunks_doc ON research_chunks(document_id);
      CREATE INDEX IF NOT EXISTS idx_research_chunks_collection ON research_chunks(collection_id);
      CREATE INDEX IF NOT EXISTS idx_research_jobs_chat ON research_jobs(chat_id);
      CREATE INDEX IF NOT EXISTS idx_research_jobs_user ON research_jobs(user_id);
      CREATE INDEX IF NOT EXISTS idx_research_jobs_status ON research_jobs(status);
      CREATE INDEX IF NOT EXISTS idx_research_job_subagents_job ON research_job_subagents(job_id);
      CREATE INDEX IF NOT EXISTS idx_research_job_artifacts_job ON research_job_artifacts(job_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_research_job_artifacts_job_key ON research_job_artifacts(job_id, key);
    `),
    ...fullTextMigrations({
      table: 'research_chunks',
      idColumn: 'id',
      columns: ['heading_path', 'content'],
    }),
    {
      id: 'af_rsch_schema_drop_research_chunks_tsv',
      pg: [
        'DROP INDEX IF EXISTS idx_research_chunks_tsv',
        'ALTER TABLE research_chunks DROP COLUMN IF EXISTS tsv',
      ],
      sqlite: [],
    },
    // Add pg_trgm GIN index for fuzzy/substring lexical RAG search
    optionalStep('research_chunks_content_trgm', {
      needs: 'pg_trgm',
      warning: trgmWarning,
      present: (tx) => hasRelation(tx, 'idx_research_chunks_content_trgm'),
      sql: `
          CREATE INDEX IF NOT EXISTS idx_research_chunks_content_trgm
          ON research_chunks USING GIN (content gin_trgm_ops);
        `,
    }),
    columnStep('messages', 'agentic_digest', `
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS agentic_digest TEXT;
    `),
    columnStep('research_jobs', 'agentic_digest', `
      ALTER TABLE research_jobs
      ADD COLUMN IF NOT EXISTS agentic_digest TEXT;
    `),
    // 3-tier MCP server columns & per-chat MCP selection
    columnStep('chats', 'mcp_server_ids', `
      ALTER TABLE chats
      ADD COLUMN IF NOT EXISTS mcp_server_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
    `),
    columnStep('mcp_client_servers', 'scope', `
      ALTER TABLE mcp_client_servers
      ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'global_optional';
    `),
    step(
      'mcp_client_servers_owner_user_id',
      // Core's table names the owner `owner_subject`.
      (tx) => hasAnyColumn(tx, 'mcp_client_servers', ['owner_user_id', 'owner_subject']),
      (tx) => execSql(tx, `
      ALTER TABLE mcp_client_servers
      ADD COLUMN IF NOT EXISTS owner_user_id TEXT;
    `),
    ),
    step(
      'mcp_client_servers_default_enabled',
      (tx) => hasAnyColumn(tx, 'mcp_client_servers', ['default_enabled', 'is_default_enabled']),
      (tx) => execSql(tx, `
      ALTER TABLE mcp_client_servers
      ADD COLUMN IF NOT EXISTS default_enabled BOOLEAN NOT NULL DEFAULT FALSE;
    `),
    ),
    step(
      'mcp_client_servers_owner_index',
      (tx) =>
        tx.backend === 'postgres'
          ? Promise.all([
              hasRelation(tx, 'idx_mcp_client_servers_owner'),
              hasRelation(tx, 'mcp_client_servers_owner_user_id_idx'),
              hasAnyColumn(tx, 'mcp_client_servers', ['owner_subject']),
            ]).then((found) => found.some(Boolean))
          : hasRelation(tx, 'idx_mcp_client_servers_owner') ||
            hasRelation(tx, 'mcp_client_servers_owner_user_id_idx'),
      (tx) => execSql(tx, `
      CREATE INDEX IF NOT EXISTS idx_mcp_client_servers_owner
      ON mcp_client_servers(owner_user_id);
    `),
    ),
    // Phase 2 core: additive tenant_id on core tables + audit_logs
    ...TENANT_TABLES.map((table) =>
      columnStep(
        table,
        'tenant_id',
        `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default';`,
      ),
    ),
    // F29: replace legacy global UNIQUE(slug) on research_collections with composite UNIQUE(tenant_id, slug)
    step(
      'research_collections_slug_index',
      async (tx) =>
        ((await hasRelation(tx, 'idx_research_collections_tenant_slug')) ||
          (await hasRelation(tx, 'research_collections_tenant_id_slug_key'))) &&
        !(await hasRelation(tx, 'research_collections_slug_key')) &&
        !(await hasRelation(tx, 'idx_research_collections_slug')),
      (tx) => execSql(tx, `
      ALTER TABLE research_collections DROP CONSTRAINT IF EXISTS research_collections_slug_key;
      DROP INDEX IF EXISTS research_collections_slug_key;
      DROP INDEX IF EXISTS idx_research_collections_slug;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_research_collections_tenant_slug
        ON research_collections(tenant_id, slug);
    `),
    ),
    createStep('audit_logs', `
      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        actor TEXT,
        auth_method TEXT,
        resource_type TEXT,
        resource_id TEXT,
        action TEXT NOT NULL,
        summary TEXT,
        detail TEXT,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs(created_at);
    `),
    // Add pgvector halfvec(2560) column + HNSW cosine index if vector extension is installed
    vectorColumn('upload_chunks', `
          ALTER TABLE upload_chunks
          ADD COLUMN IF NOT EXISTS embedding halfvec(${PGVECTOR_HALFVEC_DIMS});
        `),
    vectorIndex('upload_chunks', `
          CREATE INDEX IF NOT EXISTS idx_upload_chunks_embedding_hnsw
          ON upload_chunks
          USING hnsw (embedding halfvec_cosine_ops)
          WITH (m = 16, ef_construction = 64);
        `),
    vectorColumn('research_chunks', `
          ALTER TABLE research_chunks
          ADD COLUMN IF NOT EXISTS embedding halfvec(${PGVECTOR_HALFVEC_DIMS});
        `),
    vectorIndex('research_chunks', `
          CREATE INDEX IF NOT EXISTS idx_research_chunks_embedding_hnsw
          ON research_chunks
          USING hnsw (embedding halfvec_cosine_ops)
          WITH (m = 16, ef_construction = 64);
        `),
  ];
}

/**
 * F31: Migrates legacy local-admin ownership IDs (from pre-core `users` rows
 * where `issuer = 'local'` and `oidcSub = 'local:<username>'`) to the
 * normalized `env:<username>` owner ID across all user-owned tables.
 * Idempotent: safe to run on every boot when `LOCAL_ADMIN_USERNAME` is set.
 */
export async function migrateLegacyLocalAdminOwnership(
  usernameOverride?: string,
): Promise<void> {
  const username = (
    usernameOverride ??
    getEnvOrFile('LOCAL_ADMIN_USERNAME', '') ??
    ''
  ).trim();
  if (!username) return;

  const targetOwnerId = `env:${username}`;
  const legacyOidcSub = `local:${username}`;

  await withTransaction(getCoreDbClient(), async (tx) => {
    const updates: ReadonlyArray<[string, string]> = [
      ['research_collections', 'owner_user_id'],
      ['research_documents', 'owner_user_id'],
      ['upload_files', 'user_id'],
      ['mcp_client_servers', 'owner_subject'],
    ];

    if (tx.backend === 'postgres') {
      const res = await tx.client.query<{ id: string }>(
        "SELECT id FROM users WHERE issuer = 'local' AND oidc_subject = $1 LIMIT 1",
        [legacyOidcSub],
      );
      const legacyId = res.rows[0]?.id;
      if (!legacyId || legacyId === targetOwnerId) return;

      const { rows: targetUserRows } = await tx.client.query(
        'SELECT 1 FROM users WHERE id::text = $1 LIMIT 1',
        [targetOwnerId],
      );
      const nextFkUserId = targetUserRows.length > 0 ? targetOwnerId : null;
      await tx.client.query(
        `UPDATE chats SET owner_subject = $1, user_id = $2
         WHERE COALESCE(owner_subject, user_id::text) = $3`,
        [targetOwnerId, nextFkUserId, legacyId],
      );
      for (const [table, col] of updates) {
        await tx.client.query(
          `UPDATE ${table} SET ${col} = $1 WHERE ${col} = $2`,
          [targetOwnerId, legacyId],
        );
      }
      // A choice the target already made wins over the legacy one.
      await tx.client.query(
        `UPDATE mcp_client_server_choices c SET subject = $1 WHERE subject = $2
         AND NOT EXISTS (SELECT 1 FROM mcp_client_server_choices o WHERE o.subject = $1
           AND o.tenant_id = c.tenant_id AND o.mcp_client_server_id = c.mcp_client_server_id)`,
        [targetOwnerId, legacyId],
      );
      await tx.client.query('DELETE FROM mcp_client_server_choices WHERE subject = $1', [legacyId]);
      await tx.client.query(
        'UPDATE research_jobs SET user_id = NULL, created_by = $1 WHERE user_id::text = $2 OR created_by = $2',
        [targetOwnerId, legacyId],
      );
      await tx.client.query(
        'UPDATE api_keys SET user_id = NULL, created_by = $1 WHERE user_id::text = $2',
        [targetOwnerId, legacyId],
      );
      return;
    }

    const row = tx.sqlite
      .prepare(
        "SELECT id FROM users WHERE issuer = 'local' AND oidc_subject = ? LIMIT 1",
      )
      .get(legacyOidcSub) as { id?: string } | undefined;
    const legacyId = row?.id;
    if (!legacyId || legacyId === targetOwnerId) return;

    const targetUserExists = Boolean(
      tx.sqlite.prepare('SELECT 1 FROM users WHERE id = ? LIMIT 1').get(targetOwnerId),
    );
    const nextFkUserId = targetUserExists ? targetOwnerId : null;
    tx.sqlite
      .prepare(
        `UPDATE chats SET owner_subject = ?, user_id = ?
         WHERE COALESCE(owner_subject, user_id) = ?`,
      )
      .run(targetOwnerId, nextFkUserId, legacyId);
    for (const [table, col] of updates) {
      tx.sqlite
        .prepare(`UPDATE ${table} SET ${col} = ? WHERE ${col} = ?`)
        .run(targetOwnerId, legacyId);
    }
    // A choice the target already made wins over the legacy one.
    tx.sqlite
      .prepare(
        'UPDATE OR IGNORE mcp_client_server_choices SET subject = ? WHERE subject = ?',
      )
      .run(targetOwnerId, legacyId);
    tx.sqlite
      .prepare('DELETE FROM mcp_client_server_choices WHERE subject = ?')
      .run(legacyId);
    tx.sqlite
      .prepare(
        'UPDATE research_jobs SET user_id = NULL, created_by = ? WHERE user_id = ? OR created_by = ?',
      )
      .run(targetOwnerId, legacyId, legacyId);
    tx.sqlite
      .prepare('UPDATE api_keys SET user_id = NULL, created_by = ? WHERE user_id = ?')
      .run(targetOwnerId, legacyId);
  });
}

/**
 * Moves the service's own `app_config` (before core) to core's table. The old
 * table stays as `app_config_before_core`; the settings manager splits its one
 * `runtime_config` row into documents. A fresh or converted database is left
 * alone.
 */
function convertOwnAppConfig(tx: TransactionClient): unknown {
  const asText = (value: unknown) =>
    typeof value === 'string' ? value : JSON.stringify(value);
  const columns = (updated: string) => ({
    key: 'key',
    value: (row: Record<string, unknown>) => asText(row.value),
    is_secret: () => false,
    tenant_id: (row: Record<string, unknown>) => row.tenant_id ?? 'default',
    created_at: (row: Record<string, unknown>) => new Date(String(row[updated])),
    updated_at: (row: Record<string, unknown>) => new Date(String(row[updated])),
  });
  const isOwn = (names: string[]) =>
    names.includes('version') && !names.includes('is_secret');

  if (tx.backend === 'postgres') {
    return tx.client
      .query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'app_config'`,
      )
      .then(({ rows }: { rows: { column_name: string }[] }) =>
        isOwn(rows.map((r) => r.column_name))
          ? convertTable(tx, {
              table: 'app_config',
              columns: columns('updated_at'),
            })
          : undefined,
      );
  }
  const names = (
    tx.sqlite.prepare('PRAGMA table_info(app_config)').all() as {
      name: string;
    }[]
  ).map((c) => c.name);
  return isOwn(names)
    ? convertTable(tx, { table: 'app_config', columns: columns('updatedAt') })
    : undefined;
}

function migrateSavedModelRoles(tx: TransactionClient): void | Promise<void> {
  const migrate = (row: { key: string; value: string; tenant_id: string }) => {
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(row.value);
    } catch {
      return;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const roles = row.key === 'modelRoles' ? value : value.modelRoles;
    if (!roles || typeof roles !== 'object' || Array.isArray(roles)) return;
    const slots = roles as Record<string, unknown>;
    let changed = false;
    const renames: [string, string][] = [
      ['classifier', 'decision'],
      ['piiGuard', 'pii_guard'],
    ];
    for (const [oldKey, newKey] of renames) {
      if (!Object.hasOwn(slots, oldKey)) continue;
      if (!Object.hasOwn(slots, newKey)) slots[newKey] = slots[oldKey];
      delete slots[oldKey];
      changed = true;
    }
    if (!changed) return;
    const json = JSON.stringify(value);
    return tx.backend === 'postgres'
      ? tx.client
          .query(
            'UPDATE app_config SET value = $1 WHERE tenant_id = $2 AND key = $3',
            [json, row.tenant_id, row.key],
          )
          .then(() => undefined)
      : void tx.sqlite
          .prepare(
            'UPDATE app_config SET value = ? WHERE tenant_id = ? AND key = ?',
          )
          .run(json, row.tenant_id, row.key);
  };
  const sql =
    "SELECT key, value, tenant_id FROM app_config WHERE key IN ('modelRoles', 'runtime_config')";
  if (tx.backend === 'postgres') {
    return tx.client
      .query<{ key: string; value: string; tenant_id: string }>(sql)
      .then(async ({ rows }) => {
        for (const row of rows) await migrate(row);
      });
  }
  for (const row of tx.sqlite.prepare(sql).all() as {
    key: string;
    value: string;
    tenant_id: string;
  }[]) {
    migrate(row);
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validUuidOrNew(value: unknown): string {
  return typeof value === 'string' && UUID_RE.test(value)
    ? value
    : crypto.randomUUID();
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function mergePreferencesAndPersonalization(
  preferencesRaw: unknown,
  personalizationRaw: unknown,
): string {
  const prefs = parseJsonObject(preferencesRaw);
  const pers = parseJsonObject(personalizationRaw);
  if (Object.keys(pers).length > 0) {
    return JSON.stringify({ ...prefs, personalization: pers });
  }
  return JSON.stringify(prefs);
}

/**
 * Moves af-rsch's former `users` table to core's `users` table, folding
 * `personalization` into `preferences` and keeping `users_before_core`.
 */
function convertOwnUsers(tx: TransactionClient): unknown {
  if (tx.backend === 'postgres') {
    return tx.client
      .query(
        `SELECT column_name, data_type FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'users'`,
      )
      .then(({ rows }: { rows: { column_name: string; data_type: string }[] }) => {
        if (rows.length === 0) return undefined;
        const cols = new Set(rows.map((r) => r.column_name));
        if (!cols.has('oidc_sub') && !cols.has('personalization')) return undefined;
        return convertTable(tx, {
          table: 'users',
          rewireForeignKeys: true,
          columns: {
            id: (row) => validUuidOrNew(row.id),
            email: 'email',
            username: 'username',
            display_name: 'name',
            password_hash: () => null,
            issuer: 'issuer',
            oidc_subject: 'oidc_sub',
            groups: (row) => toJsonText(row.groups ?? []),
            session_version: () => 1,
            preferences: (row) =>
              mergePreferencesAndPersonalization(row.preferences, row.personalization),
            last_login_at: 'last_login_at',
            role: 'role',
            is_active: () => true,
            tenant_id: (row) => row.tenant_id ?? 'default',
            created_at: 'created_at',
            updated_at: 'last_login_at',
          },
        });
      });
  }
  const cols = new Set(
    (
      tx.sqlite.prepare('PRAGMA table_info(users)').all() as { name: string }[]
    ).map((c) => c.name),
  );
  if (cols.size === 0 || (!cols.has('oidcSub') && !cols.has('personalization'))) {
    return undefined;
  }
  return convertTable(tx, {
    table: 'users',
    rewireForeignKeys: true,
    columns: {
      id: (row) => validUuidOrNew(row.id),
      email: 'email',
      username: 'username',
      display_name: 'name',
      password_hash: () => null,
      issuer: 'issuer',
      oidc_subject: 'oidcSub',
      groups: (row) => toJsonText(row.groups ?? []),
      session_version: () => 1,
      preferences: (row) =>
        mergePreferencesAndPersonalization(row.preferences, row.personalization),
      last_login_at: (row) => isoTextToTimestamp(row.lastLoginAt),
      role: 'role',
      is_active: () => true,
      tenant_id: (row) => row.tenant_id ?? 'default',
      created_at: (row) => isoTextToTimestamp(row.createdAt),
      updated_at: (row) => isoTextToTimestamp(row.lastLoginAt ?? row.createdAt),
    },
  });
}

/**
 * Moves af-rsch's former `api_keys` table to core's `api_keys` table,
 * replacing non-UUID ids with new UUIDs and keeping `api_keys_before_core`.
 */
function convertOwnApiKeys(tx: TransactionClient): unknown {
  if (tx.backend === 'postgres') {
    return tx.client
      .query(
        `SELECT column_name, data_type FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'api_keys'`,
      )
      .then(async ({ rows }: { rows: { column_name: string; data_type: string }[] }) => {
        if (rows.length === 0) return undefined;
        const created = rows.find((r) => r.column_name === 'created_at');
        if (!created || created.data_type !== 'text') return undefined;
        const { rows: userRows } = await tx.client.query<{ id: string }>(
          'SELECT id::text AS id FROM users',
        );
        const existingUsers = new Set(userRows.map((u) => u.id));
        return convertTable(tx, {
          table: 'api_keys',
          columns: {
            id: (row) => validUuidOrNew(row.id),
            user_id: (row) => {
              const uid = row.user_id;
              return typeof uid === 'string' && existingUsers.has(uid) ? uid : null;
            },
            name: 'name',
            key_hash: 'key_hash',
            key_prefix: 'key_prefix',
            rate_limit_rpm: 'rate_limit_rpm',
            last_used_at: 'last_used_at',
            revoked_at: 'revoked_at',
            scopes: (row) => toJsonText(row.scopes ?? []),
            expires_at: 'expires_at',
            created_by: (row) => {
              const uid = row.user_id;
              return typeof uid === 'string' && !existingUsers.has(uid) ? uid : null;
            },
            hash_kind: () => null,
            tenant_id: (row) => row.tenant_id ?? 'default',
            created_at: 'created_at',
            updated_at: (row) =>
              row.revoked_at ?? row.last_used_at ?? row.created_at,
          },
        });
      });
  }
  const cols = new Set(
    (
      tx.sqlite.prepare('PRAGMA table_info(api_keys)').all() as { name: string }[]
    ).map((c) => c.name),
  );
  if (cols.size === 0 || !cols.has('createdAt')) return undefined;
  const existingUsers = new Set(
    (tx.sqlite.prepare('SELECT id FROM users').all() as { id: string }[]).map(
      (u) => u.id,
    ),
  );
  return convertTable(tx, {
    table: 'api_keys',
    columns: {
      id: (row) => validUuidOrNew(row.id),
      user_id: (row) => {
        const uid = row.userId;
        return typeof uid === 'string' && existingUsers.has(uid) ? uid : null;
      },
      name: 'name',
      key_hash: 'keyHash',
      key_prefix: 'keyPrefix',
      rate_limit_rpm: 'rateLimitRpm',
      last_used_at: (row) => isoTextToTimestamp(row.lastUsedAt),
      revoked_at: (row) => isoTextToTimestamp(row.revokedAt),
      scopes: (row) => toJsonText(row.scopes ?? []),
      expires_at: (row) => isoTextToTimestamp(row.expiresAt),
      created_by: (row) => {
        const uid = row.userId;
        return typeof uid === 'string' && !existingUsers.has(uid) ? uid : null;
      },
      hash_kind: () => null,
      tenant_id: (row) => row.tenant_id ?? 'default',
      created_at: (row) => isoTextToTimestamp(row.createdAt),
      updated_at: (row) =>
        isoTextToTimestamp(row.revokedAt ?? row.lastUsedAt ?? row.createdAt),
    },
  });
}

/**
 * Moves the service's own `audit_logs` (times as text) to core's table. The old
 * table stays as `audit_logs_before_core`; `revertTable(tx, 'audit_logs')`
 * brings it back. A converted table is left alone.
 */
function convertOwnAuditLogs(tx: TransactionClient): unknown {
  if (tx.backend === 'postgres') {
    return tx.client
      .query(
        `SELECT data_type FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'audit_logs'
           AND column_name = 'created_at'`,
      )
      .then(({ rows }: { rows: { data_type: string }[] }) =>
        rows[0]?.data_type === 'text'
          ? convertTable(tx, {
              table: 'audit_logs',
              columns: {
                id: (row) => validUuidOrNew(row.id),
                actor: 'actor',
                auth_method: 'auth_method',
                resource_type: 'resource_type',
                resource_id: 'resource_id',
                action: 'action',
                summary: 'summary',
                detail: 'detail',
                tenant_id: 'tenant_id',
                created_at: 'created_at',
              },
            })
          : undefined,
      );
  }
  const created = (
    tx.sqlite.prepare('PRAGMA table_info(audit_logs)').all() as {
      name: string;
      type: string;
    }[]
  ).find((c) => c.name === 'created_at');
  return created?.type.toUpperCase() === 'TEXT'
    ? convertTable(tx, {
        table: 'audit_logs',
        columns: {
          id: (row) => validUuidOrNew(row.id),
          actor: 'actor',
          auth_method: 'auth_method',
          resource_type: 'resource_type',
          resource_id: 'resource_id',
          action: 'action',
          summary: 'summary',
          detail: 'detail',
          tenant_id: 'tenant_id',
          created_at: (row) => isoTextToTimestamp(row.created_at),
        },
      })
    : undefined;
}

/**
 * Moves af-rsch's former `user_sessions` table to core's `user_sessions`
 * table, keeping `user_sessions_before_core`.
 */
function convertOwnUserSessions(tx: TransactionClient): unknown {
  const isOwnShape = (columns: string[]) =>
    columns.length > 0 && !columns.includes('subject');
  if (tx.backend === 'postgres') {
    return tx.client
      .query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'user_sessions'`,
      )
      .then((res) =>
        isOwnShape(res.rows.map((row) => row.column_name as string))
          ? convertTable(tx, {
              table: 'user_sessions',
              columns: {
                id: 'id',
                subject: 'user_id',
                data: () => null,
                expires_at: 'expires_at',
                tenant_id: () => 'default',
                created_at: 'created_at',
                updated_at: 'created_at',
              },
            })
          : undefined,
      );
  }
  const columns = tx.sqlite.prepare('PRAGMA table_info(user_sessions)').all() as {
    name: string;
  }[];
  return isOwnShape(columns.map((c) => c.name))
    ? convertTable(tx, {
        table: 'user_sessions',
        columns: {
          id: 'id',
          subject: 'userId',
          data: () => null,
          expires_at: (row) => isoTextToTimestamp(row.expiresAt),
          tenant_id: () => 'default',
          created_at: (row) => isoTextToTimestamp(row.createdAt),
          updated_at: (row) => isoTextToTimestamp(row.createdAt),
        },
      })
    : undefined;
}

/** Drops `rag_idempotency_keys` once all of its rows have expired. */
async function dropExpiredRagIdempotencyKeys(client: DbClient): Promise<void> {
  const ttlSeconds = Math.max(
    1,
    getEnvInt('AF_RSCH_RAG_IDEMPOTENCY_TTL_SECONDS', 86_400) ?? 86_400,
  );
  const cutoffMs = Date.now() - ttlSeconds * 1000;
  const cutoffDate = new Date(cutoffMs);

  if (client.backend === 'postgres') {
    const { rows } = await client.pool.query<{ exists: string | null }>(
      "SELECT to_regclass('rag_idempotency_keys')::text AS exists",
    );
    if (!rows[0]?.exists) return;
    const { rows: active } = await client.pool.query(
      'SELECT 1 FROM rag_idempotency_keys WHERE created_at > $1 LIMIT 1',
      [cutoffDate],
    );
    if (active.length === 0) {
      await client.pool.query('DROP TABLE IF EXISTS rag_idempotency_keys');
    }
    return;
  }

  const exists = client.sqlite
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rag_idempotency_keys'",
    )
    .get();
  if (!exists) return;
  const active = client.sqlite
    .prepare('SELECT 1 FROM rag_idempotency_keys WHERE created_at > ? LIMIT 1')
    .get(cutoffMs);
  if (!active) {
    client.sqlite.exec('DROP TABLE IF EXISTS rag_idempotency_keys');
  }
}

const TEXT_DATE_TABLES_PG: Array<{ table: string; columns: string[] }> = [
  { table: 'chats', columns: ['created_at'] },
  { table: 'messages', columns: ['created_at'] },
  { table: 'upload_files', columns: ['created_at'] },
  { table: 'upload_chunks', columns: ['created_at'] },
  { table: 'research_collections', columns: ['created_at', 'updated_at'] },
  {
    table: 'research_documents',
    columns: ['last_crawled_at', 'next_crawl_at', 'created_at', 'updated_at'],
  },
  { table: 'research_chunks', columns: ['created_at'] },
  { table: 'mcp_client_servers', columns: ['created_at', 'updated_at'] },
  {
    table: 'research_jobs',
    columns: ['created_at', 'updated_at', 'completed_at'],
  },
  { table: 'research_job_subagents', columns: ['started_at', 'finished_at'] },
  { table: 'research_job_artifacts', columns: ['created_at'] },
];

const TEXT_DATE_TABLES_SQLITE: Array<{ table: string; columns: string[] }> = [
  { table: 'chats', columns: ['createdAt'] },
  { table: 'messages', columns: ['createdAt'] },
  { table: 'upload_files', columns: ['createdAt'] },
  { table: 'upload_chunks', columns: ['createdAt'] },
  { table: 'research_collections', columns: ['createdAt', 'updatedAt'] },
  {
    table: 'research_documents',
    columns: ['lastCrawledAt', 'nextCrawlAt', 'createdAt', 'updatedAt'],
  },
  { table: 'research_chunks', columns: ['createdAt'] },
  { table: 'mcp_client_servers', columns: ['createdAt', 'updatedAt'] },
  {
    table: 'research_jobs',
    columns: ['createdAt', 'updatedAt', 'completedAt'],
  },
  { table: 'research_job_subagents', columns: ['startedAt', 'finishedAt'] },
  { table: 'research_job_artifacts', columns: ['createdAt'] },
];

function normalizeTextDateColumns(tx: TransactionClient): void | Promise<void> {
  if (tx.backend === 'postgres') {
    return (async () => {
      for (const { table, columns } of TEXT_DATE_TABLES_PG) {
        await normalizeColumns(tx, {
          table,
          columns: Object.fromEntries(
            columns.map((col) => [col, { to: 'timestamptz' as const }]),
          ),
        });
      }
    })();
  }

  for (const { table, columns } of TEXT_DATE_TABLES_SQLITE) {
    const existingCols = new Set(
      (
        tx.sqlite
          .prepare(`PRAGMA table_info(${table})`)
          .all() as Array<{ name: string }>
      ).map((c) => c.name),
    );
    const activeCols = columns.filter((col) => existingCols.has(col));
    if (activeCols.length === 0) continue;
    normalizeColumns(tx, {
      table,
      columns: Object.fromEntries(
        activeCols.map((col) => [col, { to: 'timestamptz' as const }]),
      ),
    });
  }
}

const UUID_PG_REGEX =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

async function migrateChatsTablePg(tx: TransactionClient): Promise<void> {
  if (tx.backend !== 'postgres') return;
  await tx.client.query(
    'ALTER TABLE chats ADD COLUMN IF NOT EXISTS external_id TEXT',
  );

  const { rows: idColRows } = await tx.client.query<{ udt_name: string }>(
    `SELECT t.typname::text AS udt_name
     FROM pg_attribute a
     JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('chats') AND a.attname = 'id' AND NOT a.attisdropped`,
  );
  if (idColRows[0]?.udt_name !== 'uuid') {
    const { rows: badIds } = await tx.client.query<{ id: string }>(
      `SELECT id FROM chats WHERE id !~ $1`,
      [UUID_PG_REGEX],
    );
    if (badIds.length > 0) {
      const { rows: fks } = await tx.client.query<{
        conname: string;
        confdeltype: string;
      }>(
        `SELECT conname::text, confdeltype::text
         FROM pg_constraint
         WHERE contype = 'f'
           AND conrelid = to_regclass('messages')
           AND confrelid = to_regclass('chats')`,
      );
      for (const fk of fks) {
        await tx.client.query(
          `ALTER TABLE messages DROP CONSTRAINT "${fk.conname}"`,
        );
      }
      for (const row of badIds) {
        const newId = crypto.randomUUID();
        await tx.client.query(
          `UPDATE chats SET external_id = COALESCE(external_id, id), id = $1 WHERE id = $2`,
          [newId, row.id],
        );
        await tx.client.query(
          `UPDATE messages SET chat_id = $1 WHERE chat_id = $2`,
          [newId, row.id],
        );
      }
      for (const fk of fks) {
        const onDelete = fk.confdeltype === 'c' ? ' ON DELETE CASCADE' : '';
        await tx.client.query(
          `ALTER TABLE messages ADD CONSTRAINT "${fk.conname}" FOREIGN KEY (chat_id) REFERENCES chats(id)${onDelete}`,
        );
      }
    }
  }

  const { rows: orphanRows } = await tx.client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM chats c
     WHERE c.user_id IS NOT NULL
       AND (c.user_id::text !~ $1 OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id::text = c.user_id::text))`,
    [UUID_PG_REGEX],
  );
  const orphanUsers = orphanRows[0]?.n ?? 0;
  if (orphanUsers > 0) {
    logger.warn(
      `[migrate] chats.user_id has ${orphanUsers} row(s) pointing to no user; skipping foreign key`,
    );
  }

  await normalizeColumns(tx, {
    table: 'chats',
    columns: {
      id: { to: 'uuid', default: 'gen_random_uuid()' },
      ...(orphanUsers === 0 ? { user_id: { to: 'uuid' } } : {}),
    },
  });

  if (orphanUsers === 0) {
    const { rows: fkExists } = await tx.client.query(
      `SELECT 1 FROM pg_constraint
       WHERE contype = 'f' AND conrelid = to_regclass('chats') AND confrelid = to_regclass('users')`,
    );
    if (fkExists.length === 0) {
      await tx.client.query(
        `ALTER TABLE chats ADD CONSTRAINT chats_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL`,
      );
    }
  }

  await tx.client.query('DROP INDEX IF EXISTS idx_chats_created_at');
  await tx.client.query('DROP INDEX IF EXISTS idx_chats_user_id');
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS chats_created_at_idx ON chats(created_at DESC)',
  );
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS chats_user_id_idx ON chats(user_id)',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS chats_external_id_key ON chats(external_id)',
  );
}

function migrateChatsTableSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite
    .prepare('PRAGMA table_info(chats)')
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('external_id')) {
    tx.sqlite.exec('ALTER TABLE chats ADD COLUMN external_id TEXT');
  }

  const chatRows = tx.sqlite
    .prepare('SELECT id FROM chats')
    .all() as Array<{ id: string }>;
  const msgCols = tx.sqlite
    .prepare('PRAGMA table_info(messages)')
    .all() as Array<{ name: string }>;
  const msgChatCol = msgCols.some((c) => c.name === 'chat_id')
    ? 'chat_id'
    : 'chatId';
  for (const row of chatRows) {
    if (!UUID_RE.test(row.id)) {
      const newId = crypto.randomUUID();
      tx.sqlite
        .prepare(
          'UPDATE chats SET external_id = COALESCE(external_id, id), id = ? WHERE id = ?',
        )
        .run(newId, row.id);
      tx.sqlite
        .prepare(`UPDATE messages SET ${msgChatCol} = ? WHERE ${msgChatCol} = ?`)
        .run(newId, row.id);
    }
  }

  const renameSpec: Record<string, { to: 'timestamptz' | 'text'; rename?: string }> = {};
  if (colNames.has('userId')) renameSpec.userId = { to: 'text', rename: 'user_id' };
  if (colNames.has('createdAt')) {
    renameSpec.createdAt = { to: 'timestamptz', rename: 'created_at' };
  } else {
    renameSpec.created_at = { to: 'timestamptz' };
  }
  if (colNames.has('mcpServerIds')) {
    renameSpec.mcpServerIds = { to: 'text', rename: 'mcp_server_ids' };
  }
  normalizeColumns(tx, { table: 'chats', columns: renameSpec });

  const orphanUsers = (
    tx.sqlite
      .prepare(
        `SELECT count(*) AS n FROM chats WHERE user_id IS NOT NULL AND user_id NOT IN (SELECT id FROM users)`,
      )
      .get() as { n: number }
  ).n;
  if (orphanUsers > 0) {
    logger.warn(
      `[migrate] chats.user_id has ${orphanUsers} row(s) pointing to no user; skipping foreign key`,
    );
  }

  const existingFks = tx.sqlite
    .prepare('PRAGMA foreign_key_list(chats)')
    .all() as Array<{ from: string; table: string }>;
  const hasUserFk = existingFks.some(
    (fk) => fk.from === 'user_id' && fk.table === 'users',
  );
  if (orphanUsers === 0 && !hasUserFk && !colNames.has('owner_subject')) {
    tx.sqlite.exec(`
      CREATE TABLE _af_chats_new (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        sources TEXT DEFAULT '[]',
        files TEXT DEFAULT '[]',
        mcp_server_ids TEXT DEFAULT '[]',
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
      INSERT INTO _af_chats_new (id, external_id, user_id, title, created_at, sources, files, mcp_server_ids, tenant_id)
      SELECT id, external_id, user_id, title, created_at, COALESCE(sources, '[]'), COALESCE(files, '[]'), COALESCE(mcp_server_ids, '[]'), COALESCE(tenant_id, 'default') FROM chats;
      DROP TABLE chats;
      ALTER TABLE _af_chats_new RENAME TO chats;
    `);
  }

  tx.sqlite.exec(`
    DROP INDEX IF EXISTS idx_chats_created_at;
    DROP INDEX IF EXISTS idx_chats_user_id;
    CREATE INDEX IF NOT EXISTS chats_created_at_idx ON chats(created_at);
    CREATE INDEX IF NOT EXISTS chats_user_id_idx ON chats(user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS chats_external_id_key ON chats(external_id);
  `);
}

/**
 * `owner_subject` owns a chat: `user_id` can only name a `users` row, which local
 * sign-in subjects do not have. Deleting a user still leaves its chats ownerless:
 * the foreign key clears `user_id`, the trigger clears `owner_subject`.
 */
async function migrateChatsOwnerSubjectPg(tx: TransactionClient): Promise<void> {
  if (tx.backend !== 'postgres') return;
  await tx.client.query('ALTER TABLE chats ADD COLUMN IF NOT EXISTS owner_subject TEXT');
  await tx.client.query(
    'UPDATE chats SET owner_subject = user_id::text WHERE owner_subject IS NULL AND user_id IS NOT NULL',
  );
  await tx.client.query(`
    CREATE OR REPLACE FUNCTION clear_chat_owner_subject() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE chats SET owner_subject = NULL WHERE owner_subject = OLD.id::text;
      RETURN OLD;
    END $$`);
  await tx.client.query('DROP TRIGGER IF EXISTS users_clear_chat_owner ON users');
  await tx.client.query(
    'CREATE TRIGGER users_clear_chat_owner BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION clear_chat_owner_subject()',
  );
}

function migrateChatsOwnerSubjectSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite.prepare('PRAGMA table_info(chats)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'owner_subject')) {
    tx.sqlite.exec('ALTER TABLE chats ADD COLUMN owner_subject TEXT');
  }
  tx.sqlite.exec(`
    UPDATE chats SET owner_subject = user_id WHERE owner_subject IS NULL AND user_id IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS users_clear_chat_owner BEFORE DELETE ON users
    BEGIN
      UPDATE chats SET owner_subject = NULL WHERE owner_subject = OLD.id;
    END;
  `);
}

async function migrateMcpClientServersTablePg(
  tx: TransactionClient,
): Promise<void> {
  if (tx.backend !== 'postgres') return;
  await tx.client.query(
    'ALTER TABLE mcp_client_servers ADD COLUMN IF NOT EXISTS external_id TEXT',
  );

  const { rows: idColRows } = await tx.client.query<{ udt_name: string }>(
    `SELECT t.typname::text AS udt_name
     FROM pg_attribute a
     JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('mcp_client_servers') AND a.attname = 'id' AND NOT a.attisdropped`,
  );
  if (idColRows[0]?.udt_name !== 'uuid') {
    const { rows: badIds } = await tx.client.query<{ id: string }>(
      `SELECT id FROM mcp_client_servers WHERE id !~ $1`,
      [UUID_PG_REGEX],
    );
    for (const row of badIds) {
      const newId = crypto.randomUUID();
      await tx.client.query(
        `UPDATE mcp_client_servers SET external_id = COALESCE(external_id, id), id = $1 WHERE id = $2`,
        [newId, row.id],
      );
    }
  }

  const { rows: orphanRows } = await tx.client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM mcp_client_servers m
     WHERE m.owner_user_id IS NOT NULL
       AND (m.owner_user_id::text !~ $1 OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id::text = m.owner_user_id::text))`,
    [UUID_PG_REGEX],
  );
  const orphanOwners = orphanRows[0]?.n ?? 0;
  if (orphanOwners > 0) {
    logger.warn(
      `[migrate] mcp_client_servers.owner_user_id has ${orphanOwners} row(s) pointing to no user; skipping foreign key`,
    );
  }

  const { rows: colRows } = await tx.client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'mcp_client_servers'`,
  );
  const colNames = new Set(colRows.map((c) => c.column_name));

  await normalizeColumns(tx, {
    table: 'mcp_client_servers',
    columns: {
      id: { to: 'uuid', default: 'gen_random_uuid()' },
      ...(colNames.has('enabled')
        ? { enabled: { to: 'boolean', rename: 'is_enabled' } }
        : {}),
      ...(colNames.has('default_enabled')
        ? { default_enabled: { to: 'boolean', rename: 'is_default_enabled' } }
        : {}),
      ...(orphanOwners === 0 ? { owner_user_id: { to: 'uuid' } } : {}),
    },
  });

  if (orphanOwners === 0) {
    const { rows: fkExists } = await tx.client.query(
      `SELECT 1 FROM pg_constraint
       WHERE contype = 'f' AND conrelid = to_regclass('mcp_client_servers') AND confrelid = to_regclass('users')`,
    );
    if (fkExists.length === 0) {
      await tx.client.query(
        `ALTER TABLE mcp_client_servers ADD CONSTRAINT mcp_client_servers_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE SET NULL`,
      );
    }
  }

  await tx.client.query('DROP INDEX IF EXISTS idx_mcp_client_servers_owner');
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS mcp_client_servers_owner_user_id_idx ON mcp_client_servers(owner_user_id)',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS mcp_client_servers_external_id_key ON mcp_client_servers(external_id)',
  );
}

function migrateMcpClientServersTableSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite
    .prepare('PRAGMA table_info(mcp_client_servers)')
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  // Core's table: it is already converted, and this step runs again when the ledger was lost.
  if (colNames.has('encrypted_auth_header_value')) return;
  if (!colNames.has('external_id')) {
    tx.sqlite.exec('ALTER TABLE mcp_client_servers ADD COLUMN external_id TEXT');
  }
  if (!colNames.has('auth_header_enc') && !colNames.has('authHeaderEnc')) {
    tx.sqlite.exec('ALTER TABLE mcp_client_servers ADD COLUMN auth_header_enc TEXT');
  }

  const rows = tx.sqlite
    .prepare('SELECT id FROM mcp_client_servers')
    .all() as Array<{ id: string }>;
  for (const row of rows) {
    if (!UUID_RE.test(row.id)) {
      const newId = crypto.randomUUID();
      tx.sqlite
        .prepare(
          'UPDATE mcp_client_servers SET external_id = COALESCE(external_id, id), id = ? WHERE id = ?',
        )
        .run(newId, row.id);
    }
  }

  const spec: Record<string, { to: 'timestamptz' | 'text' | 'boolean'; rename?: string }> = {};
  if (colNames.has('enabled')) spec.enabled = { to: 'boolean', rename: 'is_enabled' };
  if (colNames.has('authHeaderName')) spec.authHeaderName = { to: 'text', rename: 'auth_header_name' };
  if (colNames.has('authHeaderEnc')) spec.authHeaderEnc = { to: 'text', rename: 'auth_header_enc' };
  if (colNames.has('allowedTools')) spec.allowedTools = { to: 'text', rename: 'allowed_tools' };
  if (colNames.has('allowedGroups')) spec.allowedGroups = { to: 'text', rename: 'allowed_groups' };
  // A plain rename: a 'text' conversion would write the number as a date.
  if (colNames.has('timeoutMs')) {
    tx.sqlite.exec('ALTER TABLE mcp_client_servers RENAME COLUMN timeoutMs TO timeout_ms');
  }
  if (colNames.has('ownerUserId')) spec.ownerUserId = { to: 'text', rename: 'owner_user_id' };
  if (colNames.has('defaultEnabled')) spec.defaultEnabled = { to: 'boolean', rename: 'is_default_enabled' };
  if (colNames.has('createdAt')) {
    spec.createdAt = { to: 'timestamptz', rename: 'created_at' };
  } else {
    spec.created_at = { to: 'timestamptz' };
  }
  if (colNames.has('updatedAt')) {
    spec.updatedAt = { to: 'timestamptz', rename: 'updated_at' };
  } else {
    spec.updated_at = { to: 'timestamptz' };
  }
  normalizeColumns(tx, { table: 'mcp_client_servers', columns: spec });

  const orphanOwners = (
    tx.sqlite
      .prepare(
        `SELECT count(*) AS n FROM mcp_client_servers WHERE owner_user_id IS NOT NULL AND owner_user_id NOT IN (SELECT id FROM users)`,
      )
      .get() as { n: number }
  ).n;
  if (orphanOwners > 0) {
    logger.warn(
      `[migrate] mcp_client_servers.owner_user_id has ${orphanOwners} row(s) pointing to no user; skipping foreign key`,
    );
  }

  const sqlRow = tx.sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mcp_client_servers'",
    )
    .get() as { sql?: string } | undefined;
  const ddl = sqlRow?.sql ?? '';
  const hasChecks =
    /is_enabled\s+IN\s*\(\s*0\s*,\s*1\s*\)/i.test(ddl) &&
    /is_default_enabled\s+IN\s*\(\s*0\s*,\s*1\s*\)/i.test(ddl);
  const existingFks = tx.sqlite
    .prepare('PRAGMA foreign_key_list(mcp_client_servers)')
    .all() as Array<{ from: string; table: string }>;
  const hasOwnerFk = existingFks.some(
    (fk) => fk.from === 'owner_user_id' && fk.table === 'users',
  );

  if (!hasChecks || (orphanOwners === 0 && !hasOwnerFk)) {
    const ownerFkSql =
      orphanOwners === 0 ? ' REFERENCES users(id) ON DELETE SET NULL' : '';
    tx.sqlite.exec(`
      CREATE TABLE _af_mcp_new (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        is_enabled BOOLEAN NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
        auth_header_name TEXT NOT NULL DEFAULT 'Authorization',
        auth_header_enc TEXT,
        allowed_tools TEXT NOT NULL DEFAULT '[]',
        allowed_groups TEXT NOT NULL DEFAULT '[]',
        timeout_ms INTEGER NOT NULL DEFAULT 10000,
        scope TEXT NOT NULL DEFAULT 'global_optional',
        owner_user_id TEXT${ownerFkSql},
        is_default_enabled BOOLEAN NOT NULL DEFAULT 0 CHECK (is_default_enabled IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
      INSERT INTO _af_mcp_new (id, external_id, name, url, is_enabled, auth_header_name, auth_header_enc, allowed_tools, allowed_groups, timeout_ms, scope, owner_user_id, is_default_enabled, created_at, updated_at, tenant_id)
      SELECT id, external_id, name, url, CASE WHEN is_enabled != 0 THEN 1 ELSE 0 END, auth_header_name, auth_header_enc, allowed_tools, allowed_groups, timeout_ms, scope, owner_user_id, CASE WHEN is_default_enabled != 0 THEN 1 ELSE 0 END, created_at, updated_at, COALESCE(tenant_id, 'default') FROM mcp_client_servers;
      DROP TABLE mcp_client_servers;
      ALTER TABLE _af_mcp_new RENAME TO mcp_client_servers;
    `);
  }

  tx.sqlite.exec(`
    DROP INDEX IF EXISTS idx_mcp_client_servers_owner;
    CREATE INDEX IF NOT EXISTS mcp_client_servers_owner_user_id_idx ON mcp_client_servers(owner_user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS mcp_client_servers_external_id_key ON mcp_client_servers(external_id);
  `);
}

async function migrateMessagesTablePg(tx: TransactionClient): Promise<void> {
  if (tx.backend !== 'postgres') return;

  const { rows: idColRows } = await tx.client.query<{ udt_name: string }>(
    `SELECT t.typname::text AS udt_name
     FROM pg_attribute a
     JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('messages') AND a.attname = 'id' AND NOT a.attisdropped`,
  );
  if (idColRows[0]?.udt_name !== 'uuid') {
    const { rows: pkRows } = await tx.client.query<{ conname: string }>(
      `SELECT conname::text FROM pg_constraint
       WHERE contype = 'p' AND conrelid = to_regclass('messages')`,
    );
    await tx.client.query(
      'ALTER TABLE messages ALTER COLUMN id DROP DEFAULT',
    );
    for (const pk of pkRows) {
      await tx.client.query(
        `ALTER TABLE messages DROP CONSTRAINT "${pk.conname}"`,
      );
    }
    await tx.client.query(
      'ALTER TABLE messages ALTER COLUMN id TYPE uuid USING gen_random_uuid()',
    );
    await tx.client.query(
      'ALTER TABLE messages ALTER COLUMN id SET DEFAULT gen_random_uuid()',
    );
    await tx.client.query('ALTER TABLE messages ADD PRIMARY KEY (id)');
  }

  const { rows: colRows } = await tx.client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'messages'`,
  );
  const colNames = new Set(colRows.map((c) => c.column_name));

  const { rows: orphanChats } = await tx.client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM messages m
     WHERE NOT EXISTS (SELECT 1 FROM chats c WHERE c.id::text = m.chat_id::text)`,
  );
  const orphanChatCount = orphanChats[0]?.n ?? 0;
  if (orphanChatCount > 0) {
    logger.warn(
      `[migrate] messages.chat_id has ${orphanChatCount} row(s) pointing to no chat; skipping foreign key`,
    );
  }

  const normCols: Record<string, { to: 'text' | 'uuid'; rename?: string }> = {};
  if (colNames.has('message_id')) {
    normCols.message_id = { to: 'text', rename: 'external_id' };
  }
  if (orphanChatCount === 0) {
    normCols.chat_id = { to: 'uuid' };
  }
  if (Object.keys(normCols).length > 0) {
    await normalizeColumns(tx, { table: 'messages', columns: normCols });
  }

  if (orphanChatCount === 0) {
    const { rows: fkExists } = await tx.client.query(
      `SELECT 1 FROM pg_constraint
       WHERE contype = 'f' AND conrelid = to_regclass('messages') AND confrelid = to_regclass('chats')`,
    );
    if (fkExists.length === 0) {
      await tx.client.query(
        `ALTER TABLE messages ADD CONSTRAINT messages_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE`,
      );
    }
  }

  await tx.client.query(
    `ALTER TABLE messages ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default'`,
  );
  await tx.client.query(
    `UPDATE messages SET status = 'answering' WHERE status IS NULL`,
  );
  await tx.client.query(
    `ALTER TABLE messages ALTER COLUMN status SET NOT NULL, ALTER COLUMN status SET DEFAULT 'answering'`,
  );
  const { rows: checkRows } = await tx.client.query<{ check_clause: string }>(
    `SELECT pg_get_constraintdef(c.oid) AS check_clause FROM pg_constraint c
     WHERE c.conrelid = to_regclass('messages') AND c.contype = 'c'`,
  );
  const hasStatusCheck = checkRows.some((r) => /\bstatus\b/i.test(r.check_clause));
  if (!hasStatusCheck) {
    await tx.client.query(
      `ALTER TABLE messages ADD CONSTRAINT messages_status_check CHECK (status IN ('answering', 'completed', 'error'))`,
    );
  }

  await tx.client.query('DROP INDEX IF EXISTS idx_messages_chat_id');
  await tx.client.query('DROP INDEX IF EXISTS idx_messages_chat_msg');
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS messages_chat_id_idx ON messages(chat_id)',
  );
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS messages_chat_id_external_id_idx ON messages(chat_id, external_id)',
  );
}

function migrateMessagesTableSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite
    .prepare('PRAGMA table_info(messages)')
    .all() as Array<{ name: string; type: string }>;
  const colNames = new Set(cols.map((c) => c.name));

  const spec: Record<string, { to: 'timestamptz' | 'text'; rename?: string }> = {};
  if (colNames.has('messageId')) spec.messageId = { to: 'text', rename: 'external_id' };
  if (colNames.has('chatId')) spec.chatId = { to: 'text', rename: 'chat_id' };
  if (colNames.has('backendId')) spec.backendId = { to: 'text', rename: 'backend_id' };
  if (colNames.has('createdAt')) {
    spec.createdAt = { to: 'timestamptz', rename: 'created_at' };
  } else {
    spec.created_at = { to: 'timestamptz' };
  }
  if (colNames.has('responseBlocks')) spec.responseBlocks = { to: 'text', rename: 'response_blocks' };
  if (colNames.has('agenticDigest')) spec.agenticDigest = { to: 'text', rename: 'agentic_digest' };
  normalizeColumns(tx, { table: 'messages', columns: spec });

  const afterCols = tx.sqlite
    .prepare('PRAGMA table_info(messages)')
    .all() as Array<{ name: string; type: string }>;
  const idType = afterCols.find((c) => c.name === 'id')?.type.toUpperCase() ?? '';
  const hasTenant = afterCols.some((c) => c.name === 'tenant_id');
  const sqlRow = tx.sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'",
    )
    .get() as { sql?: string } | undefined;
  const hasStatusCheck = /\bstatus\b[^,)]*CHECK\s*\(/i.test(sqlRow?.sql ?? '');
  const existingFks = tx.sqlite
    .prepare('PRAGMA foreign_key_list(messages)')
    .all() as Array<{ from: string; table: string }>;
  const hasChatFk = existingFks.some(
    (fk) => fk.from === 'chat_id' && fk.table === 'chats',
  );

  const orphanChats = (
    tx.sqlite
      .prepare(
        'SELECT count(*) AS n FROM messages WHERE chat_id NOT IN (SELECT id FROM chats)',
      )
      .get() as { n: number }
  ).n;
  if (orphanChats > 0) {
    logger.warn(
      `[migrate] messages.chat_id has ${orphanChats} row(s) pointing to no chat; skipping foreign key`,
    );
  }

  if (
    idType !== 'TEXT' ||
    !hasTenant ||
    !hasStatusCheck ||
    (orphanChats === 0 && !hasChatFk)
  ) {
    const existingRows = tx.sqlite
      .prepare('SELECT * FROM messages')
      .all() as Array<Record<string, unknown>>;
    const chatFkSql =
      orphanChats === 0 ? ' REFERENCES chats(id) ON DELETE CASCADE' : '';
    tx.sqlite.exec(`
      CREATE TABLE _af_messages_new (
        id TEXT PRIMARY KEY,
        external_id TEXT NOT NULL,
        chat_id TEXT NOT NULL${chatFkSql},
        backend_id TEXT NOT NULL,
        query TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        response_blocks TEXT DEFAULT '[]',
        agentic_digest TEXT,
        status TEXT NOT NULL DEFAULT 'answering' CHECK (status IN ('answering', 'completed', 'error')),
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
    `);
    const insert = tx.sqlite.prepare(`
      INSERT INTO _af_messages_new (id, external_id, chat_id, backend_id, query, created_at, response_blocks, agentic_digest, status, tenant_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of existingRows) {
      const nextId =
        typeof r.id === 'string' && UUID_RE.test(r.id)
          ? r.id
          : crypto.randomUUID();
      const status =
        r.status === 'answering' || r.status === 'completed' || r.status === 'error'
          ? r.status
          : 'answering';
      insert.run(
        nextId,
        r.external_id,
        r.chat_id,
        r.backend_id,
        r.query,
        r.created_at,
        r.response_blocks ?? '[]',
        r.agentic_digest ?? null,
        status,
        r.tenant_id ?? 'default',
      );
    }
    tx.sqlite.exec(`
      DROP TABLE messages;
      ALTER TABLE _af_messages_new RENAME TO messages;
    `);
  }

  tx.sqlite.exec(`
    DROP INDEX IF EXISTS idx_messages_chat_id;
    DROP INDEX IF EXISTS idx_messages_chat_msg;
    CREATE INDEX IF NOT EXISTS messages_chat_id_idx ON messages(chat_id);
    CREATE INDEX IF NOT EXISTS messages_chat_id_external_id_idx ON messages(chat_id, external_id);
  `);
}

async function migrateResearchJobsTablePg(tx: TransactionClient): Promise<void> {
  if (tx.backend !== 'postgres') return;
  await tx.client.query(
    'ALTER TABLE research_jobs ADD COLUMN IF NOT EXISTS external_id TEXT',
  );

  const { rows: idColRows } = await tx.client.query<{ udt_name: string }>(
    `SELECT t.typname::text AS udt_name
     FROM pg_attribute a
     JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('research_jobs') AND a.attname = 'id' AND NOT a.attisdropped`,
  );
  if (idColRows[0]?.udt_name !== 'uuid') {
    const { rows: badIds } = await tx.client.query<{ id: string }>(
      `SELECT id FROM research_jobs WHERE id !~ $1`,
      [UUID_PG_REGEX],
    );
    if (badIds.length > 0) {
      const { rows: fks } = await tx.client.query<{
        tbl: string;
        conname: string;
        confdeltype: string;
      }>(
        `SELECT conrelid::regclass::text AS tbl, conname::text, confdeltype::text
         FROM pg_constraint
         WHERE contype = 'f'
           AND confrelid = to_regclass('research_jobs')`,
      );
      for (const fk of fks) {
        await tx.client.query(
          `ALTER TABLE ${fk.tbl} DROP CONSTRAINT "${fk.conname}"`,
        );
      }
      for (const row of badIds) {
        const newId = crypto.randomUUID();
        await tx.client.query(
          `UPDATE research_jobs SET external_id = COALESCE(external_id, id), id = $1 WHERE id = $2`,
          [newId, row.id],
        );
        await tx.client.query(
          `UPDATE research_job_subagents SET job_id = $1 WHERE job_id::text = $2`,
          [newId, row.id],
        );
        await tx.client.query(
          `UPDATE research_job_artifacts SET job_id = $1 WHERE job_id::text = $2`,
          [newId, row.id],
        );
      }
      for (const fk of fks) {
        const onDelete = fk.confdeltype === 'c' ? ' ON DELETE CASCADE' : '';
        await tx.client.query(
          `ALTER TABLE ${fk.tbl} ADD CONSTRAINT "${fk.conname}" FOREIGN KEY (job_id) REFERENCES research_jobs(id)${onDelete}`,
        );
      }
    }
  }

  const { rows: colRows } = await tx.client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'research_jobs'`,
  );
  const colNames = new Set(colRows.map((c) => c.column_name));

  await normalizeColumns(tx, {
    table: 'research_jobs',
    columns: {
      id: { to: 'uuid', default: 'gen_random_uuid()' },
      created_at: { to: 'timestamptz' },
      updated_at: { to: 'timestamptz' },
      completed_at: { to: 'timestamptz' },
      ...(colNames.has('config_json')
        ? { config_json: { to: 'jsonb', rename: 'config' } }
        : {}),
      ...(colNames.has('plan_json')
        ? { plan_json: { to: 'jsonb', rename: 'plan' } }
        : {}),
      ...(colNames.has('source_registry_json')
        ? { source_registry_json: { to: 'jsonb', rename: 'source_registry' } }
        : {}),
    },
  });

  await tx.client.query(
    `ALTER TABLE research_jobs ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default'`,
  );

  const { rows: checkRows } = await tx.client.query<{ check_clause: string }>(
    `SELECT pg_get_constraintdef(c.oid) AS check_clause FROM pg_constraint c
     WHERE c.conrelid = to_regclass('research_jobs') AND c.contype = 'c'`,
  );
  if (!checkRows.some((r) => /\bstatus\b/i.test(r.check_clause))) {
    await tx.client.query(
      `ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_status_check CHECK (status IN ('queued', 'planning', 'awaiting_approval', 'running', 'verifying', 'synthesizing', 'completed', 'failed', 'cancelled'))`,
    );
  }

  await tx.client.query('DROP INDEX IF EXISTS idx_research_jobs_chat');
  await tx.client.query('DROP INDEX IF EXISTS idx_research_jobs_user');
  await tx.client.query('DROP INDEX IF EXISTS idx_research_jobs_status');
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS research_jobs_chat_id_idx ON research_jobs(chat_id)',
  );
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS research_jobs_user_id_idx ON research_jobs(user_id)',
  );
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS research_jobs_status_idx ON research_jobs(status)',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS research_jobs_external_id_key ON research_jobs(external_id)',
  );
}

function migrateResearchJobsTableSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite
    .prepare('PRAGMA table_info(research_jobs)')
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('external_id')) {
    tx.sqlite.exec('ALTER TABLE research_jobs ADD COLUMN external_id TEXT');
  }

  const jobRows = tx.sqlite
    .prepare('SELECT id FROM research_jobs')
    .all() as Array<{ id: string }>;
  const subJobCol = (
    tx.sqlite
      .prepare('PRAGMA table_info(research_job_subagents)')
      .all() as Array<{ name: string }>
  ).some((c) => c.name === 'job_id')
    ? 'job_id'
    : 'jobId';
  const artJobCol = (
    tx.sqlite
      .prepare('PRAGMA table_info(research_job_artifacts)')
      .all() as Array<{ name: string }>
  ).some((c) => c.name === 'job_id')
    ? 'job_id'
    : 'jobId';

  for (const row of jobRows) {
    if (!UUID_RE.test(row.id)) {
      const newId = crypto.randomUUID();
      tx.sqlite
        .prepare(
          'UPDATE research_jobs SET external_id = COALESCE(external_id, id), id = ? WHERE id = ?',
        )
        .run(newId, row.id);
      tx.sqlite
        .prepare(`UPDATE research_job_subagents SET ${subJobCol} = ? WHERE ${subJobCol} = ?`)
        .run(newId, row.id);
      tx.sqlite
        .prepare(`UPDATE research_job_artifacts SET ${artJobCol} = ? WHERE ${artJobCol} = ?`)
        .run(newId, row.id);
    }
  }

  const spec: Record<string, { to: 'timestamptz' | 'text'; rename?: string }> = {};
  if (colNames.has('chatId')) spec.chatId = { to: 'text', rename: 'chat_id' };
  if (colNames.has('messageId')) spec.messageId = { to: 'text', rename: 'message_id' };
  if (colNames.has('userId')) spec.userId = { to: 'text', rename: 'user_id' };
  if (colNames.has('configJson')) spec.configJson = { to: 'text', rename: 'config' };
  if (colNames.has('planJson')) spec.planJson = { to: 'text', rename: 'plan' };
  if (colNames.has('sourceRegistryJson')) spec.sourceRegistryJson = { to: 'text', rename: 'source_registry' };
  if (colNames.has('agenticDigest')) spec.agenticDigest = { to: 'text', rename: 'agentic_digest' };
  if (colNames.has('createdAt')) {
    spec.createdAt = { to: 'timestamptz', rename: 'created_at' };
  } else {
    spec.created_at = { to: 'timestamptz' };
  }
  if (colNames.has('updatedAt')) {
    spec.updatedAt = { to: 'timestamptz', rename: 'updated_at' };
  } else {
    spec.updated_at = { to: 'timestamptz' };
  }
  if (colNames.has('completedAt')) {
    spec.completedAt = { to: 'timestamptz', rename: 'completed_at' };
  } else if (colNames.has('completed_at')) {
    spec.completed_at = { to: 'timestamptz' };
  }
  normalizeColumns(tx, { table: 'research_jobs', columns: spec });

  const sqlRow = tx.sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'research_jobs'",
    )
    .get() as { sql?: string } | undefined;
  const hasStatusCheck = /\bstatus\b[^,)]*CHECK\s*\(/i.test(sqlRow?.sql ?? '');
  if (!hasStatusCheck) {
    tx.sqlite.exec(`
      CREATE TABLE _af_research_jobs_new (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        user_id TEXT,
        status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'planning', 'awaiting_approval', 'running', 'verifying', 'synthesizing', 'completed', 'failed', 'cancelled')),
        effort TEXT NOT NULL DEFAULT 'deep',
        query TEXT NOT NULL,
        config TEXT NOT NULL DEFAULT '{}',
        plan TEXT,
        source_registry TEXT NOT NULL DEFAULT '[]',
        agentic_digest TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
      INSERT INTO _af_research_jobs_new (id, external_id, chat_id, message_id, user_id, status, effort, query, config, plan, source_registry, agentic_digest, error, created_at, updated_at, completed_at, tenant_id)
      SELECT id, external_id, chat_id, message_id, user_id, status, effort, query, COALESCE(config, '{}'), plan, COALESCE(source_registry, '[]'), agentic_digest, error, created_at, updated_at, completed_at, COALESCE(tenant_id, 'default') FROM research_jobs;
      DROP TABLE research_jobs;
      ALTER TABLE _af_research_jobs_new RENAME TO research_jobs;
    `);
  }

  tx.sqlite.exec(`
    DROP INDEX IF EXISTS idx_research_jobs_chat;
    DROP INDEX IF EXISTS idx_research_jobs_user;
    DROP INDEX IF EXISTS idx_research_jobs_status;
    CREATE INDEX IF NOT EXISTS research_jobs_chat_id_idx ON research_jobs(chat_id);
    CREATE INDEX IF NOT EXISTS research_jobs_user_id_idx ON research_jobs(user_id);
    CREATE INDEX IF NOT EXISTS research_jobs_status_idx ON research_jobs(status);
    CREATE UNIQUE INDEX IF NOT EXISTS research_jobs_external_id_key ON research_jobs(external_id);
  `);
}

async function migrateResearchJobSubagentsTablePg(
  tx: TransactionClient,
): Promise<void> {
  if (tx.backend !== 'postgres') return;
  await tx.client.query(
    'ALTER TABLE research_job_subagents ADD COLUMN IF NOT EXISTS external_id TEXT',
  );

  const { rows: idColRows } = await tx.client.query<{ udt_name: string }>(
    `SELECT t.typname::text AS udt_name
     FROM pg_attribute a
     JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('research_job_subagents') AND a.attname = 'id' AND NOT a.attisdropped`,
  );
  if (idColRows[0]?.udt_name !== 'uuid') {
    const { rows: badIds } = await tx.client.query<{ id: string }>(
      `SELECT id FROM research_job_subagents WHERE id !~ $1`,
      [UUID_PG_REGEX],
    );
    for (const row of badIds) {
      await tx.client.query(
        `UPDATE research_job_subagents SET external_id = COALESCE(external_id, id), id = $1 WHERE id = $2`,
        [crypto.randomUUID(), row.id],
      );
    }
  }

  await normalizeColumns(tx, {
    table: 'research_job_subagents',
    columns: {
      id: { to: 'uuid', default: 'gen_random_uuid()' },
      job_id: { to: 'uuid' },
      started_at: { to: 'timestamptz' },
      finished_at: { to: 'timestamptz' },
    },
  });

  await tx.client.query(
    `ALTER TABLE research_job_subagents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ`,
  );
  await tx.client.query(
    `UPDATE research_job_subagents SET created_at = COALESCE(created_at, started_at, finished_at, now()) WHERE created_at IS NULL`,
  );
  await tx.client.query(
    `ALTER TABLE research_job_subagents ALTER COLUMN created_at SET NOT NULL`,
  );
  await tx.client.query(
    `ALTER TABLE research_job_subagents ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default'`,
  );

  const { rows: fkExists } = await tx.client.query(
    `SELECT 1 FROM pg_constraint
     WHERE contype = 'f' AND conrelid = to_regclass('research_job_subagents') AND confrelid = to_regclass('research_jobs')`,
  );
  if (fkExists.length === 0) {
    await tx.client.query(
      `ALTER TABLE research_job_subagents ADD CONSTRAINT research_job_subagents_job_id_fkey FOREIGN KEY (job_id) REFERENCES research_jobs(id) ON DELETE CASCADE`,
    );
  }

  const { rows: checkRows } = await tx.client.query<{ check_clause: string }>(
    `SELECT pg_get_constraintdef(c.oid) AS check_clause FROM pg_constraint c
     WHERE c.conrelid = to_regclass('research_job_subagents') AND c.contype = 'c'`,
  );
  if (!checkRows.some((r) => /\bstatus\b/i.test(r.check_clause))) {
    await tx.client.query(
      `ALTER TABLE research_job_subagents ADD CONSTRAINT research_job_subagents_status_check CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled'))`,
    );
  }

  await tx.client.query('DROP INDEX IF EXISTS idx_research_job_subagents_job');
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS research_job_subagents_job_id_idx ON research_job_subagents(job_id)',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS research_job_subagents_external_id_key ON research_job_subagents(external_id)',
  );
}

function migrateResearchJobSubagentsTableSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite
    .prepare('PRAGMA table_info(research_job_subagents)')
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('external_id')) {
    tx.sqlite.exec('ALTER TABLE research_job_subagents ADD COLUMN external_id TEXT');
  }

  const rows = tx.sqlite
    .prepare('SELECT id FROM research_job_subagents')
    .all() as Array<{ id: string }>;
  for (const row of rows) {
    if (!UUID_RE.test(row.id)) {
      tx.sqlite
        .prepare(
          'UPDATE research_job_subagents SET external_id = COALESCE(external_id, id), id = ? WHERE id = ?',
        )
        .run(crypto.randomUUID(), row.id);
    }
  }

  const spec: Record<string, { to: 'timestamptz' | 'text'; rename?: string }> = {};
  if (colNames.has('jobId')) spec.jobId = { to: 'text', rename: 'job_id' };
  if (colNames.has('modelRole')) spec.modelRole = { to: 'text', rename: 'model_role' };
  if (colNames.has('stepsUsed')) spec.stepsUsed = { to: 'text', rename: 'steps_used' };
  if (colNames.has('maxSteps')) spec.maxSteps = { to: 'text', rename: 'max_steps' };
  if (colNames.has('scratchpadKey')) spec.scratchpadKey = { to: 'text', rename: 'scratchpad_key' };
  if (colNames.has('startedAt')) {
    spec.startedAt = { to: 'timestamptz', rename: 'started_at' };
  } else if (colNames.has('started_at')) {
    spec.started_at = { to: 'timestamptz' };
  }
  if (colNames.has('finishedAt')) {
    spec.finishedAt = { to: 'timestamptz', rename: 'finished_at' };
  } else if (colNames.has('finished_at')) {
    spec.finished_at = { to: 'timestamptz' };
  }
  if (colNames.has('created_at')) {
    spec.created_at = { to: 'timestamptz' };
  }
  normalizeColumns(tx, { table: 'research_job_subagents', columns: spec });

  const afterCols = tx.sqlite
    .prepare('PRAGMA table_info(research_job_subagents)')
    .all() as Array<{ name: string }>;
  const hasCreatedAt = afterCols.some((c) => c.name === 'created_at');
  const hasTenant = afterCols.some((c) => c.name === 'tenant_id');
  const sqlRow = tx.sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'research_job_subagents'",
    )
    .get() as { sql?: string } | undefined;
  const hasStatusCheck = /\bstatus\b[^,)]*CHECK\s*\(/i.test(sqlRow?.sql ?? '');
  const existingFks = tx.sqlite
    .prepare('PRAGMA foreign_key_list(research_job_subagents)')
    .all() as Array<{ from: string; table: string }>;
  const hasJobFk = existingFks.some(
    (fk) => fk.from === 'job_id' && fk.table === 'research_jobs',
  );

  if (!hasCreatedAt || !hasTenant || !hasStatusCheck || !hasJobFk) {
    const createdExpr = hasCreatedAt
      ? 'COALESCE(created_at, started_at, finished_at, CAST(unixepoch(\'now\') * 1000 AS INTEGER))'
      : 'COALESCE(started_at, finished_at, CAST(unixepoch(\'now\') * 1000 AS INTEGER))';
    const tenantExpr = hasTenant ? "COALESCE(tenant_id, 'default')" : "'default'";
    tx.sqlite.exec(`
      CREATE TABLE _af_research_job_subagents_new (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
        specialist TEXT NOT NULL,
        goal TEXT NOT NULL,
        model_role TEXT NOT NULL DEFAULT 'deepSubagent',
        status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
        steps_used INTEGER NOT NULL DEFAULT 0,
        max_steps INTEGER NOT NULL DEFAULT 5,
        summary TEXT,
        scratchpad_key TEXT,
        started_at INTEGER,
        finished_at INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
      INSERT INTO _af_research_job_subagents_new (id, external_id, job_id, specialist, goal, model_role, status, steps_used, max_steps, summary, scratchpad_key, started_at, finished_at, error, created_at, tenant_id)
      SELECT id, external_id, job_id, specialist, goal, model_role, status, steps_used, max_steps, summary, scratchpad_key, started_at, finished_at, error, ${createdExpr}, ${tenantExpr} FROM research_job_subagents;
      DROP TABLE research_job_subagents;
      ALTER TABLE _af_research_job_subagents_new RENAME TO research_job_subagents;
    `);
  }

  tx.sqlite.exec(`
    DROP INDEX IF EXISTS idx_research_job_subagents_job;
    CREATE INDEX IF NOT EXISTS research_job_subagents_job_id_idx ON research_job_subagents(job_id);
    CREATE UNIQUE INDEX IF NOT EXISTS research_job_subagents_external_id_key ON research_job_subagents(external_id);
  `);
}

async function migrateResearchJobArtifactsTablePg(
  tx: TransactionClient,
): Promise<void> {
  if (tx.backend !== 'postgres') return;
  await tx.client.query(
    'ALTER TABLE research_job_artifacts ADD COLUMN IF NOT EXISTS external_id TEXT',
  );

  const { rows: idColRows } = await tx.client.query<{ udt_name: string }>(
    `SELECT t.typname::text AS udt_name
     FROM pg_attribute a
     JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('research_job_artifacts') AND a.attname = 'id' AND NOT a.attisdropped`,
  );
  if (idColRows[0]?.udt_name !== 'uuid') {
    const { rows: badIds } = await tx.client.query<{ id: string }>(
      `SELECT id FROM research_job_artifacts WHERE id !~ $1`,
      [UUID_PG_REGEX],
    );
    for (const row of badIds) {
      await tx.client.query(
        `UPDATE research_job_artifacts SET external_id = COALESCE(external_id, id), id = $1 WHERE id = $2`,
        [crypto.randomUUID(), row.id],
      );
    }
  }

  await normalizeColumns(tx, {
    table: 'research_job_artifacts',
    columns: {
      id: { to: 'uuid', default: 'gen_random_uuid()' },
      job_id: { to: 'uuid' },
      created_at: { to: 'timestamptz' },
    },
  });

  await tx.client.query(
    `ALTER TABLE research_job_artifacts ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default'`,
  );

  const { rows: fkExists } = await tx.client.query(
    `SELECT 1 FROM pg_constraint
     WHERE contype = 'f' AND conrelid = to_regclass('research_job_artifacts') AND confrelid = to_regclass('research_jobs')`,
  );
  if (fkExists.length === 0) {
    await tx.client.query(
      `ALTER TABLE research_job_artifacts ADD CONSTRAINT research_job_artifacts_job_id_fkey FOREIGN KEY (job_id) REFERENCES research_jobs(id) ON DELETE CASCADE`,
    );
  }

  await tx.client.query('DROP INDEX IF EXISTS idx_research_job_artifacts_job');
  await tx.client.query('DROP INDEX IF EXISTS idx_research_job_artifacts_job_key');
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS research_job_artifacts_job_id_idx ON research_job_artifacts(job_id)',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS research_job_artifacts_job_id_key_key ON research_job_artifacts(job_id, key)',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS research_job_artifacts_external_id_key ON research_job_artifacts(external_id)',
  );
}

function migrateResearchJobArtifactsTableSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite
    .prepare('PRAGMA table_info(research_job_artifacts)')
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('external_id')) {
    tx.sqlite.exec('ALTER TABLE research_job_artifacts ADD COLUMN external_id TEXT');
  }

  const rows = tx.sqlite
    .prepare('SELECT id FROM research_job_artifacts')
    .all() as Array<{ id: string }>;
  for (const row of rows) {
    if (!UUID_RE.test(row.id)) {
      tx.sqlite
        .prepare(
          'UPDATE research_job_artifacts SET external_id = COALESCE(external_id, id), id = ? WHERE id = ?',
        )
        .run(crypto.randomUUID(), row.id);
    }
  }

  const spec: Record<string, { to: 'timestamptz' | 'text'; rename?: string }> = {};
  if (colNames.has('jobId')) spec.jobId = { to: 'text', rename: 'job_id' };
  if (colNames.has('contentText')) spec.contentText = { to: 'text', rename: 'content_text' };
  if (colNames.has('s3Key')) spec.s3Key = { to: 'text', rename: 's3_key' };
  if (colNames.has('createdBy')) spec.createdBy = { to: 'text', rename: 'created_by' };
  if (colNames.has('createdAt')) {
    spec.createdAt = { to: 'timestamptz', rename: 'created_at' };
  } else {
    spec.created_at = { to: 'timestamptz' };
  }
  normalizeColumns(tx, { table: 'research_job_artifacts', columns: spec });

  const afterCols = tx.sqlite
    .prepare('PRAGMA table_info(research_job_artifacts)')
    .all() as Array<{ name: string }>;
  const hasTenant = afterCols.some((c) => c.name === 'tenant_id');
  const existingFks = tx.sqlite
    .prepare('PRAGMA foreign_key_list(research_job_artifacts)')
    .all() as Array<{ from: string; table: string }>;
  const hasJobFk = existingFks.some(
    (fk) => fk.from === 'job_id' && fk.table === 'research_jobs',
  );

  if (!hasTenant || !hasJobFk) {
    const tenantExpr = hasTenant ? "COALESCE(tenant_id, 'default')" : "'default'";
    tx.sqlite.exec(`
      CREATE TABLE _af_research_job_artifacts_new (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        job_id TEXT NOT NULL REFERENCES research_jobs(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        content_text TEXT,
        s3_key TEXT,
        created_by TEXT NOT NULL DEFAULT 'orchestrator',
        created_at INTEGER NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
      INSERT INTO _af_research_job_artifacts_new (id, external_id, job_id, key, kind, content_text, s3_key, created_by, created_at, tenant_id)
      SELECT id, external_id, job_id, key, kind, content_text, s3_key, created_by, created_at, ${tenantExpr} FROM research_job_artifacts;
      DROP TABLE research_job_artifacts;
      ALTER TABLE _af_research_job_artifacts_new RENAME TO research_job_artifacts;
    `);
  }

  tx.sqlite.exec(`
    DROP INDEX IF EXISTS idx_research_job_artifacts_job;
    DROP INDEX IF EXISTS idx_research_job_artifacts_job_key;
    CREATE INDEX IF NOT EXISTS research_job_artifacts_job_id_idx ON research_job_artifacts(job_id);
    CREATE UNIQUE INDEX IF NOT EXISTS research_job_artifacts_job_id_key_key ON research_job_artifacts(job_id, key);
    CREATE UNIQUE INDEX IF NOT EXISTS research_job_artifacts_external_id_key ON research_job_artifacts(external_id);
  `);
}

async function migrateUploadFilesTablePg(tx: TransactionClient): Promise<void> {
  if (tx.backend !== 'postgres') return;
  await tx.client.query(
    'ALTER TABLE upload_files ADD COLUMN IF NOT EXISTS external_id TEXT',
  );
  await tx.client.query(
    `ALTER TABLE upload_files ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default'`,
  );

  const { rows: badIds } = await tx.client.query<{ id: string }>(
    `SELECT id FROM upload_files WHERE id::text !~ $1`,
    [UUID_PG_REGEX],
  );
  if (badIds.length > 0) {
    const { rows: fks } = await tx.client.query<{
      conname: string;
      confdeltype: string;
    }>(
      `SELECT conname, confdeltype FROM pg_constraint
       WHERE contype = 'f' AND conrelid = to_regclass('upload_chunks') AND confrelid = to_regclass('upload_files')`,
    );
    for (const fk of fks) {
      await tx.client.query(
        `ALTER TABLE upload_chunks DROP CONSTRAINT "${fk.conname}"`,
      );
    }
    for (const row of badIds) {
      const newId = crypto.randomUUID();
      await tx.client.query(
        `UPDATE upload_files SET external_id = COALESCE(external_id, id), id = $1 WHERE id = $2`,
        [newId, row.id],
      );
      await tx.client.query(
        `UPDATE upload_chunks SET file_id = $1 WHERE file_id = $2`,
        [newId, row.id],
      );
    }
    for (const fk of fks) {
      const onDelete = fk.confdeltype === 'c' ? ' ON DELETE CASCADE' : '';
      await tx.client.query(
        `ALTER TABLE upload_chunks ADD CONSTRAINT "${fk.conname}" FOREIGN KEY (file_id) REFERENCES upload_files(id)${onDelete}`,
      );
    }
  }

  await normalizeColumns(tx, {
    table: 'upload_files',
    columns: {
      id: { to: 'uuid', default: 'gen_random_uuid()' },
      created_at: { to: 'timestamptz' },
    },
  });

  await tx.client.query('DROP INDEX IF EXISTS idx_upload_files_user_id');
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS upload_files_user_id_idx ON upload_files(user_id)',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS upload_files_external_id_key ON upload_files(external_id)',
  );
}

function migrateUploadFilesTableSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite
    .prepare('PRAGMA table_info(upload_files)')
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('external_id')) {
    tx.sqlite.exec('ALTER TABLE upload_files ADD COLUMN external_id TEXT');
  }

  const chunkCols = tx.sqlite
    .prepare('PRAGMA table_info(upload_chunks)')
    .all() as Array<{ name: string }>;
  const chunkFileCol = chunkCols.some((c) => c.name === 'file_id')
    ? 'file_id'
    : 'fileId';

  const fileRows = tx.sqlite
    .prepare('SELECT id FROM upload_files')
    .all() as Array<{ id: string }>;
  for (const row of fileRows) {
    if (!UUID_RE.test(row.id)) {
      const newId = crypto.randomUUID();
      tx.sqlite
        .prepare(
          'UPDATE upload_files SET external_id = COALESCE(external_id, id), id = ? WHERE id = ?',
        )
        .run(newId, row.id);
      tx.sqlite
        .prepare(`UPDATE upload_chunks SET ${chunkFileCol} = ? WHERE ${chunkFileCol} = ?`)
        .run(newId, row.id);
    }
  }

  const spec: Record<string, { to: 'timestamptz' | 'text'; rename?: string }> = {};
  if (colNames.has('userId')) spec.userId = { to: 'text', rename: 'user_id' };
  if (colNames.has('mimeType')) spec.mimeType = { to: 'text', rename: 'mime_type' };
  if (colNames.has('sizeBytes')) spec.sizeBytes = { to: 'text', rename: 'size_bytes' };
  if (colNames.has('s3Key')) spec.s3Key = { to: 'text', rename: 's3_key' };
  if (colNames.has('localPath')) spec.localPath = { to: 'text', rename: 'local_path' };
  if (colNames.has('embeddingModel')) {
    spec.embeddingModel = { to: 'text', rename: 'embedding_model' };
  }
  if (colNames.has('createdAt')) {
    spec.createdAt = { to: 'timestamptz', rename: 'created_at' };
  } else {
    spec.created_at = { to: 'timestamptz' };
  }
  normalizeColumns(tx, { table: 'upload_files', columns: spec });

  const afterCols = tx.sqlite
    .prepare('PRAGMA table_info(upload_files)')
    .all() as Array<{ name: string }>;
  const hasTenant = afterCols.some((c) => c.name === 'tenant_id');

  if (!hasTenant) {
    tx.sqlite.exec(`
      CREATE TABLE _af_upload_files_new (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        user_id TEXT,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        s3_key TEXT,
        local_path TEXT,
        embedding_model TEXT,
        created_at INTEGER NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
      INSERT INTO _af_upload_files_new (id, external_id, user_id, name, mime_type, size_bytes, s3_key, local_path, embedding_model, created_at, tenant_id)
      SELECT id, external_id, user_id, name, mime_type, size_bytes, s3_key, local_path, embedding_model, created_at, 'default' FROM upload_files;
      DROP TABLE upload_files;
      ALTER TABLE _af_upload_files_new RENAME TO upload_files;
    `);
  }

  tx.sqlite.exec(`
    DROP INDEX IF EXISTS idx_upload_files_user_id;
    CREATE INDEX IF NOT EXISTS upload_files_user_id_idx ON upload_files(user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS upload_files_external_id_key ON upload_files(external_id);
  `);
}

async function migrateResearchCollectionsTablePg(
  tx: TransactionClient,
): Promise<void> {
  if (tx.backend !== 'postgres') return;
  await tx.client.query(
    'ALTER TABLE research_collections ADD COLUMN IF NOT EXISTS external_id TEXT',
  );
  await tx.client.query(
    `ALTER TABLE research_collections ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default'`,
  );

  const { rows: badIds } = await tx.client.query<{ id: string }>(
    `SELECT id FROM research_collections WHERE id::text !~ $1`,
    [UUID_PG_REGEX],
  );
  if (badIds.length > 0) {
    const { rows: fks } = await tx.client.query<{
      conname: string;
      confdeltype: string;
    }>(
      `SELECT conname, confdeltype FROM pg_constraint
       WHERE contype = 'f' AND conrelid = to_regclass('research_documents') AND confrelid = to_regclass('research_collections')`,
    );
    for (const fk of fks) {
      await tx.client.query(
        `ALTER TABLE research_documents DROP CONSTRAINT "${fk.conname}"`,
      );
    }
    for (const row of badIds) {
      const newId = crypto.randomUUID();
      await tx.client.query(
        `UPDATE research_collections SET external_id = COALESCE(external_id, id), id = $1 WHERE id = $2`,
        [newId, row.id],
      );
      await tx.client.query(
        `UPDATE research_documents SET collection_id = $1 WHERE collection_id = $2`,
        [newId, row.id],
      );
      await tx.client.query(
        `UPDATE research_chunks SET collection_id = $1 WHERE collection_id = $2`,
        [newId, row.id],
      );
    }
    for (const fk of fks) {
      const onDelete = fk.confdeltype === 'c' ? ' ON DELETE CASCADE' : '';
      await tx.client.query(
        `ALTER TABLE research_documents ADD CONSTRAINT "${fk.conname}" FOREIGN KEY (collection_id) REFERENCES research_collections(id)${onDelete}`,
      );
    }
  }

  await normalizeColumns(tx, {
    table: 'research_collections',
    columns: {
      id: { to: 'uuid', default: 'gen_random_uuid()' },
      created_at: { to: 'timestamptz' },
      updated_at: { to: 'timestamptz' },
    },
  });

  const { rows: checkRows } = await tx.client.query<{ check_clause: string }>(
    `SELECT pg_get_constraintdef(c.oid) AS check_clause FROM pg_constraint c
     WHERE c.conrelid = to_regclass('research_collections') AND c.contype = 'c'`,
  );
  if (!checkRows.some((r) => /\bvisibility\b/i.test(r.check_clause))) {
    await tx.client.query(
      `ALTER TABLE research_collections ADD CONSTRAINT research_collections_visibility_check CHECK (visibility IN ('private', 'group', 'shared'))`,
    );
  }

  await tx.client.query('DROP INDEX IF EXISTS idx_research_collections_owner');
  await tx.client.query(
    'DROP INDEX IF EXISTS idx_research_collections_tenant_slug',
  );
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS research_collections_owner_user_id_idx ON research_collections(owner_user_id)',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS research_collections_tenant_id_slug_key ON research_collections(tenant_id, slug)',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS research_collections_external_id_key ON research_collections(external_id)',
  );
}

function migrateResearchCollectionsTableSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite
    .prepare('PRAGMA table_info(research_collections)')
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('external_id')) {
    tx.sqlite.exec(
      'ALTER TABLE research_collections ADD COLUMN external_id TEXT',
    );
  }

  const docCols = tx.sqlite
    .prepare('PRAGMA table_info(research_documents)')
    .all() as Array<{ name: string }>;
  const docColField = docCols.some((c) => c.name === 'collection_id')
    ? 'collection_id'
    : 'collectionId';
  const chunkCols = tx.sqlite
    .prepare('PRAGMA table_info(research_chunks)')
    .all() as Array<{ name: string }>;
  const chunkColField = chunkCols.some((c) => c.name === 'collection_id')
    ? 'collection_id'
    : 'collectionId';

  const colRows = tx.sqlite
    .prepare('SELECT id FROM research_collections')
    .all() as Array<{ id: string }>;
  for (const row of colRows) {
    if (!UUID_RE.test(row.id)) {
      const newId = crypto.randomUUID();
      tx.sqlite
        .prepare(
          'UPDATE research_collections SET external_id = COALESCE(external_id, id), id = ? WHERE id = ?',
        )
        .run(newId, row.id);
      tx.sqlite
        .prepare(
          `UPDATE research_documents SET ${docColField} = ? WHERE ${docColField} = ?`,
        )
        .run(newId, row.id);
      tx.sqlite
        .prepare(
          `UPDATE research_chunks SET ${chunkColField} = ? WHERE ${chunkColField} = ?`,
        )
        .run(newId, row.id);
    }
  }

  const spec: Record<string, { to: 'timestamptz' | 'text'; rename?: string }> = {};
  if (colNames.has('ownerUserId')) {
    spec.ownerUserId = { to: 'text', rename: 'owner_user_id' };
  }
  if (colNames.has('allowedGroups')) {
    spec.allowedGroups = { to: 'text', rename: 'allowed_groups' };
  }
  if (colNames.has('createdAt')) {
    spec.createdAt = { to: 'timestamptz', rename: 'created_at' };
  } else {
    spec.created_at = { to: 'timestamptz' };
  }
  if (colNames.has('updatedAt')) {
    spec.updatedAt = { to: 'timestamptz', rename: 'updated_at' };
  } else {
    spec.updated_at = { to: 'timestamptz' };
  }
  normalizeColumns(tx, { table: 'research_collections', columns: spec });

  const sqlRow = tx.sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'research_collections'",
    )
    .get() as { sql?: string } | undefined;
  const hasVisibilityCheck = /\bvisibility\b[^,)]*CHECK\s*\(/i.test(
    sqlRow?.sql ?? '',
  );

  if (!hasVisibilityCheck) {
    tx.sqlite.exec(`
      CREATE TABLE _af_research_collections_new (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        owner_user_id TEXT,
        visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'group', 'shared')),
        allowed_groups TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
      INSERT INTO _af_research_collections_new (id, external_id, slug, name, description, owner_user_id, visibility, allowed_groups, created_at, updated_at, tenant_id)
      SELECT id, external_id, slug, name, description, owner_user_id, visibility, allowed_groups, created_at, updated_at, COALESCE(tenant_id, 'default') FROM research_collections;
      DROP TABLE research_collections;
      ALTER TABLE _af_research_collections_new RENAME TO research_collections;
    `);
  }

  tx.sqlite.exec(`
    DROP INDEX IF EXISTS idx_research_collections_owner;
    DROP INDEX IF EXISTS idx_research_collections_tenant_slug;
    CREATE INDEX IF NOT EXISTS research_collections_owner_user_id_idx ON research_collections(owner_user_id);
    CREATE UNIQUE INDEX IF NOT EXISTS research_collections_tenant_id_slug_key ON research_collections(tenant_id, slug);
    CREATE UNIQUE INDEX IF NOT EXISTS research_collections_external_id_key ON research_collections(external_id);
  `);
}

async function migrateResearchDocumentsTablePg(
  tx: TransactionClient,
): Promise<void> {
  if (tx.backend !== 'postgres') return;
  await tx.client.query(
    'ALTER TABLE research_documents ADD COLUMN IF NOT EXISTS external_id TEXT',
  );
  await tx.client.query(
    `ALTER TABLE research_documents ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default'`,
  );

  const { rows: idemExists } = await tx.client.query<{ exists: string | null }>(
    "SELECT to_regclass('rag_idempotency_keys')::text AS exists",
  );
  const hasIdem = Boolean(idemExists[0]?.exists);

  const { rows: badIds } = await tx.client.query<{ id: string }>(
    `SELECT id FROM research_documents WHERE id::text !~ $1`,
    [UUID_PG_REGEX],
  );
  if (badIds.length > 0) {
    const { rows: fks } = await tx.client.query<{
      conname: string;
      confdeltype: string;
    }>(
      `SELECT conname, confdeltype FROM pg_constraint
       WHERE contype = 'f' AND conrelid = to_regclass('research_chunks') AND confrelid = to_regclass('research_documents')`,
    );
    for (const fk of fks) {
      await tx.client.query(
        `ALTER TABLE research_chunks DROP CONSTRAINT "${fk.conname}"`,
      );
    }
    for (const row of badIds) {
      const newId = crypto.randomUUID();
      await tx.client.query(
        `UPDATE research_documents SET external_id = COALESCE(external_id, id), id = $1 WHERE id = $2`,
        [newId, row.id],
      );
      await tx.client.query(
        `UPDATE research_chunks SET document_id = $1 WHERE document_id = $2`,
        [newId, row.id],
      );
      if (hasIdem) {
        await tx.client.query(
          `UPDATE rag_idempotency_keys SET document_id = $1 WHERE document_id = $2`,
          [newId, row.id],
        );
      }
    }
    for (const fk of fks) {
      const onDelete = fk.confdeltype === 'c' ? ' ON DELETE CASCADE' : '';
      await tx.client.query(
        `ALTER TABLE research_chunks ADD CONSTRAINT "${fk.conname}" FOREIGN KEY (document_id) REFERENCES research_documents(id)${onDelete}`,
      );
    }
  }

  await normalizeColumns(tx, {
    table: 'research_documents',
    columns: {
      id: { to: 'uuid', default: 'gen_random_uuid()' },
      last_crawled_at: { to: 'timestamptz' },
      next_crawl_at: { to: 'timestamptz' },
      created_at: { to: 'timestamptz' },
      updated_at: { to: 'timestamptz' },
    },
  });

  const { rows: checkRows } = await tx.client.query<{ check_clause: string }>(
    `SELECT pg_get_constraintdef(c.oid) AS check_clause FROM pg_constraint c
     WHERE c.conrelid = to_regclass('research_documents') AND c.contype = 'c'`,
  );
  if (!checkRows.some((r) => /\bkind\b/i.test(r.check_clause))) {
    await tx.client.query(
      `ALTER TABLE research_documents ADD CONSTRAINT research_documents_kind_check CHECK (kind IN ('report', 'url', 'file', 'note'))`,
    );
  }
  if (!checkRows.some((r) => /\bcrawl_status\b/i.test(r.check_clause))) {
    await tx.client.query(
      `ALTER TABLE research_documents ADD CONSTRAINT research_documents_crawl_status_check CHECK (crawl_status IN ('idle', 'ok', 'unchanged', 'error'))`,
    );
  }

  await tx.client.query(
    'DROP INDEX IF EXISTS idx_research_documents_collection',
  );
  await tx.client.query(
    'DROP INDEX IF EXISTS idx_research_documents_canonical',
  );
  await tx.client.query(
    'DROP INDEX IF EXISTS idx_research_documents_next_crawl',
  );
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS research_documents_collection_id_idx ON research_documents(collection_id)',
  );
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS research_documents_collection_id_canonical_url_idx ON research_documents(collection_id, canonical_url)',
  );
  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS research_documents_next_crawl_at_idx ON research_documents(next_crawl_at)',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS research_documents_external_id_key ON research_documents(external_id)',
  );
}

function migrateResearchDocumentsTableSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite
    .prepare('PRAGMA table_info(research_documents)')
    .all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('external_id')) {
    tx.sqlite.exec(
      'ALTER TABLE research_documents ADD COLUMN external_id TEXT',
    );
  }

  const chunkCols = tx.sqlite
    .prepare('PRAGMA table_info(research_chunks)')
    .all() as Array<{ name: string }>;
  const chunkDocCol = chunkCols.some((c) => c.name === 'document_id')
    ? 'document_id'
    : 'documentId';
  const hasIdem = Boolean(
    tx.sqlite
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rag_idempotency_keys'",
      )
      .get(),
  );

  const docRows = tx.sqlite
    .prepare('SELECT id FROM research_documents')
    .all() as Array<{ id: string }>;
  for (const row of docRows) {
    if (!UUID_RE.test(row.id)) {
      const newId = crypto.randomUUID();
      tx.sqlite
        .prepare(
          'UPDATE research_documents SET external_id = COALESCE(external_id, id), id = ? WHERE id = ?',
        )
        .run(newId, row.id);
      tx.sqlite
        .prepare(
          `UPDATE research_chunks SET ${chunkDocCol} = ? WHERE ${chunkDocCol} = ?`,
        )
        .run(newId, row.id);
      if (hasIdem) {
        tx.sqlite
          .prepare(
            'UPDATE rag_idempotency_keys SET document_id = ? WHERE document_id = ?',
          )
          .run(newId, row.id);
      }
    }
  }

  const spec: Record<string, { to: 'timestamptz' | 'text'; rename?: string }> = {};
  if (colNames.has('collectionId')) {
    spec.collectionId = { to: 'text', rename: 'collection_id' };
  }
  if (colNames.has('ownerUserId')) {
    spec.ownerUserId = { to: 'text', rename: 'owner_user_id' };
  }
  if (colNames.has('sourceUrl')) {
    spec.sourceUrl = { to: 'text', rename: 'source_url' };
  }
  if (colNames.has('canonicalUrl')) {
    spec.canonicalUrl = { to: 'text', rename: 'canonical_url' };
  }
  if (colNames.has('contentHash')) {
    spec.contentHash = { to: 'text', rename: 'content_hash' };
  }
  if (colNames.has('s3RawKey')) {
    spec.s3RawKey = { to: 'text', rename: 's3_raw_key' };
  }
  if (colNames.has('s3MarkdownKey')) {
    spec.s3MarkdownKey = { to: 'text', rename: 's3_markdown_key' };
  }
  if (colNames.has('mimeType')) {
    spec.mimeType = { to: 'text', rename: 'mime_type' };
  }
  if (colNames.has('embeddingModel')) {
    spec.embeddingModel = { to: 'text', rename: 'embedding_model' };
  }
  if (colNames.has('chunkCount')) {
    spec.chunkCount = { to: 'text', rename: 'chunk_count' };
  }
  if (colNames.has('refreshIntervalHours')) {
    spec.refreshIntervalHours = {
      to: 'text',
      rename: 'refresh_interval_hours',
    };
  }
  if (colNames.has('lastCrawledAt')) {
    spec.lastCrawledAt = { to: 'timestamptz', rename: 'last_crawled_at' };
  } else if (colNames.has('last_crawled_at')) {
    spec.last_crawled_at = { to: 'timestamptz' };
  }
  if (colNames.has('nextCrawlAt')) {
    spec.nextCrawlAt = { to: 'timestamptz', rename: 'next_crawl_at' };
  } else if (colNames.has('next_crawl_at')) {
    spec.next_crawl_at = { to: 'timestamptz' };
  }
  if (colNames.has('crawlStatus')) {
    spec.crawlStatus = { to: 'text', rename: 'crawl_status' };
  }
  if (colNames.has('crawlError')) {
    spec.crawlError = { to: 'text', rename: 'crawl_error' };
  }
  if (colNames.has('createdAt')) {
    spec.createdAt = { to: 'timestamptz', rename: 'created_at' };
  } else {
    spec.created_at = { to: 'timestamptz' };
  }
  if (colNames.has('updatedAt')) {
    spec.updatedAt = { to: 'timestamptz', rename: 'updated_at' };
  } else {
    spec.updated_at = { to: 'timestamptz' };
  }
  normalizeColumns(tx, { table: 'research_documents', columns: spec });

  const afterCols = tx.sqlite
    .prepare('PRAGMA table_info(research_documents)')
    .all() as Array<{ name: string }>;
  const hasTenant = afterCols.some((c) => c.name === 'tenant_id');
  const sqlRow = tx.sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'research_documents'",
    )
    .get() as { sql?: string } | undefined;
  const hasKindCheck = /\bkind\b[^,)]*CHECK\s*\(/i.test(sqlRow?.sql ?? '');
  const hasCrawlCheck = /\bcrawl_status\b[^,)]*CHECK\s*\(/i.test(
    sqlRow?.sql ?? '',
  );
  const existingFks = tx.sqlite
    .prepare('PRAGMA foreign_key_list(research_documents)')
    .all() as Array<{ from: string; table: string }>;
  const hasColFk = existingFks.some(
    (fk) => fk.from === 'collection_id' && fk.table === 'research_collections',
  );

  const orphanCols = (
    tx.sqlite
      .prepare(
        `SELECT count(*) AS n FROM research_documents WHERE collection_id NOT IN (SELECT id FROM research_collections)`,
      )
      .get() as { n: number }
  ).n;
  if (orphanCols > 0) {
    logger.warn(
      `[migrate] research_documents.collection_id has ${orphanCols} orphan row(s); skipping foreign key`,
    );
  }

  if (
    !hasTenant ||
    !hasKindCheck ||
    !hasCrawlCheck ||
    (orphanCols === 0 && !hasColFk)
  ) {
    const tenantExpr = hasTenant ? "COALESCE(tenant_id, 'default')" : "'default'";
    const colFkClause =
      orphanCols === 0
        ? ' REFERENCES research_collections(id) ON DELETE CASCADE'
        : '';
    tx.sqlite.exec(`
      CREATE TABLE _af_research_documents_new (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        collection_id TEXT NOT NULL${colFkClause},
        owner_user_id TEXT,
        kind TEXT NOT NULL DEFAULT 'note' CHECK (kind IN ('report', 'url', 'file', 'note')),
        title TEXT NOT NULL,
        source_url TEXT,
        canonical_url TEXT,
        content_hash TEXT NOT NULL,
        markdown TEXT NOT NULL,
        summary TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        citations TEXT NOT NULL DEFAULT '[]',
        s3_raw_key TEXT,
        s3_markdown_key TEXT,
        mime_type TEXT,
        embedding_model TEXT,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        refresh_interval_hours INTEGER,
        last_crawled_at INTEGER,
        next_crawl_at INTEGER,
        crawl_status TEXT NOT NULL DEFAULT 'idle' CHECK (crawl_status IN ('idle', 'ok', 'unchanged', 'error')),
        crawl_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
      INSERT INTO _af_research_documents_new (id, external_id, collection_id, owner_user_id, kind, title, source_url, canonical_url, content_hash, markdown, summary, tags, citations, s3_raw_key, s3_markdown_key, mime_type, embedding_model, chunk_count, refresh_interval_hours, last_crawled_at, next_crawl_at, crawl_status, crawl_error, created_at, updated_at, tenant_id)
      SELECT id, external_id, collection_id, owner_user_id, kind, title, source_url, canonical_url, content_hash, markdown, summary, tags, citations, s3_raw_key, s3_markdown_key, mime_type, embedding_model, chunk_count, refresh_interval_hours, last_crawled_at, next_crawl_at, crawl_status, crawl_error, created_at, updated_at, ${tenantExpr} FROM research_documents;
      DROP TABLE research_documents;
      ALTER TABLE _af_research_documents_new RENAME TO research_documents;
    `);
  }

  tx.sqlite.exec(`
    DROP INDEX IF EXISTS idx_research_documents_collection;
    DROP INDEX IF EXISTS idx_research_documents_canonical;
    DROP INDEX IF EXISTS idx_research_documents_next_crawl;
    CREATE INDEX IF NOT EXISTS research_documents_collection_id_idx ON research_documents(collection_id);
    CREATE INDEX IF NOT EXISTS research_documents_collection_id_canonical_url_idx ON research_documents(collection_id, canonical_url);
    CREATE INDEX IF NOT EXISTS research_documents_next_crawl_at_idx ON research_documents(next_crawl_at);
    CREATE UNIQUE INDEX IF NOT EXISTS research_documents_external_id_key ON research_documents(external_id);
  `);
}

async function migrateRagIdempotencyKeysTablePg(
  tx: TransactionClient,
): Promise<void> {
  if (tx.backend !== 'postgres') return;
  const { rows: existsRows } = await tx.client.query<{ exists: string | null }>(
    "SELECT to_regclass('rag_idempotency_keys')::text AS exists",
  );
  if (!existsRows[0]?.exists) return;

  const { rows: colRows } = await tx.client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'rag_idempotency_keys'`,
  );
  const colNames = new Set(colRows.map((c) => c.column_name));
  if (!colNames.has('id')) {
    await tx.client.query(
      'ALTER TABLE rag_idempotency_keys ADD COLUMN id UUID NOT NULL DEFAULT gen_random_uuid()',
    );
  }
  const { rows: pkRows } = await tx.client.query(
    `SELECT 1 FROM pg_constraint
     WHERE conrelid = to_regclass('rag_idempotency_keys') AND contype = 'p'`,
  );
  if (pkRows.length === 0) {
    await tx.client.query(
      'ALTER TABLE rag_idempotency_keys ADD PRIMARY KEY (id)',
    );
  }

  const { rows: orphanRows } = await tx.client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM rag_idempotency_keys t
     WHERE t.document_id::text !~ $1
        OR NOT EXISTS (SELECT 1 FROM research_documents d WHERE d.id::text = t.document_id::text)`,
    [UUID_PG_REGEX],
  );
  const orphanDocs = orphanRows[0]?.n ?? 0;
  if (orphanDocs > 0) {
    logger.warn(
      `[migrate] rag_idempotency_keys.document_id has ${orphanDocs} row(s) pointing to no document; skipping foreign key`,
    );
  }

  await normalizeColumns(tx, {
    table: 'rag_idempotency_keys',
    columns: {
      id: { to: 'uuid', default: 'gen_random_uuid()' },
      created_at: { to: 'timestamptz' },
      ...(orphanDocs === 0 ? { document_id: { to: 'uuid' } } : {}),
    },
  });

  if (orphanDocs === 0) {
    const { rows: fkExists } = await tx.client.query(
      `SELECT 1 FROM pg_constraint
       WHERE contype = 'f' AND conrelid = to_regclass('rag_idempotency_keys') AND confrelid = to_regclass('research_documents')`,
    );
    if (fkExists.length === 0) {
      await tx.client.query(
        `ALTER TABLE rag_idempotency_keys ADD CONSTRAINT rag_idempotency_keys_document_id_fkey FOREIGN KEY (document_id) REFERENCES research_documents(id) ON DELETE CASCADE`,
      );
    }
  }

  await tx.client.query(
    'DROP INDEX IF EXISTS idx_rag_idempotency_keys_unique',
  );
  await tx.client.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS rag_idempotency_keys_tenant_id_actor_key_idempotency_key_key ON rag_idempotency_keys(tenant_id, actor_key, idempotency_key)',
  );
}

function migrateRagIdempotencyKeysTableSqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const exists = tx.sqlite
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'rag_idempotency_keys'",
    )
    .get();
  if (!exists) return;

  normalizeColumns(tx, {
    table: 'rag_idempotency_keys',
    columns: {
      created_at: { to: 'timestamptz' },
    },
  });

  const cols = tx.sqlite
    .prepare('PRAGMA table_info(rag_idempotency_keys)')
    .all() as Array<{ name: string; pk: number }>;
  const hasPkId = cols.some((c) => c.name === 'id' && c.pk > 0);
  const existingFks = tx.sqlite
    .prepare('PRAGMA foreign_key_list(rag_idempotency_keys)')
    .all() as Array<{ from: string; table: string }>;
  const hasDocFk = existingFks.some(
    (fk) => fk.from === 'document_id' && fk.table === 'research_documents',
  );
  const orphanDocs = (
    tx.sqlite
      .prepare(
        `SELECT count(*) AS n FROM rag_idempotency_keys WHERE document_id NOT IN (SELECT id FROM research_documents)`,
      )
      .get() as { n: number }
  ).n;
  if (orphanDocs > 0) {
    logger.warn(
      `[migrate] rag_idempotency_keys.document_id has ${orphanDocs} row(s) pointing to no document; skipping foreign key`,
    );
  }

  if (!hasPkId || (orphanDocs === 0 && !hasDocFk)) {
    const docFkClause =
      orphanDocs === 0
        ? ' REFERENCES research_documents(id) ON DELETE CASCADE'
        : '';
    const existingRows = tx.sqlite
      .prepare(
        'SELECT tenant_id, actor_key, idempotency_key, document_id, created_at FROM rag_idempotency_keys',
      )
      .all() as Array<{
      tenant_id: string;
      actor_key: string;
      idempotency_key: string;
      document_id: string;
      created_at: number;
    }>;
    tx.sqlite.exec(`
      CREATE TABLE _af_rag_idempotency_keys_new (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        actor_key TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        document_id TEXT NOT NULL${docFkClause},
        created_at INTEGER NOT NULL
      );
    `);
    const ins = tx.sqlite.prepare(
      'INSERT INTO _af_rag_idempotency_keys_new (id, tenant_id, actor_key, idempotency_key, document_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (const r of existingRows) {
      ins.run(
        crypto.randomUUID(),
        r.tenant_id,
        r.actor_key,
        r.idempotency_key,
        r.document_id,
        r.created_at,
      );
    }
    tx.sqlite.exec(`
      DROP TABLE rag_idempotency_keys;
      ALTER TABLE _af_rag_idempotency_keys_new RENAME TO rag_idempotency_keys;
    `);
  }

  tx.sqlite.exec(`
    DROP INDEX IF EXISTS idx_rag_idempotency_keys_unique;
    CREATE UNIQUE INDEX IF NOT EXISTS rag_idempotency_keys_tenant_id_actor_key_idempotency_key_key ON rag_idempotency_keys(tenant_id, actor_key, idempotency_key);
  `);
}

async function migrateResearchJobsOption2Pg(
  tx: TransactionClient,
): Promise<void> {
  if (tx.backend !== 'postgres') return;

  const { rows: colRows } = await tx.client.query<{
    column_name: string;
    udt_name: string;
  }>(
    `SELECT a.attname AS column_name, t.typname::text AS udt_name
     FROM pg_attribute a
     JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = to_regclass('research_jobs')
       AND a.attnum > 0
       AND NOT a.attisdropped`,
  );
  const colType = new Map(colRows.map((c) => [c.column_name, c.udt_name]));

  if (!colType.has('created_by')) {
    await tx.client.query(
      'ALTER TABLE research_jobs ADD COLUMN created_by TEXT',
    );
    await tx.client.query(
      `UPDATE research_jobs SET created_by = COALESCE(user_id::text, '') WHERE created_by IS NULL`,
    );
    await tx.client.query(
      `ALTER TABLE research_jobs ALTER COLUMN created_by SET DEFAULT ''`,
    );
    await tx.client.query(
      'ALTER TABLE research_jobs ALTER COLUMN created_by SET NOT NULL',
    );
  }

  await tx.client.query(
    'ALTER TABLE research_jobs ALTER COLUMN chat_id DROP NOT NULL',
  );
  await tx.client.query(
    'ALTER TABLE research_jobs ALTER COLUMN message_id DROP NOT NULL',
  );

  const { rows: regRows } = await tx.client.query<{
    has_chats: boolean;
    has_messages: boolean;
    has_users: boolean;
  }>(
    `SELECT
       to_regclass('chats') IS NOT NULL AS has_chats,
       to_regclass('messages') IS NOT NULL AS has_messages,
       to_regclass('users') IS NOT NULL AS has_users`,
  );
  const { has_chats, has_messages, has_users } = regRows[0] ?? {
    has_chats: false,
    has_messages: false,
    has_users: false,
  };

  if (colType.get('chat_id') !== 'uuid') {
    if (has_chats) {
      await tx.client.query(
        `UPDATE research_jobs r
         SET chat_id = c.id::text
         FROM chats c
         WHERE r.chat_id IS NOT NULL
           AND c.external_id IS NOT NULL
           AND r.chat_id = c.external_id
           AND r.chat_id NOT IN (SELECT id::text FROM chats)`,
      );
      await tx.client.query(
        `UPDATE research_jobs
         SET chat_id = NULL
         WHERE chat_id IS NOT NULL
           AND chat_id NOT IN (SELECT id::text FROM chats)`,
      );
    } else {
      await tx.client.query('UPDATE research_jobs SET chat_id = NULL');
    }
    await tx.client.query(
      'ALTER TABLE research_jobs ALTER COLUMN chat_id TYPE uuid USING chat_id::uuid',
    );
  }

  if (colType.get('message_id') !== 'uuid') {
    if (has_messages) {
      await tx.client.query(
        `UPDATE research_jobs r
         SET message_id = (
           SELECT m.id::text
           FROM messages m
           WHERE m.external_id = r.message_id
             AND (r.chat_id IS NULL OR m.chat_id = r.chat_id)
           LIMIT 1
         )
         WHERE r.message_id IS NOT NULL
           AND r.message_id NOT IN (SELECT id::text FROM messages)
           AND EXISTS (
             SELECT 1
             FROM messages m
             WHERE m.external_id = r.message_id
               AND (r.chat_id IS NULL OR m.chat_id = r.chat_id)
           )`,
      );
      await tx.client.query(
        `UPDATE research_jobs
         SET message_id = NULL
         WHERE message_id IS NOT NULL
           AND message_id NOT IN (SELECT id::text FROM messages)`,
      );
    } else {
      await tx.client.query('UPDATE research_jobs SET message_id = NULL');
    }
    await tx.client.query(
      'ALTER TABLE research_jobs ALTER COLUMN message_id TYPE uuid USING message_id::uuid',
    );
  }

  if (colType.get('user_id') !== 'uuid') {
    if (has_users) {
      await tx.client.query(
        `UPDATE research_jobs
         SET user_id = NULL
         WHERE user_id IS NOT NULL
           AND user_id NOT IN (SELECT id::text FROM users)`,
      );
    } else {
      await tx.client.query('UPDATE research_jobs SET user_id = NULL');
    }
    await tx.client.query(
      'ALTER TABLE research_jobs ALTER COLUMN user_id TYPE uuid USING user_id::uuid',
    );
  }

  const { rows: fkRows } = await tx.client.query<{ col: string }>(
    `SELECT a.attname AS col
     FROM pg_constraint c
     JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.conrelid = to_regclass('research_jobs')
       AND c.contype = 'f'`,
  );
  const existingFks = new Set(fkRows.map((r) => r.col));

  if (has_chats && !existingFks.has('chat_id')) {
    await tx.client.query(
      `ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_chat_id_fkey FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE SET NULL`,
    );
  }
  if (has_messages && !existingFks.has('message_id')) {
    await tx.client.query(
      `ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_message_id_fkey FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE SET NULL`,
    );
  }
  if (has_users && !existingFks.has('user_id')) {
    await tx.client.query(
      `ALTER TABLE research_jobs ADD CONSTRAINT research_jobs_user_id_fkey FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL`,
    );
  }

  await tx.client.query(
    'CREATE INDEX IF NOT EXISTS research_jobs_created_by_idx ON research_jobs(created_by)',
  );
}

function migrateResearchJobsOption2Sqlite(tx: TransactionClient): void {
  if (tx.backend !== 'sqlite') return;
  const cols = tx.sqlite
    .prepare('PRAGMA table_info(research_jobs)')
    .all() as Array<{ name: string; notnull: number }>;
  const colByName = new Map(cols.map((c) => [c.name, c]));
  const fks = tx.sqlite
    .prepare('PRAGMA foreign_key_list(research_jobs)')
    .all() as Array<{ from: string; table: string }>;

  const hasCreatedBy = colByName.has('created_by');
  const chatNullable = colByName.get('chat_id')?.notnull === 0;
  const msgNullable = colByName.get('message_id')?.notnull === 0;
  const hasChatFk = fks.some(
    (fk) => fk.from === 'chat_id' && fk.table === 'chats',
  );
  const hasMsgFk = fks.some(
    (fk) => fk.from === 'message_id' && fk.table === 'messages',
  );
  const hasUserFk = fks.some(
    (fk) => fk.from === 'user_id' && fk.table === 'users',
  );

  if (
    !hasCreatedBy ||
    !chatNullable ||
    !msgNullable ||
    !hasChatFk ||
    !hasMsgFk ||
    !hasUserFk
  ) {
    const hasTable = (name: string) =>
      Boolean(
        tx.sqlite
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
          )
          .get(name),
      );
    const hasChats = hasTable('chats');
    const hasMessages = hasTable('messages');
    const hasUsers = hasTable('users');

    const createdByExpr = hasCreatedBy
      ? "COALESCE(created_by, user_id, '')"
      : "COALESCE(user_id, '')";
    const chatExpr = hasChats
      ? `CASE
           WHEN chat_id IN (SELECT id FROM chats) THEN chat_id
           WHEN chat_id IN (SELECT external_id FROM chats WHERE external_id IS NOT NULL)
             THEN (SELECT id FROM chats WHERE external_id = research_jobs.chat_id LIMIT 1)
           ELSE NULL
         END`
      : 'NULL';
    const msgExpr = hasMessages
      ? `CASE
           WHEN message_id IN (SELECT id FROM messages) THEN message_id
           WHEN message_id IN (SELECT external_id FROM messages)
             THEN (SELECT id FROM messages WHERE external_id = research_jobs.message_id LIMIT 1)
           ELSE NULL
         END`
      : 'NULL';
    const userExpr = hasUsers
      ? `CASE WHEN user_id IN (SELECT id FROM users) THEN user_id ELSE NULL END`
      : 'NULL';

    tx.sqlite.exec(`
      CREATE TABLE _af_research_jobs_new (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        chat_id TEXT REFERENCES chats(id) ON DELETE SET NULL,
        message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_by TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'planning', 'awaiting_approval', 'running', 'verifying', 'synthesizing', 'completed', 'failed', 'cancelled')),
        effort TEXT NOT NULL DEFAULT 'deep',
        query TEXT NOT NULL,
        config TEXT NOT NULL DEFAULT '{}',
        plan TEXT,
        source_registry TEXT NOT NULL DEFAULT '[]',
        agentic_digest TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
      INSERT INTO _af_research_jobs_new (id, external_id, chat_id, message_id, user_id, created_by, status, effort, query, config, plan, source_registry, agentic_digest, error, created_at, updated_at, completed_at, tenant_id)
      SELECT id, external_id, ${chatExpr}, ${msgExpr}, ${userExpr}, ${createdByExpr}, status, effort, query, COALESCE(config, '{}'), plan, COALESCE(source_registry, '[]'), agentic_digest, error, created_at, updated_at, completed_at, COALESCE(tenant_id, 'default') FROM research_jobs;
      DROP TABLE research_jobs;
      ALTER TABLE _af_research_jobs_new RENAME TO research_jobs;
    `);
  }

  tx.sqlite.exec(`
    CREATE INDEX IF NOT EXISTS research_jobs_chat_id_idx ON research_jobs(chat_id);
    CREATE INDEX IF NOT EXISTS research_jobs_user_id_idx ON research_jobs(user_id);
    CREATE INDEX IF NOT EXISTS research_jobs_created_by_idx ON research_jobs(created_by);
    CREATE INDEX IF NOT EXISTS research_jobs_status_idx ON research_jobs(status);
    CREATE UNIQUE INDEX IF NOT EXISTS research_jobs_external_id_key ON research_jobs(external_id);
  `);
}

const MCP_SCOPES = new Set(['global_required', 'global_optional', 'user']);

/** `ids` with old server ids replaced by their UUID; ids of no server are dropped. */
function currentServerIds(ids: unknown, known: Map<string, string>): string[] {
  if (!Array.isArray(ids)) return [];
  const found = ids.map((id) => known.get(String(id))).filter((id): id is string => !!id);
  return [...new Set(found)];
}

/** `choices` keyed by UUID. A choice under the old id is the one the service read. */
function currentChoices(
  choices: Record<string, unknown>,
  known: Map<string, string>,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  const oldLast = Object.entries(choices).sort(
    ([a], [b]) => Number(known.get(a) !== a) - Number(known.get(b) !== b),
  );
  for (const [key, value] of oldLast) {
    const id = known.get(key);
    if (id) next[id] = value;
  }
  return next;
}

/**
 * Prepares af-rsch's own `mcp_client_servers` for core's migration, which
 * brings it to core's table. Saved server ids become UUIDs, and the old table
 * stays as `mcp_client_servers_before_core`.
 */
function prepareMcpServersForCore(tx: TransactionClient): void | Promise<void> {
  const parse = (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  };
  function* steps(): Generator<[string, unknown[]?], void, Record<string, unknown>[]> {
    const columns = yield [
      tx.backend === 'postgres'
        ? `SELECT column_name AS name FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = 'mcp_client_servers'`
        : `SELECT name FROM pragma_table_info('mcp_client_servers')`,
    ];
    if (!columns.some((column) => column.name === 'auth_header_enc')) return;

    const servers = yield ['SELECT id, external_id, scope, timeout_ms FROM mcp_client_servers'];
    if (servers.length > 0) {
      yield ['CREATE TABLE mcp_client_servers_before_core AS SELECT * FROM mcp_client_servers'];
    }
    const known = new Map<string, string>();
    for (const server of servers) {
      known.set(String(server.id), String(server.id));
      if (server.external_id) known.set(String(server.external_id), String(server.id));
      // Earlier starts wrote a SQLite timeout as that many ms after 1970.
      if (typeof server.timeout_ms === 'string' && server.timeout_ms.startsWith('1970-')) {
        yield [
          'UPDATE mcp_client_servers SET timeout_ms = $1 WHERE id = $2',
          [Date.parse(server.timeout_ms), server.id],
        ];
      }
      if (!MCP_SCOPES.has(String(server.scope))) {
        yield [
          "UPDATE mcp_client_servers SET scope = 'global_optional' WHERE id = $1",
          [server.id],
        ];
      }
    }

    for (const chat of yield ['SELECT id, mcp_server_ids FROM chats']) {
      const ids = parse(chat.mcp_server_ids);
      if (!Array.isArray(ids) || ids.length === 0) continue;
      const next = JSON.stringify(currentServerIds(ids, known));
      if (next !== JSON.stringify(ids)) {
        yield ['UPDATE chats SET mcp_server_ids = $1 WHERE id = $2', [next, chat.id]];
      }
    }

    for (const user of yield ['SELECT id, preferences FROM users']) {
      const preferences = parse(user.preferences) as Record<string, unknown> | null;
      const choices = preferences?.mcpDefaultServerIds;
      if (!choices || typeof choices !== 'object' || Array.isArray(choices)) continue;
      preferences.mcpDefaultServerIds = currentChoices(
        choices as Record<string, unknown>,
        known,
      );
      yield [
        'UPDATE users SET preferences = $1 WHERE id = $2',
        [JSON.stringify(preferences), user.id],
      ];
    }

    // The names by which core knows a table that is still to convert.
    yield ['ALTER TABLE mcp_client_servers RENAME COLUMN is_enabled TO enabled'];
    yield ['ALTER TABLE mcp_client_servers RENAME COLUMN is_default_enabled TO default_enabled'];
  }

  const script = steps();
  if (tx.backend === 'postgres') {
    return (async () => {
      let step = script.next();
      while (!step.done) {
        const [sql, values = []] = step.value;
        step = script.next((await tx.client.query(sql, values)).rows);
      }
    })();
  }
  let step = script.next();
  while (!step.done) {
    const [sql, values = []] = step.value;
    const statement = tx.sqlite.prepare(sql.replace(/\$\d+/g, '?'));
    let found: Record<string, unknown>[] = [];
    if (statement.reader) found = statement.all(...values) as Record<string, unknown>[];
    else statement.run(...values);
    step = script.next(found);
  }
}

/** The choices now stand in `mcp_client_server_choices` alone. */
function dropMcpChoicePreference(tx: TransactionClient): void | Promise<void> {
  if (tx.backend === 'postgres') {
    return tx.client
      .query(
        "UPDATE users SET preferences = preferences - 'mcpDefaultServerIds' WHERE preferences ? 'mcpDefaultServerIds'",
      )
      .then(() => undefined);
  }
  tx.sqlite.exec(
    `UPDATE users SET preferences = json_remove(preferences, '$.mcpDefaultServerIds')
     WHERE json_valid(preferences) AND json_type(preferences, '$.mcpDefaultServerIds') IS NOT NULL`,
  );
}

const CURRENT_API_KEY_RIGHTS = new Set<string>([
  'rsch:search:read',
  'rsch:research:run',
  'rsch:rag:read',
  'rsch:rag:write',
  'rsch:config:write',
  'rsch:admin',
]);

const EXACT_FIT_GROUPS: ReadonlyArray<{
  required: readonly string[];
  target: string;
}> = [
  {
    required: ['search', 'scrape', 'openai', 'a2a', 'agui'],
    target: 'rsch:research:run',
  },
  {
    required: ['search', 'scrape'],
    target: 'rsch:search:read',
  },
  {
    required: ['rag:read', 'rag:write'],
    target: 'rsch:rag:write',
  },
  {
    required: ['rag:read'],
    target: 'rsch:rag:read',
  },
];

function parseApiKeyScopes(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((s) => String(s).trim()).filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return [];
}

function isTimestampExpired(value: unknown, nowMs: number): boolean {
  if (value === null || value === undefined) return false;
  if (value instanceof Date) return value.getTime() <= nowMs;
  if (typeof value === 'number') return value <= nowMs;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return !Number.isNaN(parsed) && parsed <= nowMs;
  }
  return false;
}

function decomposeApiKeyScopes(rawScopes: readonly string[]): {
  mapped: string[];
  remainder: string[];
} {
  const unique = Array.from(new Set(rawScopes));
  if (unique.includes('admin')) {
    return { mapped: ['rsch:admin'], remainder: [] };
  }

  const result = new Set<string>();
  const remaining = new Set<string>();
  for (const s of unique) {
    if (CURRENT_API_KEY_RIGHTS.has(s)) result.add(s);
    else remaining.add(s);
  }

  for (const group of EXACT_FIT_GROUPS) {
    if (group.required.every((r) => remaining.has(r))) {
      for (const r of group.required) remaining.delete(r);
      result.add(group.target);
    }
  }

  return { mapped: [...result], remainder: [...remaining] };
}

function planApiKeyRightsMigration(
  rows: ReadonlyArray<{
    id: string;
    name: string;
    scopes: string[];
    isInactive: boolean;
  }>,
): {
  updates: Array<{ id: string; scopes: string[] }>;
  droppedInactive: Array<{ id: string; name: string; dropped: string[] }>;
} {
  const invalidActive: Array<{ id: string; name: string; scopes: string[] }> = [];
  const updates: Array<{ id: string; scopes: string[] }> = [];
  const droppedInactive: Array<{ id: string; name: string; dropped: string[] }> = [];

  for (const row of rows) {
    const { mapped, remainder } = decomposeApiKeyScopes(row.scopes);
    if (remainder.length > 0) {
      if (!row.isInactive) {
        invalidActive.push({ id: row.id, name: row.name, scopes: row.scopes });
        continue;
      }
      droppedInactive.push({ id: row.id, name: row.name, dropped: remainder });
    }
    if (
      mapped.length !== row.scopes.length ||
      mapped.some((s, idx) => s !== row.scopes[idx])
    ) {
      updates.push({ id: row.id, scopes: mapped });
    }
  }

  if (invalidActive.length > 0) {
    const details = invalidActive
      .map(
        (k) =>
          `id=${k.id} name=${JSON.stringify(k.name)} rights=[${k.scopes.join(', ')}]`,
      )
      .join('; ');
    throw new Error(
      `Cannot migrate active API keys with unmappable rights (${details}). Revoke it or give it other rights, then start again.`,
    );
  }

  return { updates, droppedInactive };
}

function logDroppedInactiveKeys(
  droppedInactive: ReadonlyArray<{ id: string; name: string; dropped: string[] }>,
): void {
  for (const d of droppedInactive) {
    logger.warn(
      'Dropped unmappable rights from revoked or expired API key during migration',
      { id: d.id, name: d.name, dropped: d.dropped },
    );
  }
}

/**
 * Migrates stored API keys from legacy scope names to the 6 canonical `rsch:*` rights.
 * Active keys with any unmappable remainder abort the migration before any write.
 * Revoked or expired keys keep only exact-fit rights and log dropped remainders once.
 * Returns void synchronously on SQLite (required by better-sqlite3 transactions).
 */
function migrateApiKeyRights(tx: TransactionClient): void | Promise<void> {
  const nowMs = Date.now();

  if (tx.backend === 'postgres') {
    return tx.client
      .query<{
        id: string;
        name: string;
        scopes: unknown;
        revoked_at: unknown;
        expires_at: unknown;
      }>('SELECT id::text AS id, name, scopes, revoked_at, expires_at FROM api_keys')
      .then(async (res) => {
        const rows = res.rows.map((r) => ({
          id: r.id,
          name: r.name,
          scopes: parseApiKeyScopes(r.scopes),
          isInactive:
            r.revoked_at != null || isTimestampExpired(r.expires_at, nowMs),
        }));
        const { updates, droppedInactive } = planApiKeyRightsMigration(rows);
        for (const u of updates) {
          await tx.client.query(
            'UPDATE api_keys SET scopes = $1::jsonb, updated_at = $2 WHERE id = $3::uuid',
            [JSON.stringify(u.scopes), new Date(nowMs), u.id],
          );
        }
        logDroppedInactiveKeys(droppedInactive);
      });
  }

  const sqliteRows = tx.sqlite
    .prepare<[], {
      id: string;
      name: string;
      scopes: unknown;
      revoked_at: unknown;
      expires_at: unknown;
    }>('SELECT id, name, scopes, revoked_at, expires_at FROM api_keys')
    .all();
  const rows = sqliteRows.map((r) => ({
    id: r.id,
    name: r.name,
    scopes: parseApiKeyScopes(r.scopes),
    isInactive: r.revoked_at != null || isTimestampExpired(r.expires_at, nowMs),
  }));
  const { updates, droppedInactive } = planApiKeyRightsMigration(rows);
  const updateStmt = tx.sqlite.prepare(
    'UPDATE api_keys SET scopes = ?, updated_at = ? WHERE id = ?',
  );
  for (const u of updates) {
    updateStmt.run(JSON.stringify(u.scopes), nowMs, u.id);
  }
  logDroppedInactiveKeys(droppedInactive);
}

/** Unwraps a `StepUnavailable` directly or from an error's `cause` chain. */
function unwrapStepUnavailable(err: unknown): StepUnavailable | null {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur != null && typeof cur === 'object' && !seen.has(cur)) {
    if (cur instanceof StepUnavailable) return cur;
    seen.add(cur);
    cur = 'cause' in cur ? (cur as { cause?: unknown }).cause : undefined;
  }
  return null;
}

/** Runs `steps` under one lock; an unavailable optional step is left out and stays open. */
export async function runSteps(client: DbClient, steps: Migration[]): Promise<void> {
  let migrations = steps;
  for (;;) {
    try {
      await runAdvisoryMigrations(client, { lockKey: 'af_rsch_core_migrations', migrations });
      return;
    } catch (err) {
      const unavailable = unwrapStepUnavailable(err);
      if (!unavailable) throw err;
      if (unavailable.warning) {
        logger.warn(unavailable.warning, errorFields(unavailable.reason));
      }
      migrations = migrations.filter((m) => m.id !== unavailable.stepId);
    }
  }
}

export async function runMigrations(): Promise<void> {
  await connectDb();
  if (!migrationsPromise) {
    migrationsPromise = (async () => {
      const client = getCoreDbClient();
      if (client.backend === 'sqlite') moveLegacyLedger(client.sqlite);
      await runSteps(client, [
        ...(client.backend === 'postgres' ? postgresSteps() : sqliteSteps()),
        {
          id: 'af_rsch_0001_app_config_to_core',
          pg: [],
          sqlite: [],
          run: convertOwnAppConfig,
        },
        {
          id: 'af_rsch_0004_users_to_core',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: convertOwnUsers,
        },
        {
          id: 'af_rsch_0005_api_keys_to_core',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: convertOwnApiKeys,
        },
        {
          id: 'af_rsch_0002_audit_logs_to_core',
          pg: [],
          sqlite: [],
          run: convertOwnAuditLogs,
        },
        {
          id: 'af_rsch_0003_user_sessions_to_core',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: convertOwnUserSessions,
        },
        ...coreMigrations,
        {
          id: 'af_rsch_0007_model_role_names',
          pg: [],
          sqlite: [],
          run: migrateSavedModelRoles,
        },
        {
          id: 'af_rsch_0006_normalize_text_dates',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: normalizeTextDateColumns,
        },
        {
          id: 'af_rsch_0007_chats_rules',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateChatsTablePg(tx)
              : migrateChatsTableSqlite(tx),
        },
        {
          id: 'af_rsch_0008_mcp_client_servers_rules',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateMcpClientServersTablePg(tx)
              : migrateMcpClientServersTableSqlite(tx),
        },
        {
          id: 'af_rsch_0009_messages_rules',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateMessagesTablePg(tx)
              : migrateMessagesTableSqlite(tx),
        },
        {
          id: 'af_rsch_0010_research_jobs_rules',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateResearchJobsTablePg(tx)
              : migrateResearchJobsTableSqlite(tx),
        },
        {
          id: 'af_rsch_0011_research_job_subagents_rules',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateResearchJobSubagentsTablePg(tx)
              : migrateResearchJobSubagentsTableSqlite(tx),
        },
        {
          id: 'af_rsch_0012_research_job_artifacts_rules',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateResearchJobArtifactsTablePg(tx)
              : migrateResearchJobArtifactsTableSqlite(tx),
        },
        {
          id: 'af_rsch_0013_upload_files_rules',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateUploadFilesTablePg(tx)
              : migrateUploadFilesTableSqlite(tx),
        },
        {
          id: 'af_rsch_0014_research_collections_rules',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateResearchCollectionsTablePg(tx)
              : migrateResearchCollectionsTableSqlite(tx),
        },
        {
          id: 'af_rsch_0015_research_documents_rules',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateResearchDocumentsTablePg(tx)
              : migrateResearchDocumentsTableSqlite(tx),
        },
        {
          id: 'af_rsch_0016_rag_idempotency_keys_rules',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateRagIdempotencyKeysTablePg(tx)
              : migrateRagIdempotencyKeysTableSqlite(tx),
        },
        {
          id: 'af_rsch_0017_research_jobs_option2',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateResearchJobsOption2Pg(tx)
              : migrateResearchJobsOption2Sqlite(tx),
        },
        {
          id: 'af_rsch_0018_mcp_servers_for_core',
          pg: [],
          sqlite: [],
          sqliteForeignKeysOff: true,
          run: prepareMcpServersForCore,
        },
        // Core checks every open step before the first one runs, when the table
        // is not yet prepared; its `run` checks the values again.
        ...mcpServersMigrations.map((migration) => ({ ...migration, check: undefined })),
        {
          id: 'af_rsch_0019_mcp_choices_only',
          pg: [],
          sqlite: [],
          run: dropMcpChoicePreference,
        },
        {
          id: 'af_rsch_0020_api_key_rights',
          pg: [],
          sqlite: [],
          run: migrateApiKeyRights,
        },
        {
          id: 'af_rsch_0021_chats_owner_subject',
          pg: [],
          sqlite: [],
          run: (tx) =>
            tx.backend === 'postgres'
              ? migrateChatsOwnerSubjectPg(tx)
              : migrateChatsOwnerSubjectSqlite(tx),
        },
        // The expressions of the owner filter in `dbRepo.chatScope`.
        {
          id: 'af_rsch_0022_chats_owner_idx',
          pg: [
            'CREATE INDEX IF NOT EXISTS chats_owner_idx ON chats ((coalesce(owner_subject, user_id::text)))',
          ],
          sqlite: [
            'CREATE INDEX IF NOT EXISTS chats_owner_idx ON chats (coalesce(owner_subject, user_id))',
          ],
        },
        createStep(
          'users_issuer_sub_idx',
          'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_issuer_sub ON users(issuer, oidc_subject);',
        ),
      ]);
      await dropExpiredRagIdempotencyKeys(client);
      await migrateLegacyLocalAdminOwnership();
    })().catch((err) => {
      migrationsPromise = null;
      throw err;
    });
  }
  return migrationsPromise;
}

export function resetMigrationsState() {
  migrationsPromise = null;
}

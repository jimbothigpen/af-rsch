import crypto from 'node:crypto';
import type BetterSqlite3 from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import {
  convertTable,
  coreMigrations,
  isoTextToTimestamp,
  normalizeColumns,
  runAdvisoryMigrations,
  toJsonText,
  type DbClient,
  type Migration,
  type TransactionClient,
} from '@agent-fabric/core/db';
import { getEnvInt, getEnvOrFile } from '../config/env';
import { connectDb, getCoreDbClient, getDbBackend, getPgPool, getSqliteInstance } from './client';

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
    ...sql.matchAll(/CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS\s+(\w+)/g),
  ].map((match) => match[1]);
  return step(
    id,
    (tx) =>
      tx.backend === 'postgres'
        ? Promise.all(names.map((n) => hasRelation(tx, n))).then((found) => found.every(Boolean))
        : names.every((n) => hasRelation(tx, n)),
    (tx) => execSql(tx, sql),
  );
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

    messages.forEach((msg: any) => {
      while (typeof msg.metadata === 'string') {
        msg.metadata = JSON.parse(msg.metadata || '{}');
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

    chats.forEach((chat: any) => {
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
      sources?: any[];
      response?: string;
      query?: string;
      messageId?: string;
      chatId?: string;
      createdAt?: string;
    } = {};
    let lastCompleted = true;

    messages.forEach((msg: any) => {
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

        currentMessageData.sources = sources;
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

  db.prepare('INSERT OR IGNORE INTO drizzle_migrations (name) VALUES (?)').run(
    migrationName,
  );
}

function sqlFileSteps(): Migration[] {
  const dataDir = process.env.DATA_DIR || process.cwd();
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
        (tx) =>
          tx.backend === 'sqlite' &&
          Boolean(
            tx.sqlite
              .prepare('SELECT 1 FROM drizzle_migrations WHERE name = ?')
              .get(migrationName),
          ),
        (tx) => {
          if (tx.backend !== 'sqlite') return;
          try {
            applySqlFile(tx.sqlite, path.join(migrationsFolder, file), migrationName);
            console.log(`Applied migration: ${file}`);
          } catch (err) {
            console.error(`Failed to apply migration ${file}:`, err);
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
    return cols.length === 1 && cols[0].name === 'slug';
  });
}

function sqliteSteps(): Migration[] {
  return [
    createStep('drizzle_ledger', `
    CREATE TABLE IF NOT EXISTS drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      run_on DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `),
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
    columnStep('messages', 'agenticDigest', 'ALTER TABLE messages ADD COLUMN agenticDigest TEXT;'),
    columnStep('research_jobs', 'agenticDigest', 'ALTER TABLE research_jobs ADD COLUMN agenticDigest TEXT;'),
    columnStep('chats', 'userId', 'ALTER TABLE chats ADD COLUMN userId TEXT;'),
    columnStep('chats', 'mcpServerIds', "ALTER TABLE chats ADD COLUMN mcpServerIds TEXT DEFAULT '[]';"),
    columnStep(
      'mcp_client_servers',
      'scope',
      "ALTER TABLE mcp_client_servers ADD COLUMN scope TEXT NOT NULL DEFAULT 'global_optional';",
    ),
    columnStep('mcp_client_servers', 'ownerUserId', 'ALTER TABLE mcp_client_servers ADD COLUMN ownerUserId TEXT;'),
    columnStep(
      'mcp_client_servers',
      'defaultEnabled',
      'ALTER TABLE mcp_client_servers ADD COLUMN defaultEnabled INTEGER NOT NULL DEFAULT 0;',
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
    createStep('indexes', `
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
  `),
  ];
}

/**
 * An optional step that could not run. It is not recorded, so a later start
 * tries it again (the extension may have been installed by then).
 */
class StepUnavailable extends Error {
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
        tsv TSVECTOR GENERATED ALWAYS AS (
          to_tsvector('english', coalesce(heading_path, '') || ' ' || content)
        ) STORED,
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
      CREATE INDEX IF NOT EXISTS idx_research_chunks_tsv ON research_chunks USING GIN (tsv);
      CREATE INDEX IF NOT EXISTS idx_research_jobs_chat ON research_jobs(chat_id);
      CREATE INDEX IF NOT EXISTS idx_research_jobs_user ON research_jobs(user_id);
      CREATE INDEX IF NOT EXISTS idx_research_jobs_status ON research_jobs(status);
      CREATE INDEX IF NOT EXISTS idx_research_job_subagents_job ON research_job_subagents(job_id);
      CREATE INDEX IF NOT EXISTS idx_research_job_artifacts_job ON research_job_artifacts(job_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_research_job_artifacts_job_key ON research_job_artifacts(job_id, key);
    `),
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
    columnStep('mcp_client_servers', 'owner_user_id', `
      ALTER TABLE mcp_client_servers
      ADD COLUMN IF NOT EXISTS owner_user_id TEXT;
    `),
    columnStep('mcp_client_servers', 'default_enabled', `
      ALTER TABLE mcp_client_servers
      ADD COLUMN IF NOT EXISTS default_enabled BOOLEAN NOT NULL DEFAULT FALSE;
    `),
    createStep('mcp_client_servers_owner_index', `
      CREATE INDEX IF NOT EXISTS idx_mcp_client_servers_owner
      ON mcp_client_servers(owner_user_id);
    `),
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
        (await hasRelation(tx, 'idx_research_collections_tenant_slug')) &&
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

  if (getDbBackend() === 'postgres') {
    const pool = getPgPool();
    const client = await pool.connect();
    try {
      const res = await client.query<{ id: string }>(
        "SELECT id FROM users WHERE issuer = 'local' AND oidc_subject = $1 LIMIT 1",
        [legacyOidcSub],
      );
      const legacyId = res.rows[0]?.id;
      if (!legacyId || legacyId === targetOwnerId) return;

      await client.query('BEGIN');
      try {
        const updates: ReadonlyArray<[string, string]> = [
          ['chats', 'user_id'],
          ['mcp_client_servers', 'owner_user_id'],
          ['research_collections', 'owner_user_id'],
          ['research_documents', 'owner_user_id'],
          ['research_jobs', 'user_id'],
          ['upload_files', 'user_id'],
        ];
        for (const [table, col] of updates) {
          await client.query(
            `UPDATE ${table} SET ${col} = $1 WHERE ${col} = $2`,
            [targetOwnerId, legacyId],
          );
        }
        await client.query(
          'UPDATE api_keys SET user_id = NULL, created_by = $1 WHERE user_id::text = $2',
          [targetOwnerId, legacyId],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    } finally {
      client.release();
    }
    return;
  }

  const db = getSqliteInstance();
  const row = db
    .prepare(
      "SELECT id FROM users WHERE issuer = 'local' AND oidc_subject = ? LIMIT 1",
    )
    .get(legacyOidcSub) as { id?: string } | undefined;
  const legacyId = row?.id;
  if (!legacyId || legacyId === targetOwnerId) return;

  const updates: ReadonlyArray<[string, string]> = [
    ['chats', 'userId'],
    ['mcp_client_servers', 'ownerUserId'],
    ['research_collections', 'ownerUserId'],
    ['research_documents', 'ownerUserId'],
    ['research_jobs', 'userId'],
    ['upload_files', 'userId'],
  ];
  db.transaction(() => {
    for (const [table, col] of updates) {
      db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${col} = ?`).run(
        targetOwnerId,
        legacyId,
      );
    }
    db.prepare(
      'UPDATE api_keys SET user_id = NULL, created_by = ? WHERE user_id = ?',
    ).run(targetOwnerId, legacyId);
  })();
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
    for (const [oldKey, newKey] of [
      ['classifier', 'decision'],
      ['piiGuard', 'pii_guard'],
    ]) {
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
    getEnvInt('RAG_IDEMPOTENCY_TTL_SECONDS', 86_400) ?? 86_400,
  );
  const cutoff = new Date(Date.now() - ttlSeconds * 1000).toISOString();

  if (client.backend === 'postgres') {
    const { rows } = await client.pool.query<{ exists: string | null }>(
      "SELECT to_regclass('rag_idempotency_keys')::text AS exists",
    );
    if (!rows[0]?.exists) return;
    const { rows: active } = await client.pool.query(
      'SELECT 1 FROM rag_idempotency_keys WHERE created_at > $1 LIMIT 1',
      [cutoff],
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
    .get(cutoff);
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
    normalizeColumns(tx, {
      table,
      columns: Object.fromEntries(
        columns.map((col) => [col, { to: 'timestamptz' as const }]),
      ),
    });
  }
}

/** Runs `steps` under one lock; an unavailable optional step is left out and stays open. */
async function runSteps(client: DbClient, steps: Migration[]): Promise<void> {
  let migrations = steps;
  for (;;) {
    try {
      await runAdvisoryMigrations(client, { lockKey: 'af_rsch_core_migrations', migrations });
      return;
    } catch (err) {
      if (!(err instanceof StepUnavailable)) throw err;
      if (err.warning) {
        console.warn(
          err.warning,
          err.reason instanceof Error ? err.reason.message : err.reason,
        );
      }
      migrations = migrations.filter((m) => m.id !== err.stepId);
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

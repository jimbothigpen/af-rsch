import path from 'path';
import fs from 'fs';
import {
  convertTable,
  coreMigrations,
  runAdvisoryMigrations,
  settingsMigrations,
  type TransactionClient,
} from '@agent-fabric/core/db';
import { getEnvOrFile } from '../config/env';
import { connectDb, getCoreDbClient, getDbBackend, getPgPool, getSqliteInstance } from './client';

const PG_MIGRATION_ADVISORY_LOCK_ID = 88421001;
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

function runSqliteMigrations() {
  const DATA_DIR = process.env.DATA_DIR || process.cwd();
  const db = getSqliteInstance();
  const migrationsFolder = path.join(DATA_DIR, 'drizzle');

  // Move legacy drizzle ledger out of `ran_migrations` so @agent-fabric/core's
  // `runAdvisoryMigrations` can own `ran_migrations (id text PRIMARY KEY, applied_at integer)`.
  const ranCols = db
    .prepare('PRAGMA table_info(ran_migrations)')
    .all() as { name: string }[];
  if (
    ranCols.some((c) => c.name === 'name') &&
    !ranCols.some((c) => c.name === 'applied_at')
  ) {
    db.exec('ALTER TABLE ran_migrations RENAME TO drizzle_migrations;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      run_on DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  if (fs.existsSync(migrationsFolder)) {
    fs.readdirSync(migrationsFolder)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .forEach((file) => {
    const filePath = path.join(migrationsFolder, file);
    let content = fs.readFileSync(filePath, 'utf-8');
    const statements = sanitizeSql(content);

    const migrationName = file.split('_')[0] || file;

    const already = db
      .prepare('SELECT 1 FROM drizzle_migrations WHERE name = ?')
      .get(migrationName);

    if (already) {
      console.log(`Skipping already-applied migration: ${file}`);
      return;
    }

    try {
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
      console.log(`Applied migration: ${file}`);
    } catch (err) {
      console.error(`Failed to apply migration ${file}:`, err);
      throw err;
    }
  });
  }

  // Idempotent Phase 1 SQLite tables, columns, and indexes
  db.exec(`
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
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      oidcSub TEXT NOT NULL,
      issuer TEXT NOT NULL,
      username TEXT NOT NULL,
      email TEXT,
      name TEXT,
      groups TEXT NOT NULL DEFAULT '[]',
      role TEXT NOT NULL DEFAULT 'user',
      preferences TEXT NOT NULL DEFAULT '{}',
      personalization TEXT NOT NULL DEFAULT '{}',
      createdAt TEXT NOT NULL,
      lastLoginAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_sessions (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      expiresAt TEXT NOT NULL,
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
    CREATE TABLE IF NOT EXISTS rag_idempotency_keys (
      tenant_id TEXT NOT NULL DEFAULT 'default',
      actor_key TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      document_id TEXT NOT NULL,
      created_at TEXT NOT NULL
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
    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      userId TEXT,
      name TEXT NOT NULL,
      keyPrefix TEXT NOT NULL,
      keyHash TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL DEFAULT '[]',
      rateLimitRpm INTEGER NOT NULL DEFAULT 60,
      expiresAt TEXT,
      lastUsedAt TEXT,
      revokedAt TEXT,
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
  `);

  const messageCols = db.prepare('PRAGMA table_info(messages)').all() as {
    name: string;
  }[];
  if (!messageCols.some((c) => c.name === 'agenticDigest')) {
    db.exec('ALTER TABLE messages ADD COLUMN agenticDigest TEXT;');
  }

  const researchJobCols = db.prepare('PRAGMA table_info(research_jobs)').all() as {
    name: string;
  }[];
  if (!researchJobCols.some((c) => c.name === 'agenticDigest')) {
    db.exec('ALTER TABLE research_jobs ADD COLUMN agenticDigest TEXT;');
  }

  const chatCols = db.prepare('PRAGMA table_info(chats)').all() as {
    name: string;
  }[];
  if (!chatCols.some((c) => c.name === 'userId')) {
    db.exec('ALTER TABLE chats ADD COLUMN userId TEXT;');
  }
  if (!chatCols.some((c) => c.name === 'mcpServerIds')) {
    db.exec("ALTER TABLE chats ADD COLUMN mcpServerIds TEXT DEFAULT '[]';");
  }

  const mcpCols = db.prepare('PRAGMA table_info(mcp_client_servers)').all() as {
    name: string;
  }[];
  if (!mcpCols.some((c) => c.name === 'scope')) {
    db.exec(
      "ALTER TABLE mcp_client_servers ADD COLUMN scope TEXT NOT NULL DEFAULT 'global_optional';",
    );
  }
  if (!mcpCols.some((c) => c.name === 'ownerUserId')) {
    db.exec('ALTER TABLE mcp_client_servers ADD COLUMN ownerUserId TEXT;');
  }
  if (!mcpCols.some((c) => c.name === 'defaultEnabled')) {
    db.exec(
      'ALTER TABLE mcp_client_servers ADD COLUMN defaultEnabled INTEGER NOT NULL DEFAULT 0;',
    );
  }

  // Phase 2 core: additive tenant_id on core tables + audit_logs
  const TENANT_TABLES = [
    'chats',
    'users',
    'api_keys',
    'research_collections',
    'research_documents',
    'upload_files',
    'mcp_client_servers',
    'research_jobs',
  ];
  for (const table of TENANT_TABLES) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    if (!cols.some((c) => c.name === 'tenant_id')) {
      db.exec(
        `ALTER TABLE ${table} ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';`,
      );
    }
  }

  // F29: migrate legacy global UNIQUE(slug) on research_collections to UNIQUE(tenant_id, slug)
  const collectionIndexes = db
    .prepare("PRAGMA index_list('research_collections')")
    .all() as { name: string; unique: number; origin: string }[];
  const hasGlobalSlugAutoIndex = collectionIndexes.some((idx) => {
    if (!idx.unique || idx.origin !== 'u') return false;
    const cols = db
      .prepare(`PRAGMA index_info('${idx.name.replace(/'/g, "''")}')`)
      .all() as { name: string }[];
    return cols.length === 1 && cols[0].name === 'slug';
  });
  if (hasGlobalSlugAutoIndex) {
    db.transaction(() => {
      db.exec(`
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
      `);
    })();
  }
  db.exec('DROP INDEX IF EXISTS idx_research_collections_slug;');

  db.exec(`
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
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_chats_user_id ON chats(userId);
    CREATE INDEX IF NOT EXISTS idx_chats_created_at ON chats(createdAt);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chatId);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_msg ON messages(chatId, messageId);
    CREATE INDEX IF NOT EXISTS idx_upload_files_user_id ON upload_files(userId);
    CREATE INDEX IF NOT EXISTS idx_upload_chunks_file_id ON upload_chunks(fileId);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_issuer_sub ON users(issuer, oidcSub);
    CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(userId);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_research_collections_tenant_slug ON research_collections(tenant_id, slug);
    CREATE INDEX IF NOT EXISTS idx_research_collections_owner ON research_collections(ownerUserId);
    CREATE INDEX IF NOT EXISTS idx_research_documents_collection ON research_documents(collectionId);
    CREATE INDEX IF NOT EXISTS idx_research_documents_canonical ON research_documents(collectionId, canonicalUrl);
    CREATE INDEX IF NOT EXISTS idx_research_documents_next_crawl ON research_documents(nextCrawlAt);
    CREATE INDEX IF NOT EXISTS idx_research_chunks_doc ON research_chunks(documentId);
    CREATE INDEX IF NOT EXISTS idx_research_chunks_collection ON research_chunks(collectionId);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(keyHash);
    CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(userId);
    CREATE INDEX IF NOT EXISTS idx_research_jobs_chat ON research_jobs(chatId);
    CREATE INDEX IF NOT EXISTS idx_research_jobs_user ON research_jobs(userId);
    CREATE INDEX IF NOT EXISTS idx_research_jobs_status ON research_jobs(status);
    CREATE INDEX IF NOT EXISTS idx_research_job_subagents_job ON research_job_subagents(jobId);
    CREATE INDEX IF NOT EXISTS idx_research_job_artifacts_job ON research_job_artifacts(jobId);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_research_job_artifacts_job_key ON research_job_artifacts(jobId, key);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_idempotency_keys_unique ON rag_idempotency_keys(tenant_id, actor_key, idempotency_key);
  `);
}

async function runPostgresMigrations() {
  const pool = getPgPool();
  const client = await pool.connect();

  try {
    // Serialize DDL across concurrent multi-replica container boots
    await client.query('SELECT pg_advisory_lock($1)', [
      PG_MIGRATION_ADVISORY_LOCK_ID,
    ]);

    for (const ext of ['vector', 'pg_trgm', 'pgcrypto']) {
      try {
        await client.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
      } catch (err) {
        console.warn(
          `Extension "${ext}" creation skipped (may already exist or require superuser):`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    await client.query(`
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

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        oidc_sub TEXT NOT NULL,
        issuer TEXT NOT NULL,
        username TEXT NOT NULL,
        email TEXT,
        name TEXT,
        groups JSONB NOT NULL DEFAULT '[]'::jsonb,
        role TEXT NOT NULL DEFAULT 'user',
        preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
        personalization JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TEXT NOT NULL,
        last_login_at TEXT NOT NULL,
        UNIQUE (issuer, oidc_sub)
      );

      CREATE TABLE IF NOT EXISTS user_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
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

      CREATE TABLE IF NOT EXISTS rag_idempotency_keys (
        tenant_id TEXT NOT NULL DEFAULT 'default',
        actor_key TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        document_id TEXT NOT NULL,
        created_at TEXT NOT NULL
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

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        name TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
        rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
        expires_at TEXT,
        last_used_at TEXT,
        revoked_at TEXT,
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
      CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_research_collections_owner ON research_collections(owner_user_id);
      CREATE INDEX IF NOT EXISTS idx_research_documents_collection ON research_documents(collection_id);
      CREATE INDEX IF NOT EXISTS idx_research_documents_canonical ON research_documents(collection_id, canonical_url);
      CREATE INDEX IF NOT EXISTS idx_research_documents_next_crawl ON research_documents(next_crawl_at);
      CREATE INDEX IF NOT EXISTS idx_research_chunks_doc ON research_chunks(document_id);
      CREATE INDEX IF NOT EXISTS idx_research_chunks_collection ON research_chunks(collection_id);
      CREATE INDEX IF NOT EXISTS idx_research_chunks_tsv ON research_chunks USING GIN (tsv);
      CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);
      CREATE INDEX IF NOT EXISTS idx_research_jobs_chat ON research_jobs(chat_id);
      CREATE INDEX IF NOT EXISTS idx_research_jobs_user ON research_jobs(user_id);
      CREATE INDEX IF NOT EXISTS idx_research_jobs_status ON research_jobs(status);
      CREATE INDEX IF NOT EXISTS idx_research_job_subagents_job ON research_job_subagents(job_id);
      CREATE INDEX IF NOT EXISTS idx_research_job_artifacts_job ON research_job_artifacts(job_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_research_job_artifacts_job_key ON research_job_artifacts(job_id, key);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_idempotency_keys_unique ON rag_idempotency_keys(tenant_id, actor_key, idempotency_key);
    `);

    // Add pg_trgm GIN index for fuzzy/substring lexical RAG search
    try {
      const trgmCheck = await client.query(
        "SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm' LIMIT 1",
      );
      if (trgmCheck.rowCount && trgmCheck.rowCount > 0) {
        await client.query(`
          CREATE INDEX IF NOT EXISTS idx_research_chunks_content_trgm
          ON research_chunks USING GIN (content gin_trgm_ops);
        `);
      }
    } catch (err) {
      console.warn(
        'pg_trgm index setup skipped:',
        err instanceof Error ? err.message : err,
      );
    }

    await client.query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS agentic_digest TEXT;
    `);
    await client.query(`
      ALTER TABLE research_jobs
      ADD COLUMN IF NOT EXISTS agentic_digest TEXT;
    `);

    // 3-tier MCP server columns & per-chat MCP selection
    await client.query(`
      ALTER TABLE chats
      ADD COLUMN IF NOT EXISTS mcp_server_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
    `);
    await client.query(`
      ALTER TABLE mcp_client_servers
      ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'global_optional';
    `);
    await client.query(`
      ALTER TABLE mcp_client_servers
      ADD COLUMN IF NOT EXISTS owner_user_id TEXT;
    `);
    await client.query(`
      ALTER TABLE mcp_client_servers
      ADD COLUMN IF NOT EXISTS default_enabled BOOLEAN NOT NULL DEFAULT FALSE;
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_mcp_client_servers_owner
      ON mcp_client_servers(owner_user_id);
    `);

    // Phase 2 core: additive tenant_id on core tables + audit_logs
    for (const table of [
      'chats',
      'users',
      'api_keys',
      'research_collections',
      'research_documents',
      'upload_files',
      'mcp_client_servers',
      'research_jobs',
    ]) {
      await client.query(
        `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default';`,
      );
    }
    // F29: replace legacy global UNIQUE(slug) on research_collections with composite UNIQUE(tenant_id, slug)
    await client.query(`
      ALTER TABLE research_collections DROP CONSTRAINT IF EXISTS research_collections_slug_key;
      DROP INDEX IF EXISTS research_collections_slug_key;
      DROP INDEX IF EXISTS idx_research_collections_slug;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_research_collections_tenant_slug
        ON research_collections(tenant_id, slug);
    `);
    await client.query(`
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
    `);

    // Add pgvector halfvec(2560) column + HNSW cosine index if vector extension is installed
    try {
      const vecCheck = await client.query(
        "SELECT 1 FROM pg_extension WHERE extname = 'vector' LIMIT 1",
      );
      if (vecCheck.rowCount && vecCheck.rowCount > 0) {
        await client.query(`
          ALTER TABLE upload_chunks
          ADD COLUMN IF NOT EXISTS embedding halfvec(${PGVECTOR_HALFVEC_DIMS});
        `);
        await client.query(`
          CREATE INDEX IF NOT EXISTS idx_upload_chunks_embedding_hnsw
          ON upload_chunks
          USING hnsw (embedding halfvec_cosine_ops)
          WITH (m = 16, ef_construction = 64);
        `);
        await client.query(`
          ALTER TABLE research_chunks
          ADD COLUMN IF NOT EXISTS embedding halfvec(${PGVECTOR_HALFVEC_DIMS});
        `);
        await client.query(`
          CREATE INDEX IF NOT EXISTS idx_research_chunks_embedding_hnsw
          ON research_chunks
          USING hnsw (embedding halfvec_cosine_ops)
          WITH (m = 16, ef_construction = 64);
        `);
      }
    } catch (err) {
      console.warn(
        'pgvector halfvec index setup skipped (fallback cosine search will still work):',
        err instanceof Error ? err.message : err,
      );
    }
  } finally {
    await client
      .query('SELECT pg_advisory_unlock($1)', [PG_MIGRATION_ADVISORY_LOCK_ID])
      .catch(() => undefined);
    client.release();
  }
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
        "SELECT id FROM users WHERE issuer = 'local' AND oidc_sub = $1 LIMIT 1",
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
          ['api_keys', 'user_id'],
        ];
        for (const [table, col] of updates) {
          await client.query(
            `UPDATE ${table} SET ${col} = $1 WHERE ${col} = $2`,
            [targetOwnerId, legacyId],
          );
        }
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
      "SELECT id FROM users WHERE issuer = 'local' AND oidcSub = ? LIMIT 1",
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
    ['api_keys', 'userId'],
  ];
  db.transaction(() => {
    for (const [table, col] of updates) {
      db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${col} = ?`).run(
        targetOwnerId,
        legacyId,
      );
    }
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

export async function runMigrations(): Promise<void> {
  await connectDb();
  if (!migrationsPromise) {
    migrationsPromise = (async () => {
      const backend = getDbBackend();
      if (backend === 'postgres') {
        await runPostgresMigrations();
      } else {
        runSqliteMigrations();
      }
      const localUserMigrations = coreMigrations.filter(
        (m) =>
          m.id === '0002_local_users' || m.id === '0003_local_user_revocation',
      );
      await runAdvisoryMigrations(getCoreDbClient(), {
        lockKey: 'af_rsch_core_migrations',
        migrations: [
          {
            id: 'af_rsch_0001_app_config_to_core',
            pg: [],
            sqlite: [],
            run: convertOwnAppConfig,
          },
          ...settingsMigrations,
          ...localUserMigrations,
        ],
      });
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

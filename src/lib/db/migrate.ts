import path from 'path';
import fs from 'fs';
import { getDbBackend, getPgPool, getSqliteInstance } from './client';

const PG_MIGRATION_ADVISORY_LOCK_ID = 88421001;
const PGVECTOR_HALFVEC_DIMS = 2560;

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

  db.exec(`
    CREATE TABLE IF NOT EXISTS ran_migrations (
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
      .prepare('SELECT 1 FROM ran_migrations WHERE name = ?')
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

      db.prepare('INSERT OR IGNORE INTO ran_migrations (name) VALUES (?)').run(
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
      status TEXT DEFAULT 'answering'
    );
    CREATE TABLE IF NOT EXISTS app_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updatedAt TEXT NOT NULL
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
  `);

  const chatCols = db.prepare('PRAGMA table_info(chats)').all() as {
    name: string;
  }[];
  if (!chatCols.some((c) => c.name === 'userId')) {
    db.exec('ALTER TABLE chats ADD COLUMN userId TEXT;');
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_chats_user_id ON chats(userId);
    CREATE INDEX IF NOT EXISTS idx_chats_created_at ON chats(createdAt);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chatId);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_msg ON messages(chatId, messageId);
    CREATE INDEX IF NOT EXISTS idx_upload_files_user_id ON upload_files(userId);
    CREATE INDEX IF NOT EXISTS idx_upload_chunks_file_id ON upload_chunks(fileId);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_issuer_sub ON users(issuer, oidcSub);
    CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(userId);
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
        status TEXT NOT NULL DEFAULT 'answering'
      );

      CREATE TABLE IF NOT EXISTS app_config (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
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

      CREATE INDEX IF NOT EXISTS idx_chats_user_id ON chats(user_id);
      CREATE INDEX IF NOT EXISTS idx_chats_created_at ON chats(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chat_id);
      CREATE INDEX IF NOT EXISTS idx_messages_chat_msg ON messages(chat_id, message_id);
      CREATE INDEX IF NOT EXISTS idx_upload_files_user_id ON upload_files(user_id);
      CREATE INDEX IF NOT EXISTS idx_upload_chunks_file_id ON upload_chunks(file_id);
      CREATE INDEX IF NOT EXISTS idx_upload_chunks_tsv ON upload_chunks USING GIN (tsv);
      CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(user_id);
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

export function runMigrations(): Promise<void> {
  if (!migrationsPromise) {
    migrationsPromise = (async () => {
      const backend = getDbBackend();
      if (backend === 'postgres') {
        await runPostgresMigrations();
      } else {
        runSqliteMigrations();
      }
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

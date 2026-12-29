-- SQLite database made by af-rsch main ea6b0a6f (runMigrations), plus one chat, message and collection.
BEGIN TRANSACTION;
CREATE TABLE af_agent_decisions (
        id text PRIMARY KEY,
        tenant_id text NOT NULL DEFAULT 'default',
        agent text NOT NULL,
        version integer NOT NULL,
        subject text NOT NULL,
        input text NOT NULL,
        proposal text,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('none', 'pending', 'applied', 'rejected', 'expired')),
        decided_by text,
        decided_at integer,
        expires_at integer,
        created_at integer NOT NULL,
        updated_at integer NOT NULL
      );
CREATE TABLE "af_event_cursors" (
        tenant_id text NOT NULL DEFAULT 'default',
        name text NOT NULL,
        cursor text,
        updated_at integer NOT NULL, created_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
        PRIMARY KEY (tenant_id, name)
      );
CREATE TABLE "af_event_marks" (
        tenant_id text NOT NULL DEFAULT 'default',
        name text NOT NULL,
        pruned_through_id integer NOT NULL, created_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)), updated_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
        PRIMARY KEY (tenant_id, name)
      );
CREATE TABLE "af_event_webhook_deliveries" (
        subscription_id text NOT NULL,
        event_id text NOT NULL,
        cursor text,
        claimed_by text NOT NULL,
        claimed_until_at integer NOT NULL,
        delivered_at integer,
        created_at integer NOT NULL, tenant_id text NOT NULL DEFAULT 'default', updated_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
        PRIMARY KEY (subscription_id, event_id)
      );
CREATE TABLE "af_event_webhooks" (
        id text NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        subject text,
        key_id text,
        principal text NOT NULL,
        name text NOT NULL,
        arguments text NOT NULL,
        url text NOT NULL,
        secret_key text NOT NULL,
        expires_at integer NOT NULL,
        created_at integer NOT NULL, start_cursor text, updated_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
        PRIMARY KEY (id)
      );
CREATE TABLE "af_events" (
        id integer PRIMARY KEY AUTOINCREMENT,
        event_id text NOT NULL,
        tenant_id text NOT NULL DEFAULT 'default',
        name text NOT NULL,
        subject text,
        data text NOT NULL,
        created_at integer NOT NULL
      );
CREATE TABLE "af_idempotency" (
        key text PRIMARY KEY,
        token text NOT NULL,
        fingerprint text NOT NULL,
        reply text,
        expires_at integer NOT NULL
      , tenant_id text NOT NULL DEFAULT 'default', created_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)), updated_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)));
CREATE TABLE "api_keys" (
        id text PRIMARY KEY,
        user_id text REFERENCES users (id) ON DELETE CASCADE,
        name text NOT NULL,
        key_hash text NOT NULL,
        key_prefix text NOT NULL,
        rate_limit_rpm integer,
        last_used_at integer,
        revoked_at integer,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL
      , scopes text NOT NULL DEFAULT '[]', expires_at integer, created_by text, hash_kind text, updated_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)));
CREATE TABLE "app_config" (
            key text NOT NULL,
            value text NOT NULL,
            is_secret integer NOT NULL DEFAULT 0 CHECK (is_secret IN (0, 1)),
            tenant_id text NOT NULL DEFAULT 'default',
            updated_at integer NOT NULL, created_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
            PRIMARY KEY (tenant_id, key)
          );
CREATE TABLE audit_logs (
        id text PRIMARY KEY,
        actor text,
        auth_method text,
        resource_type text,
        resource_id text,
        action text NOT NULL,
        summary text,
        detail text,
        ip text,
        user_agent text,
        detail_data text,
        tenant_id text NOT NULL DEFAULT 'default',
        created_at integer NOT NULL
      );
CREATE TABLE "audit_logs_before_core" (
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
CREATE TABLE "chats" (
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
INSERT INTO "chats" VALUES('00000000-0000-4000-8000-0000000000c1',NULL,NULL,'kept chat',1733011200000,'[]','[]','[]','default');
CREATE TABLE drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      run_on DATETIME DEFAULT CURRENT_TIMESTAMP
    );
INSERT INTO "drizzle_migrations" VALUES(1,'0000','2026-12-29 05:51:20');
INSERT INTO "drizzle_migrations" VALUES(2,'0001','2026-12-29 05:51:20');
INSERT INTO "drizzle_migrations" VALUES(3,'0002','2026-12-29 05:51:20');
CREATE TABLE "local_users" (
        id text PRIMARY KEY,
        tenant_id text NOT NULL DEFAULT 'default',
        username text NOT NULL,
        email text,
        display_name text,
        password_hash text NOT NULL,
        role text NOT NULL DEFAULT 'user',
        is_active integer NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        created_at integer NOT NULL,
        updated_at integer NOT NULL
      , password_changed_at integer, session_version integer NOT NULL DEFAULT 1, preferences text NOT NULL DEFAULT '{}');
CREATE TABLE mcp_client_server_choices (
      tenant_id text NOT NULL DEFAULT 'default',
      subject text NOT NULL,
      mcp_client_server_id text NOT NULL REFERENCES mcp_client_servers (id) ON DELETE CASCADE,
      is_enabled integer NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
      created_at integer NOT NULL,
      updated_at integer NOT NULL,
      PRIMARY KEY (tenant_id, subject, mcp_client_server_id)
    );
CREATE TABLE mcp_client_servers (
      id text PRIMARY KEY,
      tenant_id text NOT NULL DEFAULT 'default',
      name text NOT NULL,
      url text NOT NULL,
      scope text NOT NULL DEFAULT 'user' CHECK (scope IN ('global_required', 'global_optional', 'user')),
      owner_subject text,
      is_enabled integer NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
      is_default_enabled integer NOT NULL DEFAULT 1 CHECK (is_default_enabled IN (0, 1)),
      auth_header_name text NOT NULL DEFAULT '',
      encrypted_auth_header_value text,
      allowed_tools text NOT NULL DEFAULT '[]',
      allowed_groups text NOT NULL DEFAULT '[]',
      timeout_ms integer NOT NULL DEFAULT 30000,
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    );
CREATE TABLE "messages" (
        id TEXT PRIMARY KEY,
        external_id TEXT NOT NULL,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        backend_id TEXT NOT NULL,
        query TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        response_blocks TEXT DEFAULT '[]',
        agentic_digest TEXT,
        status TEXT NOT NULL DEFAULT 'answering' CHECK (status IN ('answering', 'completed', 'error')),
        tenant_id TEXT NOT NULL DEFAULT 'default'
      );
INSERT INTO "messages" VALUES('00000000-0000-4000-8000-0000000000d1','m1','00000000-0000-4000-8000-0000000000c1','b1','kept query',1733011200000,'[]',NULL,'completed','default');
CREATE TABLE ran_migrations (
  id text PRIMARY KEY,
  applied_at integer NOT NULL,
  tenant_id text NOT NULL DEFAULT 'default',
  created_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_drizzle_ledger',1798523480540,'default',1798523480540);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_drizzle_0000',1798523480546,'default',1798523480546);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_drizzle_0001',1798523480547,'default',1798523480547);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_drizzle_0002',1798523480549,'default',1798523480548);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_tables',1798523480550,'default',1798523480549);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_messages_agenticdigest',1798523480551,'default',1798523480550);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_research_jobs_agenticdigest',1798523480551,'default',1798523480550);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_chats_userid',1798523480551,'default',1798523480550);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_chats_mcpserverids',1798523480552,'default',1798523480552);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_mcp_client_servers_scope',1798523480552,'default',1798523480552);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_mcp_client_servers_owneruserid',1798523480552,'default',1798523480552);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_mcp_client_servers_defaultenabled',1798523480553,'default',1798523480553);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_chats_tenant_id',1798523480553,'default',1798523480553);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_research_collections_tenant_id',1798523480553,'default',1798523480553);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_research_documents_tenant_id',1798523480553,'default',1798523480553);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_upload_files_tenant_id',1798523480554,'default',1798523480554);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_mcp_client_servers_tenant_id',1798523480554,'default',1798523480554);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_research_jobs_tenant_id',1798523480554,'default',1798523480554);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_research_collections_rebuild',1798523480554,'default',1798523480554);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_research_collections_slug_index',1798523480554,'default',1798523480554);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_audit_logs',1798523480554,'default',1798523480554);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_indexes',1798523480555,'default',1798523480554);
INSERT INTO "ran_migrations" VALUES('af_rsch_0001_app_config_to_core',1798523480555,'default',1798523480554);
INSERT INTO "ran_migrations" VALUES('af_rsch_0004_users_to_core',1798523480555,'default',1798523480554);
INSERT INTO "ran_migrations" VALUES('af_rsch_0005_api_keys_to_core',1798523480556,'default',1798523480555);
INSERT INTO "ran_migrations" VALUES('af_rsch_0002_audit_logs_to_core',1798523480560,'default',1798523480560);
INSERT INTO "ran_migrations" VALUES('af_rsch_0003_user_sessions_to_core',1798523480560,'default',1798523480560);
INSERT INTO "ran_migrations" VALUES('0001_core_tables',1798523480561,'default',1798523480561);
INSERT INTO "ran_migrations" VALUES('0002_local_users',1798523480561,'default',1798523480561);
INSERT INTO "ran_migrations" VALUES('0003_local_user_revocation',1798523480562,'default',1798523480561);
INSERT INTO "ran_migrations" VALUES('0004_tenant_app_config',1798523480563,'default',1798523480562);
INSERT INTO "ran_migrations" VALUES('0005_user_sessions_text_user_id',1798523480565,'default',1798523480564);
INSERT INTO "ran_migrations" VALUES('0006_idempotency',1798523480566,'default',1798523480566);
INSERT INTO "ran_migrations" VALUES('0007_events',1798523480566,'default',1798523480566);
INSERT INTO "ran_migrations" VALUES('0008_event_webhooks',1798523480566,'default',1798523480566);
INSERT INTO "ran_migrations" VALUES('0009_event_cursors',1798523480566,'default',1798523480566);
INSERT INTO "ran_migrations" VALUES('0010_event_webhook_deliveries',1798523480567,'default',1798523480567);
INSERT INTO "ran_migrations" VALUES('0004_users_shared_columns',1798523480569,'default',1798523480568);
INSERT INTO "ran_migrations" VALUES('0005_api_keys_shared_columns',1798523480571,'default',1798523480570);
INSERT INTO "ran_migrations" VALUES('0006_audit_logs_shared_columns',1798523480571,'default',1798523480570);
INSERT INTO "ran_migrations" VALUES('0007_audit_logs_tenant_created_id_idx',1798523480572,'default',1798523480571);
INSERT INTO "ran_migrations" VALUES('0011_app_config_form',1798523480576,'default',1798523480575);
INSERT INTO "ran_migrations" VALUES('0012_local_users_form',1798523480578,'default',1798523480577);
INSERT INTO "ran_migrations" VALUES('0013_users_form',1798523480580,'default',1798523480580);
INSERT INTO "ran_migrations" VALUES('0014_user_sessions_form',1798523480586,'default',1798523480585);
INSERT INTO "ran_migrations" VALUES('0015_api_keys_form',1798523480589,'default',1798523480589);
INSERT INTO "ran_migrations" VALUES('0016_audit_logs_form',1798523480591,'default',1798523480590);
INSERT INTO "ran_migrations" VALUES('0017_idempotency_form',1798523480594,'default',1798523480594);
INSERT INTO "ran_migrations" VALUES('0018_events_form',1798523480596,'default',1798523480596);
INSERT INTO "ran_migrations" VALUES('0019_event_marks_form',1798523480600,'default',1798523480600);
INSERT INTO "ran_migrations" VALUES('0020_event_cursors_form',1798523480601,'default',1798523480601);
INSERT INTO "ran_migrations" VALUES('0021_event_webhooks_form',1798523480603,'default',1798523480603);
INSERT INTO "ran_migrations" VALUES('0022_event_webhook_deliveries_form',1798523480607,'default',1798523480607);
INSERT INTO "ran_migrations" VALUES('0011_agent_decisions',1798523480607,'default',1798523480607);
INSERT INTO "ran_migrations" VALUES('0023_local_users_preferences',1798523480608,'default',1798523480608);
INSERT INTO "ran_migrations" VALUES('af_rsch_0007_model_role_names',1798523480608,'default',1798523480608);
INSERT INTO "ran_migrations" VALUES('af_rsch_0006_normalize_text_dates',1798523480632,'default',1798523480631);
INSERT INTO "ran_migrations" VALUES('af_rsch_0007_chats_rules',1798523480638,'default',1798523480637);
INSERT INTO "ran_migrations" VALUES('af_rsch_0008_mcp_client_servers_rules',1798523480652,'default',1798523480651);
INSERT INTO "ran_migrations" VALUES('af_rsch_0009_messages_rules',1798523480663,'default',1798523480663);
INSERT INTO "ran_migrations" VALUES('af_rsch_0010_research_jobs_rules',1798523480680,'default',1798523480679);
INSERT INTO "ran_migrations" VALUES('af_rsch_0011_research_job_subagents_rules',1798523480693,'default',1798523480693);
INSERT INTO "ran_migrations" VALUES('af_rsch_0012_research_job_artifacts_rules',1798523480703,'default',1798523480702);
INSERT INTO "ran_migrations" VALUES('af_rsch_0013_upload_files_rules',1798523480717,'default',1798523480716);
INSERT INTO "ran_migrations" VALUES('af_rsch_0014_research_collections_rules',1798523480726,'default',1798523480726);
INSERT INTO "ran_migrations" VALUES('af_rsch_0015_research_documents_rules',1798523480757,'default',1798523480756);
INSERT INTO "ran_migrations" VALUES('af_rsch_0016_rag_idempotency_keys_rules',1798523480758,'default',1798523480757);
INSERT INTO "ran_migrations" VALUES('af_rsch_0017_research_jobs_option2',1798523480760,'default',1798523480760);
INSERT INTO "ran_migrations" VALUES('af_rsch_0018_mcp_servers_for_core',1798523480764,'default',1798523480763);
INSERT INTO "ran_migrations" VALUES('0012_mcp_client_servers',1798523480765,'default',1798523480764);
INSERT INTO "ran_migrations" VALUES('af_rsch_0019_mcp_choices_only',1798523480766,'default',1798523480766);
INSERT INTO "ran_migrations" VALUES('af_rsch_0020_api_key_rights',1798523480766,'default',1798523480766);
INSERT INTO "ran_migrations" VALUES('af_rsch_schema_users_issuer_sub_idx',1798523480767,'default',1798523480767);
CREATE TABLE "research_chunks" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      documentId TEXT NOT NULL,
      collectionId TEXT NOT NULL,
      chunkIndex INTEGER NOT NULL,
      headingPath TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      embedding TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    );
CREATE TABLE "research_collections" (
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
INSERT INTO "research_collections" VALUES('00000000-0000-4000-8000-0000000000e1',NULL,'kept-slug','Kept','',NULL,'private','[]',1733011200000,1733011200000,'default');
CREATE TABLE "research_documents" (
        id TEXT PRIMARY KEY,
        external_id TEXT,
        collection_id TEXT NOT NULL REFERENCES research_collections(id) ON DELETE CASCADE,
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
CREATE TABLE "research_job_artifacts" (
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
CREATE TABLE "research_job_subagents" (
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
CREATE TABLE "research_jobs" (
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
CREATE TABLE "upload_chunks" (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fileId TEXT NOT NULL,
      chunkIndex INTEGER NOT NULL,
      content TEXT NOT NULL,
      embedding TEXT NOT NULL,
      createdAt INTEGER NOT NULL
    );
CREATE TABLE "upload_files" (
      id TEXT PRIMARY KEY,
      "user_id" TEXT,
      name TEXT NOT NULL,
      "mime_type" TEXT NOT NULL DEFAULT 'application/octet-stream',
      "size_bytes" TEXT NOT NULL DEFAULT 0,
      "s3_key" TEXT,
      "local_path" TEXT,
      "embedding_model" TEXT,
      "created_at" INTEGER NOT NULL
    , tenant_id TEXT NOT NULL DEFAULT 'default', external_id TEXT);
CREATE TABLE "user_sessions" (
            id text PRIMARY KEY,
            user_id text REFERENCES users (id) ON DELETE CASCADE,
            data text,
            expires_at integer NOT NULL,
            tenant_id text NOT NULL DEFAULT 'default',
            created_at integer NOT NULL
          , subject text NOT NULL, updated_at integer NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)));
CREATE TABLE "users" (
            id text PRIMARY KEY,
            email text,
            username text,
            display_name text,
            password_hash text,
            issuer text,
            oidc_subject text,
            groups text NOT NULL DEFAULT '[]',
            session_version integer NOT NULL DEFAULT 1,
            preferences text NOT NULL DEFAULT '{}',
            last_login_at integer,
            role text NOT NULL DEFAULT 'user',
            is_active integer NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
            tenant_id text NOT NULL DEFAULT 'default',
            created_at integer NOT NULL,
            updated_at integer NOT NULL
          );
CREATE INDEX "audit_logs_before_core_audit_logs_created_at_idx" ON "audit_logs_before_core"(created_at);
CREATE INDEX audit_logs_created_at_idx ON audit_logs (created_at);
CREATE INDEX audit_logs_tenant_id_created_at_id_idx ON audit_logs (tenant_id, created_at, id);
CREATE INDEX local_users_tenant_id_idx ON local_users (tenant_id);
CREATE UNIQUE INDEX local_users_tenant_id_username_key ON local_users (tenant_id, username);
CREATE UNIQUE INDEX users_tenant_id_email_key ON users (tenant_id, email);
CREATE INDEX user_sessions_user_id_idx ON user_sessions (user_id);
CREATE INDEX user_sessions_subject_tenant_id_idx ON user_sessions (subject, tenant_id);
CREATE UNIQUE INDEX api_keys_key_hash_key ON api_keys (key_hash);
CREATE INDEX api_keys_key_prefix_idx ON api_keys (key_prefix);
CREATE INDEX af_idempotency_expires_at_idx ON af_idempotency (expires_at);
CREATE UNIQUE INDEX af_events_event_id_key ON af_events (event_id);
CREATE INDEX af_events_tenant_id_name_id_idx ON af_events (tenant_id, name, id);
CREATE INDEX af_event_webhooks_name_idx ON af_event_webhooks (name);
CREATE INDEX af_event_webhooks_expires_at_idx ON af_event_webhooks (expires_at);
CREATE INDEX af_event_webhook_deliveries_subscription_id_created_at_idx ON af_event_webhook_deliveries (subscription_id, created_at);
CREATE INDEX af_agent_decisions_tenant_id_created_at_idx ON af_agent_decisions (tenant_id, created_at);
CREATE INDEX af_agent_decisions_agent_created_at_idx ON af_agent_decisions (agent, created_at);
CREATE INDEX af_agent_decisions_expires_at_idx ON af_agent_decisions (expires_at);
CREATE INDEX idx_upload_chunks_file_id ON upload_chunks(fileId);
CREATE INDEX idx_research_chunks_doc ON research_chunks(documentId);
CREATE INDEX idx_research_chunks_collection ON research_chunks(collectionId);
CREATE INDEX chats_created_at_idx ON chats(created_at);
CREATE INDEX chats_user_id_idx ON chats(user_id);
CREATE UNIQUE INDEX chats_external_id_key ON chats(external_id);
CREATE INDEX messages_chat_id_idx ON messages(chat_id);
CREATE INDEX messages_chat_id_external_id_idx ON messages(chat_id, external_id);
CREATE INDEX research_job_subagents_job_id_idx ON research_job_subagents(job_id);
CREATE UNIQUE INDEX research_job_subagents_external_id_key ON research_job_subagents(external_id);
CREATE INDEX research_job_artifacts_job_id_idx ON research_job_artifacts(job_id);
CREATE UNIQUE INDEX research_job_artifacts_job_id_key_key ON research_job_artifacts(job_id, key);
CREATE UNIQUE INDEX research_job_artifacts_external_id_key ON research_job_artifacts(external_id);
CREATE INDEX upload_files_user_id_idx ON upload_files(user_id);
CREATE UNIQUE INDEX upload_files_external_id_key ON upload_files(external_id);
CREATE INDEX research_collections_owner_user_id_idx ON research_collections(owner_user_id);
CREATE UNIQUE INDEX research_collections_tenant_id_slug_key ON research_collections(tenant_id, slug);
CREATE UNIQUE INDEX research_collections_external_id_key ON research_collections(external_id);
CREATE INDEX research_documents_collection_id_idx ON research_documents(collection_id);
CREATE INDEX research_documents_collection_id_canonical_url_idx ON research_documents(collection_id, canonical_url);
CREATE INDEX research_documents_next_crawl_at_idx ON research_documents(next_crawl_at);
CREATE UNIQUE INDEX research_documents_external_id_key ON research_documents(external_id);
CREATE INDEX research_jobs_chat_id_idx ON research_jobs(chat_id);
CREATE INDEX research_jobs_user_id_idx ON research_jobs(user_id);
CREATE INDEX research_jobs_created_by_idx ON research_jobs(created_by);
CREATE INDEX research_jobs_status_idx ON research_jobs(status);
CREATE UNIQUE INDEX research_jobs_external_id_key ON research_jobs(external_id);
CREATE INDEX mcp_client_servers_tenant_id_scope_idx ON mcp_client_servers (tenant_id, scope);
CREATE UNIQUE INDEX idx_users_issuer_sub ON users(issuer, oidc_subject);
DELETE FROM "sqlite_sequence";
INSERT INTO "sqlite_sequence" VALUES('drizzle_migrations',3);
INSERT INTO "sqlite_sequence" VALUES('af_events',0);
INSERT INTO "sqlite_sequence" VALUES('upload_chunks',0);
INSERT INTO "sqlite_sequence" VALUES('research_chunks',0);
COMMIT;

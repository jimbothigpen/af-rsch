import { sql } from 'drizzle-orm';
import {
  apiKeysExtendedSqlite,
  coreSqliteTables,
  usersExtendedSqlite,
} from '@agent-fabric/core/db';
import {
  text,
  integer,
  sqliteTable,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import type { Block } from '../types';
import type { SearchSources } from '../agents/search/types';

export interface DBFile {
  name: string;
  fileId: string;
}

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  externalId: text('external_id').notNull(),
  chatId: text('chat_id')
    .notNull()
    .references(() => chats.id, { onDelete: 'cascade' }),
  backendId: text('backend_id').notNull(),
  query: text('query').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  responseBlocks: text('response_blocks', { mode: 'json' })
    .$type<Block[]>()
    .default(sql`'[]'`),
  agenticDigest: text('agentic_digest'),
  status: text('status', { enum: ['answering', 'completed', 'error'] })
    .notNull()
    .default('answering'),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const chats = sqliteTable('chats', {
  id: text('id').primaryKey(),
  externalId: text('external_id'),
  userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  sources: text('sources', {
    mode: 'json',
  })
    .$type<SearchSources[]>()
    .default(sql`'[]'`),
  files: text('files', { mode: 'json' })
    .$type<DBFile[]>()
    .default(sql`'[]'`),
  mcpServerIds: text('mcp_server_ids', { mode: 'json' })
    .$type<string[]>()
    .default(sql`'[]'`),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const uploadFiles = sqliteTable('upload_files', {
  id: text('id').primaryKey(),
  userId: text('userId'),
  name: text('name').notNull(),
  mimeType: text('mimeType').notNull().default('application/octet-stream'),
  sizeBytes: integer('sizeBytes').notNull().default(0),
  s3Key: text('s3Key'),
  localPath: text('localPath'),
  embeddingModel: text('embeddingModel'),
  createdAt: integer('createdAt', { mode: 'timestamp_ms' }).notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const uploadChunks = sqliteTable('upload_chunks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  fileId: text('fileId').notNull(),
  chunkIndex: integer('chunkIndex').notNull(),
  content: text('content').notNull(),
  embedding: text('embedding', { mode: 'json' }).$type<number[]>().notNull(),
  createdAt: integer('createdAt', { mode: 'timestamp_ms' }).notNull(),
});

export const users = usersExtendedSqlite;

export interface ResearchCitation {
  title: string;
  url: string;
}

export const researchCollections = sqliteTable(
  'research_collections',
  {
    id: text('id').primaryKey(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    ownerUserId: text('ownerUserId'),
    visibility: text('visibility', { enum: ['private', 'group', 'shared'] })
      .notNull()
      .default('private'),
    allowedGroups: text('allowedGroups', { mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    createdAt: integer('createdAt', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updatedAt', { mode: 'timestamp_ms' }).notNull(),
    tenantId: text('tenant_id').notNull().default('default'),
  },
  (table) => [
    uniqueIndex('idx_research_collections_tenant_slug').on(
      table.tenantId,
      table.slug,
    ),
  ],
);

export const researchDocuments = sqliteTable('research_documents', {
  id: text('id').primaryKey(),
  collectionId: text('collectionId').notNull(),
  ownerUserId: text('ownerUserId'),
  kind: text('kind', { enum: ['report', 'url', 'file', 'note'] })
    .notNull()
    .default('note'),
  title: text('title').notNull(),
  sourceUrl: text('sourceUrl'),
  canonicalUrl: text('canonicalUrl'),
  contentHash: text('contentHash').notNull(),
  markdown: text('markdown').notNull(),
  summary: text('summary'),
  tags: text('tags', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  citations: text('citations', { mode: 'json' })
    .$type<ResearchCitation[]>()
    .notNull()
    .default(sql`'[]'`),
  s3RawKey: text('s3RawKey'),
  s3MarkdownKey: text('s3MarkdownKey'),
  mimeType: text('mimeType'),
  embeddingModel: text('embeddingModel'),
  chunkCount: integer('chunkCount').notNull().default(0),
  refreshIntervalHours: integer('refreshIntervalHours'),
  lastCrawledAt: integer('lastCrawledAt', { mode: 'timestamp_ms' }),
  nextCrawlAt: integer('nextCrawlAt', { mode: 'timestamp_ms' }),
  crawlStatus: text('crawlStatus', {
    enum: ['idle', 'ok', 'unchanged', 'error'],
  })
    .notNull()
    .default('idle'),
  crawlError: text('crawlError'),
  createdAt: integer('createdAt', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updatedAt', { mode: 'timestamp_ms' }).notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const researchIdempotencyKeys = sqliteTable(
  'rag_idempotency_keys',
  {
    tenantId: text('tenant_id').notNull().default('default'),
    actorKey: text('actor_key').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    documentId: text('document_id').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('idx_rag_idempotency_keys_unique').on(
      table.tenantId,
      table.actorKey,
      table.idempotencyKey,
    ),
  ],
);

export const researchChunks = sqliteTable('research_chunks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  documentId: text('documentId').notNull(),
  collectionId: text('collectionId').notNull(),
  chunkIndex: integer('chunkIndex').notNull(),
  headingPath: text('headingPath').notNull().default(''),
  content: text('content').notNull(),
  embedding: text('embedding', { mode: 'json' }).$type<number[]>().notNull(),
  createdAt: integer('createdAt', { mode: 'timestamp_ms' }).notNull(),
});

export const apiKeys = apiKeysExtendedSqlite;

export const mcpClientServers = sqliteTable('mcp_client_servers', {
  id: text('id').primaryKey(),
  externalId: text('external_id'),
  name: text('name').notNull(),
  url: text('url').notNull(),
  isEnabled: integer('is_enabled', { mode: 'boolean' }).notNull().default(true),
  authHeaderName: text('auth_header_name').notNull().default('Authorization'),
  authHeaderEnc: text('auth_header_enc'),
  allowedTools: text('allowed_tools', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  allowedGroups: text('allowed_groups', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  timeoutMs: integer('timeout_ms').notNull().default(10000),
  scope: text('scope').notNull().default('global_optional'),
  ownerUserId: text('owner_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
  isDefaultEnabled: integer('is_default_enabled', { mode: 'boolean' })
    .notNull()
    .default(false),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const researchJobs = sqliteTable('research_jobs', {
  id: text('id').primaryKey(),
  externalId: text('external_id'),
  chatId: text('chat_id').notNull(),
  messageId: text('message_id').notNull(),
  userId: text('user_id'),
  status: text('status', {
    enum: [
      'queued',
      'planning',
      'awaiting_approval',
      'running',
      'verifying',
      'synthesizing',
      'completed',
      'failed',
      'cancelled',
    ],
  })
    .$type<string>()
    .notNull()
    .default('queued'),
  effort: text('effort').notNull().default('deep'),
  query: text('query').notNull(),
  configJson: text('config', { mode: 'json' })
    .$type<Record<string, any>>()
    .notNull()
    .default(sql`'{}'`),
  planJson: text('plan', { mode: 'json' }).$type<Record<string, any> | null>(),
  sourceRegistryJson: text('source_registry', { mode: 'json' })
    .$type<Record<string, any>[]>()
    .notNull()
    .default(sql`'[]'`),
  agenticDigest: text('agentic_digest'),
  error: text('error'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  completedAt: integer('completed_at', { mode: 'timestamp_ms' }),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const localUsers = coreSqliteTables.localUsers;

export const researchJobSubagents = sqliteTable('research_job_subagents', {
  id: text('id').primaryKey(),
  externalId: text('external_id'),
  jobId: text('job_id')
    .notNull()
    .references(() => researchJobs.id, { onDelete: 'cascade' }),
  specialist: text('specialist').notNull(),
  goal: text('goal').notNull(),
  modelRole: text('model_role').notNull().default('deepSubagent'),
  status: text('status', {
    enum: ['queued', 'running', 'completed', 'failed', 'cancelled'],
  })
    .$type<string>()
    .notNull()
    .default('queued'),
  stepsUsed: integer('steps_used').notNull().default(0),
  maxSteps: integer('max_steps').notNull().default(5),
  summary: text('summary'),
  scratchpadKey: text('scratchpad_key'),
  startedAt: integer('started_at', { mode: 'timestamp_ms' }),
  finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
  error: text('error'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const researchJobArtifacts = sqliteTable('research_job_artifacts', {
  id: text('id').primaryKey(),
  externalId: text('external_id'),
  jobId: text('job_id')
    .notNull()
    .references(() => researchJobs.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  kind: text('kind').notNull().default('note'),
  contentText: text('content_text'),
  s3Key: text('s3_key'),
  createdBy: text('created_by').notNull().default('orchestrator'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

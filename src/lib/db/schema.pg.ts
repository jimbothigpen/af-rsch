import { sql } from 'drizzle-orm';
import {
  apiKeysExtendedPg,
  corePgTables,
  usersExtendedPg,
} from '@agent-fabric/core/db';
import {
  pgTable,
  serial,
  text,
  timestamp,
  integer,
  boolean,
  jsonb,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { Block } from '../types';
import type { SearchSources } from '../agents/search/types';
import type { DBFile, ResearchCitation } from './schema.sqlite';

export const messagesPg = pgTable('messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  externalId: text('external_id').notNull(),
  chatId: uuid('chat_id')
    .notNull()
    .references(() => chatsPg.id, { onDelete: 'cascade' }),
  backendId: text('backend_id').notNull(),
  query: text('query').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  responseBlocks: jsonb('response_blocks')
    .$type<Block[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  agenticDigest: text('agentic_digest'),
  status: text('status', { enum: ['answering', 'completed', 'error'] })
    .notNull()
    .default('answering'),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const chatsPg = pgTable('chats', {
  id: uuid('id').primaryKey().defaultRandom(),
  externalId: text('external_id'),
  userId: uuid('user_id').references(() => usersPg.id, {
    onDelete: 'set null',
  }),
  // Owning session subject, also without a `users` row; read it before `userId`.
  ownerSubject: text('owner_subject'),
  title: text('title').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  sources: jsonb('sources')
    .$type<SearchSources[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  files: jsonb('files')
    .$type<DBFile[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  mcpServerIds: jsonb('mcp_server_ids')
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const uploadFilesPg = pgTable('upload_files', {
  id: uuid('id').primaryKey().defaultRandom(),
  externalId: text('external_id'),
  userId: text('user_id'),
  name: text('name').notNull(),
  mimeType: text('mime_type').notNull().default('application/octet-stream'),
  sizeBytes: integer('size_bytes').notNull().default(0),
  s3Key: text('s3_key'),
  localPath: text('local_path'),
  embeddingModel: text('embedding_model'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const uploadChunksPg = pgTable('upload_chunks', {
  id: serial('id').primaryKey(),
  fileId: uuid('file_id')
    .notNull()
    .references(() => uploadFilesPg.id, { onDelete: 'cascade' }),
  chunkIndex: integer('chunk_index').notNull(),
  content: text('content').notNull(),
  embeddingJson: jsonb('embedding_json').$type<number[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

export const usersPg = usersExtendedPg;

export const researchCollectionsPg = pgTable(
  'research_collections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    externalId: text('external_id'),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    ownerUserId: text('owner_user_id'),
    visibility: text('visibility', { enum: ['private', 'group', 'shared'] })
      .notNull()
      .default('private'),
    allowedGroups: jsonb('allowed_groups')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    tenantId: text('tenant_id').notNull().default('default'),
  },
  (table) => [
    uniqueIndex('research_collections_tenant_id_slug_key').on(
      table.tenantId,
      table.slug,
    ),
  ],
);

export const researchDocumentsPg = pgTable('research_documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  externalId: text('external_id'),
  collectionId: uuid('collection_id')
    .notNull()
    .references(() => researchCollectionsPg.id, { onDelete: 'cascade' }),
  ownerUserId: text('owner_user_id'),
  kind: text('kind', { enum: ['report', 'url', 'file', 'note'] })
    .notNull()
    .default('note'),
  title: text('title').notNull(),
  sourceUrl: text('source_url'),
  canonicalUrl: text('canonical_url'),
  contentHash: text('content_hash').notNull(),
  markdown: text('markdown').notNull(),
  summary: text('summary'),
  tags: jsonb('tags')
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  citations: jsonb('citations')
    .$type<ResearchCitation[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  s3RawKey: text('s3_raw_key'),
  s3MarkdownKey: text('s3_markdown_key'),
  mimeType: text('mime_type'),
  embeddingModel: text('embedding_model'),
  chunkCount: integer('chunk_count').notNull().default(0),
  refreshIntervalHours: integer('refresh_interval_hours'),
  lastCrawledAt: timestamp('last_crawled_at', { withTimezone: true }),
  nextCrawlAt: timestamp('next_crawl_at', { withTimezone: true }),
  crawlStatus: text('crawl_status', {
    enum: ['idle', 'ok', 'unchanged', 'error'],
  })
    .notNull()
    .default('idle'),
  crawlError: text('crawl_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const researchIdempotencyKeysPg = pgTable(
  'rag_idempotency_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: text('tenant_id').notNull().default('default'),
    actorKey: text('actor_key').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => researchDocumentsPg.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex(
      'rag_idempotency_keys_tenant_id_actor_key_idempotency_key_key',
    ).on(table.tenantId, table.actorKey, table.idempotencyKey),
  ],
);

export const researchChunksPg = pgTable('research_chunks', {
  id: serial('id').primaryKey(),
  documentId: uuid('document_id')
    .notNull()
    .references(() => researchDocumentsPg.id, { onDelete: 'cascade' }),
  collectionId: text('collection_id').notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  headingPath: text('heading_path').notNull().default(''),
  content: text('content').notNull(),
  embeddingJson: jsonb('embedding_json').$type<number[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
});

export const apiKeysPg = apiKeysExtendedPg;

export const mcpClientServersPg = pgTable('mcp_client_servers', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  isEnabled: boolean('is_enabled').notNull().default(true),
  authHeaderName: text('auth_header_name').notNull().default(''),
  encryptedAuthHeaderValue: text('encrypted_auth_header_value'),
  allowedTools: jsonb('allowed_tools')
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  allowedGroups: jsonb('allowed_groups')
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  timeoutMs: integer('timeout_ms').notNull().default(30000),
  scope: text('scope').notNull().default('user'),
  ownerSubject: text('owner_subject'),
  isDefaultEnabled: boolean('is_default_enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const researchJobsPg = pgTable('research_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  externalId: text('external_id'),
  chatId: uuid('chat_id').references(() => chatsPg.id, {
    onDelete: 'set null',
  }),
  messageId: uuid('message_id').references(() => messagesPg.id, {
    onDelete: 'set null',
  }),
  userId: uuid('user_id').references(() => usersPg.id, {
    onDelete: 'set null',
  }),
  createdBy: text('created_by').notNull().default(''),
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
  configJson: jsonb('config')
    .$type<Record<string, unknown>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  planJson: jsonb('plan').$type<Record<string, unknown> | null>(),
  sourceRegistryJson: jsonb('source_registry')
    .$type<Record<string, unknown>[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  agenticDigest: text('agentic_digest'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const localUsersPg = corePgTables.localUsers;

export const researchJobSubagentsPg = pgTable('research_job_subagents', {
  id: uuid('id').primaryKey().defaultRandom(),
  externalId: text('external_id'),
  jobId: uuid('job_id')
    .notNull()
    .references(() => researchJobsPg.id, { onDelete: 'cascade' }),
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
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const researchJobArtifactsPg = pgTable('research_job_artifacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  externalId: text('external_id'),
  jobId: uuid('job_id')
    .notNull()
    .references(() => researchJobsPg.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  kind: text('kind').notNull().default('note'),
  contentText: text('content_text'),
  s3Key: text('s3_key'),
  createdBy: text('created_by').notNull().default('orchestrator'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

import { sql } from 'drizzle-orm';
import { corePgTables } from '@agent-fabric/core/db';
import {
  pgTable,
  serial,
  text,
  integer,
  boolean,
  jsonb,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { Block } from '../types';
import type { SearchSources } from '../agents/search/types';
import type { DBFile, ResearchCitation } from './schema.sqlite';

export const messagesPg = pgTable('messages', {
  id: serial('id').primaryKey(),
  messageId: text('message_id').notNull(),
  chatId: text('chat_id').notNull(),
  backendId: text('backend_id').notNull(),
  query: text('query').notNull(),
  createdAt: text('created_at').notNull(),
  responseBlocks: jsonb('response_blocks')
    .$type<Block[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  agenticDigest: text('agentic_digest'),
  status: text('status', { enum: ['answering', 'completed', 'error'] })
    .notNull()
    .default('answering'),
});

export const chatsPg = pgTable('chats', {
  id: text('id').primaryKey(),
  userId: text('user_id'),
  title: text('title').notNull(),
  createdAt: text('created_at').notNull(),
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

export const appConfigPg = pgTable('app_config', {
  key: text('key').primaryKey(),
  value: jsonb('value').$type<Record<string, any>>().notNull(),
  version: integer('version').notNull().default(1),
  updatedAt: text('updated_at').notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const uploadFilesPg = pgTable('upload_files', {
  id: text('id').primaryKey(),
  userId: text('user_id'),
  name: text('name').notNull(),
  mimeType: text('mime_type').notNull().default('application/octet-stream'),
  sizeBytes: integer('size_bytes').notNull().default(0),
  s3Key: text('s3_key'),
  localPath: text('local_path'),
  embeddingModel: text('embedding_model'),
  createdAt: text('created_at').notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const uploadChunksPg = pgTable('upload_chunks', {
  id: serial('id').primaryKey(),
  fileId: text('file_id').notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  content: text('content').notNull(),
  embeddingJson: jsonb('embedding_json').$type<number[]>().notNull(),
  createdAt: text('created_at').notNull(),
});

export const usersPg = pgTable('users', {
  id: text('id').primaryKey(),
  oidcSub: text('oidc_sub').notNull(),
  issuer: text('issuer').notNull(),
  username: text('username').notNull(),
  email: text('email'),
  name: text('name'),
  groups: jsonb('groups')
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  role: text('role', { enum: ['admin', 'user'] })
    .notNull()
    .default('user'),
  preferences: jsonb('preferences')
    .$type<Record<string, any>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  personalization: jsonb('personalization')
    .$type<Record<string, any>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  createdAt: text('created_at').notNull(),
  lastLoginAt: text('last_login_at').notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const userSessionsPg = pgTable('user_sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at').notNull(),
});

export const researchCollectionsPg = pgTable(
  'research_collections',
  {
    id: text('id').primaryKey(),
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
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    tenantId: text('tenant_id').notNull().default('default'),
  },
  (table) => [
    uniqueIndex('idx_research_collections_tenant_slug').on(
      table.tenantId,
      table.slug,
    ),
  ],
);

export const researchDocumentsPg = pgTable('research_documents', {
  id: text('id').primaryKey(),
  collectionId: text('collection_id').notNull(),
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
  lastCrawledAt: text('last_crawled_at'),
  nextCrawlAt: text('next_crawl_at'),
  crawlStatus: text('crawl_status', {
    enum: ['idle', 'ok', 'unchanged', 'error'],
  })
    .notNull()
    .default('idle'),
  crawlError: text('crawl_error'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const researchIdempotencyKeysPg = pgTable(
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

export const researchChunksPg = pgTable('research_chunks', {
  id: serial('id').primaryKey(),
  documentId: text('document_id').notNull(),
  collectionId: text('collection_id').notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  headingPath: text('heading_path').notNull().default(''),
  content: text('content').notNull(),
  embeddingJson: jsonb('embedding_json').$type<number[]>().notNull(),
  createdAt: text('created_at').notNull(),
});

export const apiKeysPg = pgTable('api_keys', {
  id: text('id').primaryKey(),
  userId: text('user_id'),
  name: text('name').notNull(),
  keyPrefix: text('key_prefix').notNull(),
  keyHash: text('key_hash').notNull(),
  scopes: jsonb('scopes')
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  rateLimitRpm: integer('rate_limit_rpm').notNull().default(60),
  expiresAt: text('expires_at'),
  lastUsedAt: text('last_used_at'),
  revokedAt: text('revoked_at'),
  createdAt: text('created_at').notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const mcpClientServersPg = pgTable('mcp_client_servers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  authHeaderName: text('auth_header_name').notNull().default('Authorization'),
  authHeaderEnc: text('auth_header_enc'),
  allowedTools: jsonb('allowed_tools')
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  allowedGroups: jsonb('allowed_groups')
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  timeoutMs: integer('timeout_ms').notNull().default(10000),
  scope: text('scope').notNull().default('global_optional'),
  ownerUserId: text('owner_user_id'),
  defaultEnabled: boolean('default_enabled').notNull().default(false),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const auditLogsPg = pgTable('audit_logs', {
  id: text('id').primaryKey(),
  actor: text('actor'),
  authMethod: text('auth_method'),
  resourceType: text('resource_type'),
  resourceId: text('resource_id'),
  action: text('action').notNull(),
  summary: text('summary'),
  detail: text('detail'),
  tenantId: text('tenant_id').notNull().default('default'),
  createdAt: text('created_at').notNull(),
});

export const researchJobsPg = pgTable('research_jobs', {
  id: text('id').primaryKey(),
  chatId: text('chat_id').notNull(),
  messageId: text('message_id').notNull(),
  userId: text('user_id'),
  status: text('status').notNull().default('queued'),
  effort: text('effort').notNull().default('deep'),
  query: text('query').notNull(),
  configJson: jsonb('config_json')
    .$type<Record<string, any>>()
    .notNull()
    .default(sql`'{}'::jsonb`),
  planJson: jsonb('plan_json').$type<Record<string, any> | null>(),
  sourceRegistryJson: jsonb('source_registry_json')
    .$type<Record<string, any>[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  agenticDigest: text('agentic_digest'),
  error: text('error'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  completedAt: text('completed_at'),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const localUsersPg = corePgTables.localUsers;

export const researchJobSubagentsPg = pgTable('research_job_subagents', {
  id: text('id').primaryKey(),
  jobId: text('job_id').notNull(),
  specialist: text('specialist').notNull(),
  goal: text('goal').notNull(),
  modelRole: text('model_role').notNull().default('deepSubagent'),
  status: text('status').notNull().default('queued'),
  stepsUsed: integer('steps_used').notNull().default(0),
  maxSteps: integer('max_steps').notNull().default(5),
  summary: text('summary'),
  scratchpadKey: text('scratchpad_key'),
  startedAt: text('started_at'),
  finishedAt: text('finished_at'),
  error: text('error'),
});

export const researchJobArtifactsPg = pgTable('research_job_artifacts', {
  id: text('id').primaryKey(),
  jobId: text('job_id').notNull(),
  key: text('key').notNull(),
  kind: text('kind').notNull().default('note'),
  contentText: text('content_text'),
  s3Key: text('s3_key'),
  createdBy: text('created_by').notNull().default('orchestrator'),
  createdAt: text('created_at').notNull(),
});

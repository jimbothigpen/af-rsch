import { sql } from 'drizzle-orm';
import { coreSqliteTables } from '@agent-fabric/core/db';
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
  id: integer('id').primaryKey(),
  messageId: text('messageId').notNull(),
  chatId: text('chatId').notNull(),
  backendId: text('backendId').notNull(),
  query: text('query').notNull(),
  createdAt: text('createdAt').notNull(),
  responseBlocks: text('responseBlocks', { mode: 'json' })
    .$type<Block[]>()
    .default(sql`'[]'`),
  agenticDigest: text('agenticDigest'),
  status: text('status', { enum: ['answering', 'completed', 'error'] }).default(
    'answering',
  ),
});

export const chats = sqliteTable('chats', {
  id: text('id').primaryKey(),
  userId: text('userId'),
  title: text('title').notNull(),
  createdAt: text('createdAt').notNull(),
  sources: text('sources', {
    mode: 'json',
  })
    .$type<SearchSources[]>()
    .default(sql`'[]'`),
  files: text('files', { mode: 'json' })
    .$type<DBFile[]>()
    .default(sql`'[]'`),
  mcpServerIds: text('mcpServerIds', { mode: 'json' })
    .$type<string[]>()
    .default(sql`'[]'`),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const appConfig = sqliteTable('app_config', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<Record<string, any>>().notNull(),
  version: integer('version').notNull().default(1),
  updatedAt: text('updatedAt').notNull(),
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
  createdAt: text('createdAt').notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const uploadChunks = sqliteTable('upload_chunks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  fileId: text('fileId').notNull(),
  chunkIndex: integer('chunkIndex').notNull(),
  content: text('content').notNull(),
  embedding: text('embedding', { mode: 'json' }).$type<number[]>().notNull(),
  createdAt: text('createdAt').notNull(),
});

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  oidcSub: text('oidcSub').notNull(),
  issuer: text('issuer').notNull(),
  username: text('username').notNull(),
  email: text('email'),
  name: text('name'),
  groups: text('groups', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  role: text('role', { enum: ['admin', 'user'] })
    .notNull()
    .default('user'),
  preferences: text('preferences', { mode: 'json' })
    .$type<Record<string, any>>()
    .notNull()
    .default(sql`'{}'`),
  personalization: text('personalization', { mode: 'json' })
    .$type<Record<string, any>>()
    .notNull()
    .default(sql`'{}'`),
  createdAt: text('createdAt').notNull(),
  lastLoginAt: text('lastLoginAt').notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const userSessions = sqliteTable('user_sessions', {
  id: text('id').primaryKey(),
  userId: text('userId').notNull(),
  expiresAt: text('expiresAt').notNull(),
  createdAt: text('createdAt').notNull(),
});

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
    createdAt: text('createdAt').notNull(),
    updatedAt: text('updatedAt').notNull(),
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
  lastCrawledAt: text('lastCrawledAt'),
  nextCrawlAt: text('nextCrawlAt'),
  crawlStatus: text('crawlStatus', {
    enum: ['idle', 'ok', 'unchanged', 'error'],
  })
    .notNull()
    .default('idle'),
  crawlError: text('crawlError'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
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
  createdAt: text('createdAt').notNull(),
});

export const apiKeys = sqliteTable('api_keys', {
  id: text('id').primaryKey(),
  userId: text('userId'),
  name: text('name').notNull(),
  keyPrefix: text('keyPrefix').notNull(),
  keyHash: text('keyHash').notNull(),
  scopes: text('scopes', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  rateLimitRpm: integer('rateLimitRpm').notNull().default(60),
  expiresAt: text('expiresAt'),
  lastUsedAt: text('lastUsedAt'),
  revokedAt: text('revokedAt'),
  createdAt: text('createdAt').notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const mcpClientServers = sqliteTable('mcp_client_servers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  authHeaderName: text('authHeaderName').notNull().default('Authorization'),
  authHeaderEnc: text('authHeaderEnc'),
  allowedTools: text('allowedTools', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  allowedGroups: text('allowedGroups', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  timeoutMs: integer('timeoutMs').notNull().default(10000),
  scope: text('scope').notNull().default('global_optional'),
  ownerUserId: text('ownerUserId'),
  defaultEnabled: integer('defaultEnabled', { mode: 'boolean' })
    .notNull()
    .default(false),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const auditLogs = sqliteTable('audit_logs', {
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

export const researchJobs = sqliteTable('research_jobs', {
  id: text('id').primaryKey(),
  chatId: text('chatId').notNull(),
  messageId: text('messageId').notNull(),
  userId: text('userId'),
  status: text('status').notNull().default('queued'),
  effort: text('effort').notNull().default('deep'),
  query: text('query').notNull(),
  configJson: text('configJson', { mode: 'json' })
    .$type<Record<string, any>>()
    .notNull()
    .default(sql`'{}'`),
  planJson: text('planJson', { mode: 'json' }).$type<Record<string, any> | null>(),
  sourceRegistryJson: text('sourceRegistryJson', { mode: 'json' })
    .$type<Record<string, any>[]>()
    .notNull()
    .default(sql`'[]'`),
  agenticDigest: text('agenticDigest'),
  error: text('error'),
  createdAt: text('createdAt').notNull(),
  updatedAt: text('updatedAt').notNull(),
  completedAt: text('completedAt'),
  tenantId: text('tenant_id').notNull().default('default'),
});

export const localUsers = coreSqliteTables.localUsers;

export const researchJobSubagents = sqliteTable('research_job_subagents', {
  id: text('id').primaryKey(),
  jobId: text('jobId').notNull(),
  specialist: text('specialist').notNull(),
  goal: text('goal').notNull(),
  modelRole: text('modelRole').notNull().default('deepSubagent'),
  status: text('status').notNull().default('queued'),
  stepsUsed: integer('stepsUsed').notNull().default(0),
  maxSteps: integer('maxSteps').notNull().default(5),
  summary: text('summary'),
  scratchpadKey: text('scratchpadKey'),
  startedAt: text('startedAt'),
  finishedAt: text('finishedAt'),
  error: text('error'),
});

export const researchJobArtifacts = sqliteTable('research_job_artifacts', {
  id: text('id').primaryKey(),
  jobId: text('jobId').notNull(),
  key: text('key').notNull(),
  kind: text('kind').notNull().default('note'),
  contentText: text('contentText'),
  s3Key: text('s3Key'),
  createdBy: text('createdBy').notNull().default('orchestrator'),
  createdAt: text('createdAt').notNull(),
});

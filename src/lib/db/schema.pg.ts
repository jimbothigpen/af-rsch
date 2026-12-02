import { sql } from 'drizzle-orm';
import {
  pgTable,
  serial,
  text,
  integer,
  jsonb,
} from 'drizzle-orm/pg-core';
import type { Block } from '../types';
import type { SearchSources } from '../agents/search/types';
import type { DBFile } from './schema.sqlite';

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
});

export const appConfigPg = pgTable('app_config', {
  key: text('key').primaryKey(),
  value: jsonb('value').$type<Record<string, any>>().notNull(),
  version: integer('version').notNull().default(1),
  updatedAt: text('updated_at').notNull(),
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
});

export const userSessionsPg = pgTable('user_sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at').notNull(),
});

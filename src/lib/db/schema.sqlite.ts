import { sql } from 'drizzle-orm';
import { text, integer, sqliteTable } from 'drizzle-orm/sqlite-core';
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
});

export const appConfig = sqliteTable('app_config', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<Record<string, any>>().notNull(),
  version: integer('version').notNull().default(1),
  updatedAt: text('updatedAt').notNull(),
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
});

export const uploadChunks = sqliteTable('upload_chunks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  fileId: text('fileId').notNull(),
  chunkIndex: integer('chunkIndex').notNull(),
  content: text('content').notNull(),
  embedding: text('embedding', { mode: 'json' }).$type<number[]>().notNull(),
  createdAt: text('createdAt').notNull(),
});

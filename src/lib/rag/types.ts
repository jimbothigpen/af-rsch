import type { ResearchCitation } from '../db/schema.sqlite';

export type CollectionVisibility = 'private' | 'group' | 'shared';
export type ResearchDocKind = 'report' | 'url' | 'file' | 'note';
export type ResearchCrawlStatus = 'idle' | 'ok' | 'unchanged' | 'error';

export type ResearchCollectionRecord = {
  id: string;
  slug: string;
  name: string;
  description: string;
  ownerUserId: string | null;
  visibility: CollectionVisibility;
  allowedGroups: string[];
  tenantId?: string;
  createdAt: string;
  updatedAt: string;
  documentCount?: number;
};

export type ResearchDocumentRecord = {
  id: string;
  collectionId: string;
  ownerUserId: string | null;
  kind: ResearchDocKind;
  title: string;
  sourceUrl: string | null;
  canonicalUrl: string | null;
  contentHash: string;
  markdown: string;
  summary: string | null;
  tags: string[];
  citations: ResearchCitation[];
  s3RawKey: string | null;
  s3MarkdownKey: string | null;
  mimeType: string | null;
  embeddingModel: string | null;
  chunkCount: number;
  refreshIntervalHours: number | null;
  lastCrawledAt: string | null;
  nextCrawlAt: string | null;
  crawlStatus: ResearchCrawlStatus;
  crawlError: string | null;
  tenantId?: string;
  createdAt: string;
  updatedAt: string;
};

export type ResearchChunkRecord = {
  id?: number;
  documentId: string;
  collectionId: string;
  chunkIndex: number;
  headingPath: string;
  content: string;
  embedding: number[];
  createdAt?: string;
};

export type RagActor = {
  userId: string | null;
  /** Stable subject identifier for ownership checks when userId is null (e.g. `key:<keyId>`). */
  subject?: string | null;
  keyId?: string | null;
  /** Granted scopes when authenticated via API key. */
  scopes?: readonly string[];
  groups: string[];
  role: 'admin' | 'user';
  oidcEnabled: boolean;
  /** Tenant scope; defaults to `'default'`. */
  tenantId?: string;
};

export type RagSearchHit = {
  documentId: string;
  collectionId: string;
  collectionSlug: string;
  collectionName: string;
  title: string;
  kind: ResearchDocKind;
  headingPath: string;
  sourceUrl: string | null;
  content: string;
  tags: string[];
  score: number;
  updatedAt: string;
};

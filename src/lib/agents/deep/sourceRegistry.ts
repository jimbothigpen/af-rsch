import crypto from 'crypto';
import type { Chunk } from '@/lib/types';
import type { SourceRegistryEntry } from './types';

/**
 * Canonicalizes a URL for deduplication across concurrent subagents.
 * Strips tracking parameters, fragments, and trailing slashes while preserving path/query meaning.
 */
export function normalizeSourceUrl(rawUrl?: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    u.hash = '';
    // Strip common tracking params
    const dropParams = [
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
      'fbclid',
      'gclid',
      'ref',
      'mc_cid',
      'mc_eid',
    ];
    for (const p of dropParams) {
      u.searchParams.delete(p);
    }
    u.searchParams.sort();
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol.toLowerCase()}//${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ''}${pathname}${u.search}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

/**
 * Per-job canonical source registry.
 * Guarantees deterministic, collision-free 1-based citation numbers ([1], [2], ...)
 * shared across all concurrent subagents and the final Writer.
 */
export class SourceRegistry {
  private readonly byKey = new Map<string, SourceRegistryEntry>();
  private readonly ordered: SourceRegistryEntry[] = [];

  register(chunk: Chunk): number {
    const rawUrl =
      typeof chunk.metadata?.url === 'string' ? chunk.metadata.url : '';
    const canonical = normalizeSourceUrl(rawUrl);
    const dedupKey = canonical
      ? `url:${canonical}`
      : `hash:${crypto
          .createHash('sha1')
          .update(`${chunk.metadata?.title || ''}\n${(chunk.content || '').slice(0, 512)}`)
          .digest('hex')}`;

    const existing = this.byKey.get(dedupKey);
    if (existing) {
      // Keep richer content if the new scrape/snippet is substantially longer
      if ((chunk.content || '').length > existing.content.length) {
        existing.content = chunk.content;
      }
      if (!existing.title && chunk.metadata?.title) {
        existing.title = String(chunk.metadata.title);
      }
      existing.metadata = {
        ...existing.metadata,
        ...chunk.metadata,
        citationId: existing.citationId,
      };
      return existing.citationId;
    }

    const citationId = this.ordered.length + 1;
    const entry: SourceRegistryEntry = {
      citationId,
      canonicalUrl: canonical || dedupKey,
      title: String(chunk.metadata?.title || rawUrl || `Source ${citationId}`),
      url: rawUrl,
      content: chunk.content || '',
      metadata: {
        ...(chunk.metadata || {}),
        citationId,
      },
    };
    this.byKey.set(dedupKey, entry);
    this.ordered.push(entry);
    return citationId;
  }

  registerMany(chunks: Chunk[]): number[] {
    return chunks.map((c) => this.register(c));
  }

  getByCitationId(citationId: number): SourceRegistryEntry | undefined {
    return this.ordered[citationId - 1];
  }

  getAll(): SourceRegistryEntry[] {
    return this.ordered.slice();
  }

  size(): number {
    return this.ordered.length;
  }

  toChunks(): Chunk[] {
    return this.ordered.map((entry) => ({
      content: entry.content,
      metadata: {
        ...entry.metadata,
        title: entry.title,
        url: entry.url,
        citationId: entry.citationId,
      },
    }));
  }

  toJSON(): Record<string, unknown>[] {
    return this.ordered.map((e) => ({
      citationId: e.citationId,
      title: e.title,
      url: e.url,
      canonicalUrl: e.canonicalUrl,
    }));
  }
}

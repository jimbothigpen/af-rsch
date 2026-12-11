import { getEnvOrFile } from '@/lib/config/env';
import type {
  ProviderSearchResponse,
  SearchProvider,
  SearchQueryOptions,
  SearchResult,
} from './types';

const DEFAULT_BRAVE_URL = 'https://api.search.brave.com/res/v1/web/search';
const SEARCH_TIMEOUT_MS = 10000;
const MAX_COUNT = 20;

const FRESHNESS: Record<
  NonNullable<SearchQueryOptions['time_range']>,
  string
> = {
  day: 'pd',
  week: 'pw',
  month: 'pm',
  year: 'py',
};

export function getBraveSearchApiKey(): string {
  return (getEnvOrFile('BRAVE_SEARCH_API_KEY', '') || '').trim();
}

export function getBraveSearchUrl(): string {
  return (
    (getEnvOrFile('BRAVE_SEARCH_API_URL', '') || '').trim() ||
    DEFAULT_BRAVE_URL
  );
}

interface BraveWebResult {
  title?: string;
  url?: string;
  description?: string;
  age?: string;
  profile?: { name?: string };
}

/**
 * Brave Search API adapter (keyed, JSON). Requires `BRAVE_SEARCH_API_KEY`;
 * `BRAVE_SEARCH_API_URL` overrides the endpoint for compatible gateways.
 * Brave has no `engines`/`categories` concept, so those options are ignored.
 */
export function createBraveProvider(): SearchProvider {
  return {
    id: 'brave',
    async search(
      query: string,
      opts?: SearchQueryOptions,
    ): Promise<ProviderSearchResponse> {
      const apiKey = getBraveSearchApiKey();
      if (!apiKey) {
        throw new Error(
          'Brave search is not configured (BRAVE_SEARCH_API_KEY is empty)',
        );
      }

      const page = Math.max(1, Math.min(10, Math.floor(opts?.pageno ?? 1)));
      const url = new URL(getBraveSearchUrl());
      url.searchParams.set('q', query);
      url.searchParams.set('count', String(MAX_COUNT));
      if (page > 1) url.searchParams.set('offset', String((page - 1) * MAX_COUNT));
      if (opts?.time_range) {
        url.searchParams.set('freshness', FRESHNESS[opts.time_range]);
      }
      if (opts?.language) {
        url.searchParams.set('search_lang', opts.language);
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        SEARCH_TIMEOUT_MS,
      );

      try {
        const res = await fetch(url, {
          headers: {
            Accept: 'application/json',
            'X-Subscription-Token': apiKey,
          },
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Brave search error: HTTP ${res.status}`);
        }
        const data = await res.json();
        const web = Array.isArray(data?.web?.results)
          ? (data.web.results as BraveWebResult[])
          : [];
        const results: SearchResult[] = [];
        for (const item of web) {
          if (!item?.url) continue;
          results.push({
            title: (item.title || item.url).trim(),
            url: item.url,
            content: item.description || '',
            ...(item.profile?.name ? { author: item.profile.name } : {}),
            engines: ['brave'],
          });
        }
        return { results, suggestions: [] };
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          throw new Error('Brave search timed out');
        }
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }
    },
  };
}
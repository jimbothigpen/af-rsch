import { SafeFetchError } from '@agent-fabric/core/net';
import { getSearxngURL } from '@/lib/config/serverRegistry';
import { getJsonMaxBytes, readJsonCapped } from '@/lib/utils/httpBody';
import { safeFetchService } from '@/lib/utils/urlSecurity';
import type {
  ProviderSearchResponse,
  SearchProvider,
  SearchQueryOptions,
} from './types';

const SEARCH_TIMEOUT_MS = 10000;

/**
 * Self-hosted SearXNG JSON API. Requires `AF_RSCH_SEARXNG_API_URL` (or the
 * `search.searxngURL` runtime config); responses are passed through unchanged.
 */
export function createSearxngProvider(): SearchProvider {
  return {
    id: 'searxng',
    async search(query: string, opts?: SearchQueryOptions) {
      const searxngURL = getSearxngURL();
      if (!searxngURL) {
        throw new Error('SearXNG is not configured (AF_RSCH_SEARXNG_API_URL is empty)');
      }

      const url = new URL(`${searxngURL}/search?format=json`);
      url.searchParams.append('q', query);

      if (opts) {
        Object.keys(opts).forEach((key) => {
          if (key === 'skipPiiScrub') return;
          const value = opts[key as keyof SearchQueryOptions];
          if (value === undefined) return;
          if (Array.isArray(value)) {
            url.searchParams.append(key, value.join(','));
            return;
          }
          url.searchParams.append(key, String(value));
        });
      }

      try {
        const res = await safeFetchService(url.toString(), {
          timeoutMs: SEARCH_TIMEOUT_MS,
          maxBytes: getJsonMaxBytes(),
        });
        if (!res.ok) {
          throw new Error(`SearXNG error: ${res.statusText}`);
        }
        const data = (await readJsonCapped(
          res,
          getJsonMaxBytes(),
          'SearXNG',
        )) as { results?: unknown; suggestions?: unknown };
        return {
          results: Array.isArray(data?.results) ? data.results : [],
          suggestions: Array.isArray(data?.suggestions) ? data.suggestions : [],
        } satisfies ProviderSearchResponse;
      } catch (err: unknown) {
        if (
          (err instanceof Error && err.name === 'AbortError') ||
          (err instanceof SafeFetchError && err.code === 'timeout')
        ) {
          throw new Error(
            'no search engine answered, try again (SearXNG search timed out)',
          );
        }
        throw err;
      }
    },
  };
}
import { getSearxngURL } from '@/lib/config/serverRegistry';
import { getEnvBool, getEnvOrFile } from '@/lib/config/env';
import { scrubPii } from '@/lib/models/piiGuard';
import { getActivePipelineTrace } from '@/lib/telemetry/traceCollector';
import { createBraveProvider, getBraveSearchApiKey } from './brave';
import { createSearxngProvider } from './searxng';
import type {
  ProviderSearchResponse,
  SearchProvider,
  SearchProviderId,
  SearchQueryOptions,
} from './types';

export type { SearchProvider, SearchProviderId, SearchQueryOptions, SearchQueryOptions as SearxngSearchOptions } from './types';
export type { SearchResult as SearxngSearchResult } from './types';
export { getBraveSearchApiKey, getBraveSearchUrl } from './brave';

const searxngProvider = createSearxngProvider();
const braveProvider = createBraveProvider();

export function getConfiguredProviderId(): SearchProviderId | 'auto' {
  const raw = (getEnvOrFile('SEARCH_PROVIDER', '') || '').trim().toLowerCase();
  if (raw === 'searxng' || raw === 'brave') return raw;
  return 'auto';
}

/**
 * Resolves the active search provider.
 *
 * `SEARCH_PROVIDER=auto` (default) prefers a configured SearXNG instance, then
 * a Brave API key, so SearXNG is optional but still wins when present.
 * Explicit `searxng`/`brave` selections fail loudly when their config is
 * missing instead of silently switching providers.
 */
export function resolveSearchProvider(): SearchProvider {
  const requested = getConfiguredProviderId();

  if (requested === 'searxng') {
    if (!getSearxngURL()) {
      throw new Error(
        'SEARCH_PROVIDER=searxng but SEARXNG_API_URL is not configured',
      );
    }
    return searxngProvider;
  }

  if (requested === 'brave') {
    if (!getBraveSearchApiKey()) {
      throw new Error(
        'SEARCH_PROVIDER=brave but BRAVE_SEARCH_API_KEY is not configured',
      );
    }
    return braveProvider;
  }

  if (getSearxngURL()) return searxngProvider;
  if (getBraveSearchApiKey()) return braveProvider;

  throw new Error(
    'No search provider configured: set SEARXNG_API_URL (self-hosted) or BRAVE_SEARCH_API_KEY (hosted API)',
  );
}

export interface WebSearchResponse extends ProviderSearchResponse {
  piiRedacted: boolean;
  piiEntityTypes: string[];
}

/**
 * Provider-agnostic web search with outbound PII scrubbing applied once, before
 * the query reaches whichever backend is active.
 */
export async function searchWeb(
  query: string,
  opts?: SearchQueryOptions,
): Promise<WebSearchResponse> {
  let effectiveQuery = query;
  let piiRedacted = false;
  let piiEntityTypes: string[] = [];

  const activeTrace = getActivePipelineTrace();
  const shouldScrubPii =
    !opts?.skipPiiScrub &&
    (activeTrace
      ? activeTrace.piiScrubEnabled
      : getEnvBool('PII_GUARD_DEFAULT_ON', false));

  if (shouldScrubPii) {
    const scrub = await scrubPii(query);
    effectiveQuery = scrub.text;
    piiRedacted = scrub.redacted;
    piiEntityTypes = scrub.entityTypes;
    if (scrub.redacted) {
      activeTrace?.recordPiiRedaction(scrub.entityTypes);
    }
  }

  const provider = resolveSearchProvider();
  const response = await provider.search(effectiveQuery, opts);
  return {
    results: response.results,
    suggestions: response.suggestions ?? [],
    piiRedacted,
    piiEntityTypes,
  };
}
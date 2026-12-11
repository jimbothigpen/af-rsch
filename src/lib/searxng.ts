/**
 * Back-compat surface for the web search layer.
 *
 * Search is provider-agnostic now (`src/lib/search/providers/`): SearXNG is
 * optional and a Brave API adapter is available. `searchSearxng` remains as an
 * alias of the provider-agnostic `searchWeb` so existing callers keep working.
 */
import { searchWeb } from './search/providers';

export type {
  SearchProvider,
  SearchProviderId,
  SearchQueryOptions as SearxngSearchOptions,
  SearxngSearchResult,
} from './search/providers';

export const searchSearxng = searchWeb;
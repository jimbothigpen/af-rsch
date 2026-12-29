import { SafeFetchError, safeFetch } from '@agent-fabric/core/net';
import { getEnvOrFile } from '@/lib/config/env';
import { getJsonMaxBytes, readJsonCapped } from '@/lib/utils/httpBody';
import type {
  ProviderSearchResponse,
  SearchProvider,
  SearchQueryOptions,
  SearchResult,
} from './types';

const DEFAULT_BRAVE_URL = 'https://api.search.brave.com/res/v1/web/search';
const SEARCH_TIMEOUT_MS = 10000;
const MAX_COUNT = 20;
/** Brave's `offset` query param is a zero-based page index, capped at 9. */
const MAX_PAGE_INDEX = 9;

const FRESHNESS: Record<
  NonNullable<SearchQueryOptions['time_range']>,
  string
> = {
  day: 'pd',
  week: 'pw',
  month: 'pm',
  year: 'py',
};

/** Codes accepted by Brave's `search_lang` parameter. */
const BRAVE_LANGUAGES = new Set([
  'ar', 'eu', 'bn', 'bg', 'ca', 'zh-hans', 'zh-hant', 'hr', 'cs', 'da',
  'nl', 'en', 'en-gb', 'et', 'fi', 'fr', 'de', 'el', 'gu', 'he', 'hi',
  'hu', 'is', 'it', 'ja', 'kn', 'ko', 'lv', 'lt', 'ms', 'ml', 'mr', 'nb',
  'pl', 'pt-br', 'pt-pt', 'pa', 'ro', 'ru', 'sr', 'sk', 'sl', 'es', 'sv',
  'ta', 'te', 'th', 'tr', 'uk', 'vi',
]);

const LANGUAGE_ALIASES: Record<string, string> = {
  zh: 'zh-hans',
  'zh-cn': 'zh-hans',
  'zh-sg': 'zh-hans',
  'zh-tw': 'zh-hant',
  'zh-hk': 'zh-hant',
  pt: 'pt-br',
  'en-us': 'en',
  'nb-no': 'nb',
  no: 'nb',
};

/**
 * Maps a caller language (e.g. `en`, `en-US`, `all`) onto a Brave
 * `search_lang` code. Unsupported values (including `all`) are dropped rather
 * than sent, so Brave applies its own default.
 */
export function mapBraveLanguage(
  language: string | undefined,
): string | undefined {
  if (!language) return undefined;
  const raw = language.trim().toLowerCase();
  if (!raw || raw === 'all' || raw === 'auto') return undefined;
  const normalized = LANGUAGE_ALIASES[raw] ?? raw;
  return BRAVE_LANGUAGES.has(normalized) ? normalized : undefined;
}

export function getBraveSearchApiKey(): string {
  return (getEnvOrFile('AF_RSCH_BRAVE_SEARCH_API_KEY', '') || '').trim();
}

export function getBraveSearchUrl(): string {
  const raw = (getEnvOrFile('AF_RSCH_BRAVE_SEARCH_API_URL', '') || '').trim();
  if (!raw) return DEFAULT_BRAVE_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('AF_RSCH_BRAVE_SEARCH_API_URL is not a valid URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('AF_RSCH_BRAVE_SEARCH_API_URL must use https');
  }
  return parsed.toString();
}

interface BraveWebResult {
  title?: string;
  url?: string;
  description?: string;
  age?: string;
  profile?: { name?: string };
}

/**
 * Brave Search API adapter (keyed, JSON). Requires `AF_RSCH_BRAVE_SEARCH_API_KEY`;
 * `AF_RSCH_BRAVE_SEARCH_API_URL` overrides the endpoint for compatible gateways (https
 * only). Brave has no `engines`/`categories` concept, so those options are
 * ignored — image/video searches therefore return no results on a Brave-only
 * deployment.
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
          'Brave search is not configured (AF_RSCH_BRAVE_SEARCH_API_KEY is empty)',
        );
      }

      const page = Math.max(1, Math.min(10, Math.floor(opts?.pageno ?? 1)));
      const pageIndex = Math.min(MAX_PAGE_INDEX, page - 1);
      const url = new URL(getBraveSearchUrl());
      url.searchParams.set('q', query);
      url.searchParams.set('count', String(MAX_COUNT));
      if (pageIndex > 0) url.searchParams.set('offset', String(pageIndex));
      if (opts?.time_range) {
        url.searchParams.set('freshness', FRESHNESS[opts.time_range]);
      }
      const language = mapBraveLanguage(opts?.language);
      if (language) url.searchParams.set('search_lang', language);

      try {
        const res = await safeFetch(url.toString(), {
          headers: {
            Accept: 'application/json',
            'X-Subscription-Token': apiKey,
          },
          timeoutMs: SEARCH_TIMEOUT_MS,
          maxBytes: getJsonMaxBytes(),
          allowPrivate: false,
          // Never follow a redirect: the subscription token must not travel to
          // a location chosen by a compromised endpoint or gateway.
          maxRedirects: 0,
        });
        if (!res.ok) {
          throw new Error(`Brave search error: HTTP ${res.status}`);
        }
        const data = (await readJsonCapped(res, getJsonMaxBytes(), 'Brave')) as {
          web?: { results?: BraveWebResult[] };
        };
        const results: SearchResult[] = [];
        for (const item of data?.web?.results ?? []) {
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
      } catch (err: unknown) {
        if (
          (err instanceof Error && err.name === 'AbortError') ||
          (err instanceof SafeFetchError && err.code === 'timeout')
        ) {
          throw new Error('Brave search timed out');
        }
        throw err;
      }
    },
  };
}
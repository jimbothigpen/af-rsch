import { getSearxngURL } from './config/serverRegistry';
import { getEnvBool } from './config/env';
import { scrubPii } from './models/piiGuard';
import { getActivePipelineTrace } from './telemetry/traceCollector';

export interface SearxngSearchOptions {
  categories?: string[];
  engines?: string[];
  language?: string;
  pageno?: number;
  time_range?: 'day' | 'week' | 'month' | 'year';
  skipPiiScrub?: boolean;
}

export interface SearxngSearchResult {
  title: string;
  url: string;
  img_src?: string;
  thumbnail_src?: string;
  thumbnail?: string;
  content?: string;
  author?: string;
  iframe_src?: string;
  publishedDate?: string;
  engines?: string[];
  category?: string;
  score?: number;
}

export const searchSearxng = async (
  query: string,
  opts?: SearxngSearchOptions,
) => {
  const searxngURL = getSearxngURL();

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

  const url = new URL(`${searxngURL}/search?format=json`);
  url.searchParams.append('q', effectiveQuery);

  if (opts) {
    Object.keys(opts).forEach((key) => {
      if (key === 'skipPiiScrub') return;
      const value = opts[key as keyof SearxngSearchOptions];
      if (value === undefined) return;
      if (Array.isArray(value)) {
        url.searchParams.append(key, value.join(','));
        return;
      }
      url.searchParams.append(key, String(value));
    });
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`SearXNG error: ${res.statusText}`);
    }

    const data = await res.json();

    const results: SearxngSearchResult[] = data.results;
    const suggestions: string[] = data.suggestions;

    return { results, suggestions, piiRedacted, piiEntityTypes };
  } catch (err: any) {
    if (err.name === 'AbortError') {
      throw new Error('SearXNG search timed out');
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
};

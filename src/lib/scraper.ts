import crypto from 'node:crypto';
import { cacheGet, cacheSet } from './cache';
import { errorFields, logger } from './logger';
import { validateScrapeUrl } from './utils/urlSecurity';
import { getActivePipelineTrace } from './telemetry/traceCollector';
import { getScrapingConfig } from './scraper/config';
import { Crawl4AIScraper } from './scraper/crawl4ai';
import { FetchScraper } from './scraper/fetchScraper';
import {
  isPlaywrightAvailable,
  PlaywrightScraper,
} from './scraper/playwrightScraper';
import {
  ScrapeOptions,
  ScraperBackend,
  ScraperProvider,
  ScrapeResult,
} from './scraper/types';

export type {
  Crawl4AIMarkdownMode,
  ScrapeOptions,
  ScraperBackend,
  ScraperProvider,
  ScrapeResult,
  ScrapingConfig,
} from './scraper/types';
export {
  getRedactedScrapingConfig,
  getScrapingConfig,
  saveScrapingConfig,
} from './scraper/config';
export { Crawl4AIScraper, testCrawl4AIHealth } from './scraper/crawl4ai';
export { FetchScraper } from './scraper/fetchScraper';
export { PlaywrightScraper } from './scraper/playwrightScraper';

const crawl4aiProvider = new Crawl4AIScraper();
const playwrightProvider = new PlaywrightScraper();
const fetchProvider = new FetchScraper();

function getProviderOrder(
  primary: ScraperBackend,
  failOpen: boolean,
): ScraperProvider[] {
  if (!failOpen) {
    if (primary === 'crawl4ai') return [crawl4aiProvider];
    if (primary === 'playwright') return [playwrightProvider];
    return [fetchProvider];
  }

  if (primary === 'crawl4ai') {
    return isPlaywrightAvailable()
      ? [crawl4aiProvider, playwrightProvider, fetchProvider]
      : [crawl4aiProvider, fetchProvider];
  }
  if (primary === 'playwright') {
    return [playwrightProvider, fetchProvider];
  }
  return [fetchProvider];
}

function buildCacheKey(url: string, backend: ScraperBackend, mode: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${backend}:${mode}:${url}`)
    .digest('hex')
    .slice(0, 32);
  return `scrape:v1:${hash}`;
}

class Scraper {
  static async scrapeRich(
    url: string,
    opts?: ScrapeOptions,
  ): Promise<ScrapeResult> {
    const urlCheck = await validateScrapeUrl(url);
    if (!urlCheck.allowed) {
      return {
        title: 'Blocked URL',
        markdown: `Blocked: ${urlCheck.reason ?? 'Destination not allowed.'}`,
        text: `Blocked: ${urlCheck.reason ?? 'Destination not allowed.'}`,
        content: `# ${url}\n\nBlocked: ${urlCheck.reason ?? 'Destination not allowed.'}`,
        backend: 'blocked',
        metadata: {
          url,
        },
      };
    }

    const normalizedUrl = urlCheck.normalizedUrl || url;
    const cfg = getScrapingConfig();
    const desiredBackend = opts?.backendOverride || cfg.backend;
    const mode = opts?.markdownMode || cfg.markdownMode;
    const cacheKey = buildCacheKey(normalizedUrl, desiredBackend, mode);

    if (!opts?.bypassCache && cfg.cacheTtlSeconds > 0) {
      const cached = await cacheGet<ScrapeResult>(cacheKey);
      if (cached && cached.content) {
        return {
          ...cached,
          cached: true,
        };
      }
    }

    const providers = getProviderOrder(desiredBackend, cfg.failOpenFallback);
    const errors: string[] = [];

    for (let i = 0; i < providers.length; i++) {
      const provider = providers[i];
      if (provider.name === 'crawl4ai' && !cfg.crawl4aiUrl) {
        errors.push('crawl4ai: AF_RSCH_CRAWL4AI_URL not configured');
        continue;
      }

      try {
        const result = await provider.scrape(normalizedUrl, {
          ...opts,
          markdownMode: mode,
          timeoutMs: opts?.timeoutMs ?? cfg.timeoutMs,
        });
        if (i > 0 && errors.length > 0) {
          result.metadata = {
            ...result.metadata,
            fallbackReason: errors.join('; '),
          };
        }

        if (cfg.cacheTtlSeconds > 0 && !result.pdfBuffer) {
          await cacheSet(
            cacheKey,
            {
              ...result,
              rawHtml: undefined,
            },
            cfg.cacheTtlSeconds,
          );
        }

        getActivePipelineTrace()?.recordScraperBackend(result.backend);
        return result;
      } catch (err: any) {
        const msg = `${provider.name}: ${err?.message || String(err)}`;
        errors.push(msg);
        logger.warn('scraper provider failed', {
          provider: provider.name,
          ...errorFields(err),
        });
      }
    }

    return {
      title: 'Failed to scrape',
      markdown: `Error scraping content: ${errors.join('; ') || 'Unknown error'}`,
      text: `Error scraping content: ${errors.join('; ') || 'Unknown error'}`,
      content: `# ${normalizedUrl}\n\nError scraping content.`,
      backend: 'error',
      metadata: {
        url: normalizedUrl,
        fallbackReason: errors.join('; '),
      },
    };
  }

  static async scrape(
    url: string,
    opts?: ScrapeOptions,
  ): Promise<{ content: string; title: string }> {
    const res = await this.scrapeRich(url, opts);
    return {
      title: res.title,
      content: res.content,
    };
  }
}

export default Scraper;

import configManager from '../config';
import { getEnvBool, getEnvInt, getEnvOrFile } from '../config/env';
import { mergeRedactedConfig, redactConfigObject } from '../config/secrets';
import {
  Crawl4AIMarkdownMode,
  ScraperBackend,
  ScrapingConfig,
} from './types';

function normalizeBackend(
  raw: string | undefined,
  crawl4aiUrl: string,
): ScraperBackend {
  const val = (raw || '').trim().toLowerCase();
  if (val === 'crawl4ai' || val === 'playwright' || val === 'fetch') {
    return val;
  }
  // Built-in fetch is the zero-dependency default: it needs no external
  // service and no Chromium. A configured Crawl4AI URL still wins, and
  // Playwright remains explicitly selectable.
  return crawl4aiUrl ? 'crawl4ai' : 'fetch';
}

function normalizeMarkdownMode(raw: string | undefined): Crawl4AIMarkdownMode {
  return (raw || '').trim().toLowerCase() === 'raw' ? 'raw' : 'fit';
}

export function getEnvScrapingDefaults(): ScrapingConfig {
  const crawl4aiUrl = (getEnvOrFile('AF_RSCH_CRAWL4AI_URL') || '').trim().replace(/\/+$/, '');
  const crawl4aiApiToken = (getEnvOrFile('AF_RSCH_CRAWL4AI_API_TOKEN') || '').trim();
  const backend = normalizeBackend(getEnvOrFile('AF_RSCH_SCRAPER_BACKEND'), crawl4aiUrl);
  const markdownMode = normalizeMarkdownMode(
    getEnvOrFile('AF_RSCH_CRAWL4AI_MARKDOWN_MODE'),
  );
  const timeoutMs = Math.max(
    3000,
    Math.min(120000, getEnvInt('AF_RSCH_CRAWL4AI_TIMEOUT_MS', 30000) ?? 30000),
  );
  const cacheTtlSeconds = Math.max(
    0,
    Math.min(86400, getEnvInt('AF_RSCH_SCRAPER_CACHE_TTL_SECONDS', 900) ?? 900),
  );
  const failOpenFallback = getEnvBool('AF_RSCH_SCRAPER_FAIL_OPEN', true);

  return {
    backend,
    crawl4aiUrl,
    crawl4aiApiToken,
    markdownMode,
    timeoutMs,
    cacheTtlSeconds,
    failOpenFallback,
  };
}

export function getScrapingConfig(): ScrapingConfig {
  const envDefaults = getEnvScrapingDefaults();
  const stored = (configManager.getConfig('scraping', {}) ||
    {}) as Partial<ScrapingConfig>;

  const crawl4aiUrl = (
    typeof stored.crawl4aiUrl === 'string'
      ? stored.crawl4aiUrl
      : envDefaults.crawl4aiUrl
  )
    .trim()
    .replace(/\/+$/, '');

  const crawl4aiApiToken = (
    typeof stored.crawl4aiApiToken === 'string' && stored.crawl4aiApiToken !== ''
      ? stored.crawl4aiApiToken
      : envDefaults.crawl4aiApiToken
  ).trim();

  const backend = normalizeBackend(
    typeof stored.backend === 'string' ? stored.backend : envDefaults.backend,
    crawl4aiUrl,
  );

  const markdownMode = normalizeMarkdownMode(
    typeof stored.markdownMode === 'string'
      ? stored.markdownMode
      : envDefaults.markdownMode,
  );

  const timeoutMs =
    typeof stored.timeoutMs === 'number' && Number.isFinite(stored.timeoutMs)
      ? Math.max(3000, Math.min(120000, Math.round(stored.timeoutMs)))
      : envDefaults.timeoutMs;

  const cacheTtlSeconds =
    typeof stored.cacheTtlSeconds === 'number' &&
    Number.isFinite(stored.cacheTtlSeconds)
      ? Math.max(0, Math.min(86400, Math.round(stored.cacheTtlSeconds)))
      : envDefaults.cacheTtlSeconds;

  const failOpenFallback =
    typeof stored.failOpenFallback === 'boolean'
      ? stored.failOpenFallback
      : envDefaults.failOpenFallback;

  return {
    backend,
    crawl4aiUrl,
    crawl4aiApiToken,
    markdownMode,
    timeoutMs,
    cacheTtlSeconds,
    failOpenFallback,
  };
}

export function getRedactedScrapingConfig(): ScrapingConfig {
  return redactConfigObject(getScrapingConfig()) as ScrapingConfig;
}

export async function saveScrapingConfig(
  incoming: Partial<ScrapingConfig>,
): Promise<ScrapingConfig> {
  const existing = getScrapingConfig();
  const merged = mergeRedactedConfig(existing, incoming) as ScrapingConfig;

  const crawl4aiUrl = (merged.crawl4aiUrl || '').trim().replace(/\/+$/, '');
  const next: ScrapingConfig = {
    backend: normalizeBackend(merged.backend, crawl4aiUrl),
    crawl4aiUrl,
    crawl4aiApiToken: (merged.crawl4aiApiToken || '').trim(),
    markdownMode: normalizeMarkdownMode(merged.markdownMode),
    timeoutMs: Math.max(
      3000,
      Math.min(120000, Math.round(Number(merged.timeoutMs) || 30000)),
    ),
    cacheTtlSeconds: Math.max(
      0,
      Math.min(86400, Math.round(Number(merged.cacheTtlSeconds) || 0)),
    ),
    failOpenFallback:
      typeof merged.failOpenFallback === 'boolean'
        ? merged.failOpenFallback
        : true,
  };

  await configManager.updateConfig('scraping', next);
  return next;
}

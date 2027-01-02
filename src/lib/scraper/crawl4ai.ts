import { getScrapingConfig } from './config';
import { errorFields, logger } from '../logger';
import { fetchWithUrlValidation, safeFetchService } from '../utils/urlSecurity';
import {
  getScraperJsonMaxBytes,
  getPdfMaxBytes,
  getTextMaxBytes,
  readBufferCapped,
  readJsonCapped,
  readTextCapped,
} from '../utils/httpBody';
import {
  extractPdfFromBuffer,
  formatScrapedContent,
} from './fetchScraper';
import {
  Crawl4AIMarkdownMode,
  ScrapeOptions,
  ScraperProvider,
  ScrapeResult,
  ScrapingConfig,
} from './types';

function buildAuthHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function stripMarkdownToText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[^\n]*\n?/g, ''))
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~`>]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function inferTitleFromMarkdown(md: string, url: string): string {
  const h1 = md.match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (h1) return h1.slice(0, 200);
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export class Crawl4AIScraper implements ScraperProvider {
  readonly name = 'crawl4ai' as const;

  constructor(private overrideConfig?: Partial<ScrapingConfig>) {}

  private resolveConfig(): ScrapingConfig {
    const base = getScrapingConfig();
    if (!this.overrideConfig) return base;
    return {
      ...base,
      ...this.overrideConfig,
      crawl4aiUrl: (
        this.overrideConfig.crawl4aiUrl ?? base.crawl4aiUrl
      )
        .trim()
        .replace(/\/+$/, ''),
      crawl4aiApiToken: (
        this.overrideConfig.crawl4aiApiToken ?? base.crawl4aiApiToken
      ).trim(),
    };
  }

  private async tryRemotePdf(
    url: string,
    timeoutMs: number,
    started: number,
  ): Promise<ScrapeResult | null> {
    const [path = ''] = url.toLowerCase().split('?');
    if (!path.endsWith('.pdf')) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchWithUrlValidation(
        url,
        {
          method: 'GET',
          signal: controller.signal,
        },
        { timeoutMs },
      );
      if (!res.ok) return null;
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (!ct.includes('pdf') && !url.toLowerCase().endsWith('.pdf')) {
        return null;
      }
      const pdfBuffer = await readBufferCapped(res, getPdfMaxBytes(), 'PDF');
      const { title, text } = await extractPdfFromBuffer(pdfBuffer, res.url || url);
      return {
        title,
        markdown: text,
        text,
        content: formatScrapedContent(title, res.url || url, text),
        pdfBuffer,
        backend: 'crawl4ai',
        metadata: {
          url,
          canonicalUrl: res.url || url,
          contentType: 'application/pdf',
          statusCode: res.status,
          latencyMs: Date.now() - started,
        },
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async callMdEndpoint(
    baseUrl: string,
    token: string,
    url: string,
    mode: Crawl4AIMarkdownMode,
    bypassCache: boolean,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<{ markdown: string; title?: string; rawHtml?: string; links?: string[] } | null> {
    const res = await safeFetchService(`${baseUrl}/md`, {
      method: 'POST',
      headers: buildAuthHeaders(token),
      signal,
      timeoutMs,
      maxBytes: getScraperJsonMaxBytes(),
      body: JSON.stringify({
        url,
        f: mode,
        q: null,
        c: bypassCache ? '1' : '0',
      }),
    });

    if (res.status === 404 || res.status === 405) {
      return null;
    }
    if (!res.ok) {
      const errText = await readTextCapped(res, getTextMaxBytes(), 'Crawl4AI error body')
        .then((r) => r.text)
        .catch(() => '');
      throw new Error(`Crawl4AI /md HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    const data = (await readJsonCapped(res, getScraperJsonMaxBytes(), 'Crawl4AI /md')) as {
      success?: boolean;
      error?: string;
      markdown?: string | { fit_markdown?: string; raw_markdown?: string };
      title?: string;
    };
    if (data?.success === false) {
      throw new Error(data.error || 'Crawl4AI /md returned success=false');
    }

    const markdown =
      typeof data?.markdown === 'string'
        ? data.markdown
        : typeof data?.markdown?.fit_markdown === 'string' && mode === 'fit'
          ? data.markdown.fit_markdown || data.markdown.raw_markdown || ''
          : typeof data?.markdown?.raw_markdown === 'string'
            ? data.markdown.raw_markdown
            : '';

    return {
      markdown: markdown.trim(),
      title: typeof data?.title === 'string' ? data.title : undefined,
    };
  }

  private async callCrawlEndpoint(
    baseUrl: string,
    token: string,
    url: string,
    mode: Crawl4AIMarkdownMode,
    opts: ScrapeOptions | undefined,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<{
    markdown: string;
    title?: string;
    rawHtml?: string;
    links?: string[];
    statusCode?: number;
  }> {
    const crawlerParams: Record<string, unknown> = {
      cache_mode: opts?.bypassCache ? 'bypass' : 'enabled',
    };
    if (opts?.waitForSelector) {
      crawlerParams.wait_for = `css:${opts.waitForSelector}`;
    }

    const res = await safeFetchService(`${baseUrl}/crawl`, {
      method: 'POST',
      headers: buildAuthHeaders(token),
      signal,
      timeoutMs,
      maxBytes: getScraperJsonMaxBytes(),
      body: JSON.stringify({
        urls: [url],
        crawler_config: {
          type: 'CrawlerRunConfig',
          params: crawlerParams,
        },
      }),
    });

    if (!res.ok) {
      const errText = await readTextCapped(res, getTextMaxBytes(), 'Crawl4AI error body')
        .then((r) => r.text)
        .catch(() => '');
      throw new Error(`Crawl4AI /crawl HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }

    interface Crawl4AIItem {
      success?: boolean;
      error_message?: string;
      markdown?: string | { fit_markdown?: string; raw_markdown?: string };
      fit_markdown?: string;
      raw_markdown?: string;
      links?: {
        internal?: Array<string | { href?: string }>;
        external?: Array<string | { href?: string }>;
      };
      metadata?: { title?: string };
      title?: string;
      cleaned_html?: string;
      html?: string;
      status_code?: number;
      [key: string]: unknown;
    }

    const data = (await readJsonCapped(res, getScraperJsonMaxBytes(), 'Crawl4AI /crawl')) as {
      results?: Crawl4AIItem[];
      result?: Crawl4AIItem;
      detail?: string;
      [key: string]: unknown;
    };
    const item = (
      Array.isArray(data?.results) ? data.results[0] : data?.result || data
    ) as Crawl4AIItem | undefined;
    if (!item || item.success === false) {
      throw new Error(item?.error_message || data?.detail || 'Crawl4AI crawl failed');
    }

    let markdown = '';
    if (typeof item.markdown === 'string') {
      markdown = item.markdown;
    } else if (item.markdown && typeof item.markdown === 'object') {
      markdown =
        mode === 'fit'
          ? item.markdown.fit_markdown || item.markdown.raw_markdown || ''
          : item.markdown.raw_markdown || item.markdown.fit_markdown || '';
    } else if (typeof item.fit_markdown === 'string') {
      markdown = item.fit_markdown || item.raw_markdown || '';
    }

    const rawLinks: string[] = [];
    const linkGroups = item.links;
    if (linkGroups && typeof linkGroups === 'object') {
      for (const bucket of [linkGroups.internal, linkGroups.external]) {
        if (!Array.isArray(bucket)) continue;
        for (const l of bucket) {
          const href = typeof l === 'string' ? l : l?.href;
          if (typeof href === 'string' && /^https?:\/\//i.test(href)) {
            rawLinks.push(href);
          }
          if (rawLinks.length >= 100) break;
        }
      }
    }

    return {
      markdown: markdown.trim(),
      title:
        item?.metadata?.title ||
        item?.title ||
        undefined,
      rawHtml: typeof item?.html === 'string' ? item.html : undefined,
      links: rawLinks.length > 0 ? Array.from(new Set(rawLinks)) : undefined,
      statusCode: typeof item?.status_code === 'number' ? item.status_code : undefined,
    };
  }

  async scrape(url: string, opts?: ScrapeOptions): Promise<ScrapeResult> {
    const started = Date.now();
    const cfg = this.resolveConfig();
    if (!cfg.crawl4aiUrl) {
      throw new Error('Crawl4AI URL is not configured');
    }

    const timeoutMs = opts?.timeoutMs ?? cfg.timeoutMs;
    const mode = opts?.markdownMode ?? cfg.markdownMode;

    const pdfResult = await this.tryRemotePdf(url, timeoutMs, started);
    if (pdfResult) return pdfResult;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let result: {
        markdown: string;
        title?: string;
        rawHtml?: string;
        links?: string[];
        statusCode?: number;
      } | null = null;

      if (!opts?.waitForSelector) {
        result = await this.callMdEndpoint(
          cfg.crawl4aiUrl,
          cfg.crawl4aiApiToken,
          url,
          mode,
          Boolean(opts?.bypassCache),
          controller.signal,
          timeoutMs,
        );
      }

      if (!result || !result.markdown) {
        result = await this.callCrawlEndpoint(
          cfg.crawl4aiUrl,
          cfg.crawl4aiApiToken,
          url,
          mode,
          opts,
          controller.signal,
          timeoutMs,
        );
      }

      const markdown = result.markdown || '';
      if (!markdown) {
        throw new Error('Crawl4AI returned empty markdown');
      }

      const title = result.title?.trim() || inferTitleFromMarkdown(markdown, url);
      const text = stripMarkdownToText(markdown);

      return {
        title,
        markdown,
        text,
        content: formatScrapedContent(title, url, markdown),
        rawHtml: result.rawHtml,
        links: result.links,
        backend: 'crawl4ai',
        metadata: {
          url,
          canonicalUrl: url,
          contentType: 'text/markdown',
          statusCode: result.statusCode ?? 200,
          latencyMs: Date.now() - started,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export async function testCrawl4AIHealth(
  cfg: Partial<ScrapingConfig>,
): Promise<{ ok: boolean; latencyMs: number; status?: number; error?: string }> {
  const started = Date.now();
  const baseUrl = (cfg.crawl4aiUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: 'Crawl4AI URL is required',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const headers: Record<string, string> = {};
    if (cfg.crawl4aiApiToken) {
      headers.Authorization = `Bearer ${cfg.crawl4aiApiToken}`;
    }
    const res = await safeFetchService(`${baseUrl}/health`, {
      method: 'GET',
      headers,
      signal: controller.signal,
      timeoutMs: 10000,
      maxBytes: getScraperJsonMaxBytes(),
    });
    if (!res.ok) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        status: res.status,
        error: `HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      latencyMs: Date.now() - started,
      status: res.status,
    };
  } catch (err: unknown) {
    logger.warn('Crawl4AI health check failed', errorFields(err));
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: 'Crawl4AI health check failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

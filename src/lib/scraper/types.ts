export type ScraperBackend = 'playwright' | 'crawl4ai' | 'fetch';

export type Crawl4AIMarkdownMode = 'fit' | 'raw';

export type ScrapingConfig = {
  backend: ScraperBackend;
  crawl4aiUrl: string;
  crawl4aiApiToken: string;
  markdownMode: Crawl4AIMarkdownMode;
  timeoutMs: number;
  cacheTtlSeconds: number;
  failOpenFallback: boolean;
};

export type ScrapeOptions = {
  markdownMode?: Crawl4AIMarkdownMode;
  waitForSelector?: string;
  timeoutMs?: number;
  bypassCache?: boolean;
  backendOverride?: ScraperBackend;
};

export type ScrapeResult = {
  title: string;
  markdown: string;
  text: string;
  content: string;
  rawHtml?: string;
  pdfBuffer?: Buffer;
  links?: string[];
  backend: ScraperBackend | 'blocked' | 'error';
  cached?: boolean;
  metadata: {
    url: string;
    canonicalUrl?: string;
    contentType?: string;
    statusCode?: number;
    latencyMs?: number;
    fallbackReason?: string;
  };
};

export interface ScraperProvider {
  readonly name: ScraperBackend;
  scrape(url: string, opts?: ScrapeOptions): Promise<ScrapeResult>;
}

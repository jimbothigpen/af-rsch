import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { Mutex } from 'async-mutex';
import {
  extractLinksFromHtml,
  formatScrapedContent,
} from './fetchScraper';
import { ScrapeOptions, ScraperProvider, ScrapeResult } from './types';
import { validateScrapeUrl } from '../utils/urlSecurity';

export interface PlaywrightRouteLike {
  request(): { url(): string };
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

/**
 * Intercepts every Playwright navigation, redirect, and subresource request
 * and validates the target URL with `validateScrapeUrl` to prevent SSRF.
 */
export function createPlaywrightSsrfRouteHandler(): (
  route: PlaywrightRouteLike,
) => Promise<void> {
  return async (route: PlaywrightRouteLike) => {
    const reqUrl = route.request().url();
    const check = await validateScrapeUrl(reqUrl);
    if (!check.allowed) {
      await route.abort('blockedbyclient');
      return;
    }
    await route.continue();
  };
}

const CHROMIUM_CHANNEL = 'chromium-headless-shell';
let chromiumAvailable: boolean | undefined;

export function isPlaywrightAvailable(): boolean {
  if (chromiumAvailable === undefined) {
    try {
      const { registry } = require('playwright-core/lib/server/registry/index');
      const executable = registry.findExecutable(CHROMIUM_CHANNEL)?.executablePath();
      chromiumAvailable = Boolean(executable && fs.existsSync(executable));
    } catch {
      chromiumAvailable = false;
    }
  }
  return chromiumAvailable;
}

export class PlaywrightScraper implements ScraperProvider {
  readonly name = 'playwright' as const;

  private static browser: any | undefined;
  private static IDLE_KILL_TIMEOUT = 30000;
  private static NAVIGATION_TIMEOUT = 20000;
  private static idleTimeout: NodeJS.Timeout | undefined;
  private static browserMutex = new Mutex();
  private static userCount = 0;

  private static async initBrowser() {
    await this.browserMutex.runExclusive(async () => {
      if (!this.browser) {
        const playwright = await import('playwright');
        this.browser = await playwright.chromium.launch({
          headless: true,
          channel: CHROMIUM_CHANNEL,
          args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
            '--disable-blink-features=AutomationControlled',
          ],
        });
      }

      if (this.idleTimeout) clearTimeout(this.idleTimeout);
    });
  }

  private static scheduleIdleKill() {
    if (this.idleTimeout) clearTimeout(this.idleTimeout);

    this.idleTimeout = setTimeout(async () => {
      await this.browserMutex.runExclusive(async () => {
        if (this.browser && this.userCount === 0) {
          await this.browser.close().catch(() => undefined);
          this.browser = undefined;
        }
      });
    }, this.IDLE_KILL_TIMEOUT);
  }

  async scrape(url: string, opts?: ScrapeOptions): Promise<ScrapeResult> {
    const started = Date.now();
    await PlaywrightScraper.initBrowser();

    if (!PlaywrightScraper.browser) {
      throw new Error('Playwright browser unavailable');
    }

    const context = await PlaywrightScraper.browser.newContext({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
    });

    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const page = await context.newPage();
    PlaywrightScraper.userCount++;

    try {
      await page.route('**/*', createPlaywrightSsrfRouteHandler());

      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: opts?.timeoutMs ?? PlaywrightScraper.NAVIGATION_TIMEOUT,
      });

      if (opts?.waitForSelector) {
        await page
          .waitForSelector(opts.waitForSelector, { timeout: 5000 })
          .catch(() => undefined);
      }

      await page
        .waitForLoadState('load', { timeout: 5000 })
        .catch(() => undefined);
      await page.waitForTimeout(500);

      const html = await page.content();
      const canonicalUrl = page.url() || url;
      const dom = new JSDOM(html, { url: canonicalUrl });
      const parsed = new Readability(dom.window.document).parse();
      const pageTitle = await page.title();
      const title = parsed?.title?.trim() || pageTitle?.trim() || 'No title';
      const text = (parsed?.textContent || '').trim() || 'No content available';
      const links = extractLinksFromHtml(html, canonicalUrl);

      return {
        title,
        markdown: text,
        text,
        content: formatScrapedContent(title, canonicalUrl, text),
        rawHtml: html,
        links,
        backend: 'playwright',
        metadata: {
          url,
          canonicalUrl,
          contentType: 'text/html',
          latencyMs: Date.now() - started,
        },
      };
    } finally {
      PlaywrightScraper.userCount--;
      await context.close().catch(() => undefined);
      if (PlaywrightScraper.userCount === 0) {
        PlaywrightScraper.scheduleIdleKill();
      }
    }
  }
}

import fs from 'node:fs';
import { getEnvOrFile } from '@/lib/config/env';
import { createRequire } from 'node:module';
import type { Browser } from 'playwright';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { Mutex } from 'async-mutex';
import {
  extractLinksFromHtml,
  formatScrapedContent,
} from './fetchScraper';
import { getScrapingConfig } from './config';
import { ScrapeOptions, ScraperProvider, ScrapeResult } from './types';
import { MAX_REDIRECT_HOPS, validateScrapeUrl } from '../utils/urlSecurity';

export interface PlaywrightApiResponseLike {
  status(): number;
  headers(): Record<string, string>;
}

export interface PlaywrightRouteLike {
  request(): { url(): string; method?: () => string };
  fetch(options?: {
    url?: string;
    method?: string;
    maxRedirects?: number;
  }): Promise<PlaywrightApiResponseLike>;
  fulfill(options?: { response?: PlaywrightApiResponseLike }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

export interface PlaywrightWebSocketRouteLike {
  url(): string;
  close(options?: { code?: number; reason?: string }): Promise<void>;
  connectToServer(): unknown;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function getHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

/**
 * Intercepts every Playwright navigation, redirect, and subresource request
 * and validates the target URL with `validateScrapeUrl` on every redirect hop
 * to prevent SSRF. Uses `route.fetch({ maxRedirects: 0 })` because Playwright's
 * `route.continue()` does not re-run route handlers for HTTP 3xx redirects.
 */
export function createPlaywrightSsrfRouteHandler(): (
  route: PlaywrightRouteLike,
) => Promise<void> {
  return async (route: PlaywrightRouteLike) => {
    let currentUrl = route.request().url();
    const initialCheck = await validateScrapeUrl(currentUrl);
    if (!initialCheck.allowed) {
      await route.abort('blockedbyclient');
      return;
    }

    let method = route.request().method?.();

    try {
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        const response = await route.fetch(
          hop === 0
            ? { maxRedirects: 0 }
            : {
                url: currentUrl,
                ...(method ? { method } : {}),
                maxRedirects: 0,
              },
        );

        const status = response.status();
        const location = REDIRECT_STATUSES.has(status)
          ? getHeaderCaseInsensitive(response.headers(), 'location')
          : undefined;

        if (!location) {
          await route.fulfill({ response });
          return;
        }

        if (hop >= MAX_REDIRECT_HOPS) {
          await route.abort('blockedbyclient');
          return;
        }

        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          await route.abort('blockedbyclient');
          return;
        }

        const hopCheck = await validateScrapeUrl(nextUrl);
        if (!hopCheck.allowed) {
          await route.abort('blockedbyclient');
          return;
        }

        if (status === 301 || status === 302 || status === 303) {
          method = 'GET';
        }
        currentUrl = nextUrl;
      }
    } catch {
      await route.abort('failed').catch(() => undefined);
    }
  };
}

function wsUrlToHttpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^ws:\/\//i.test(trimmed)) {
    return `http://${trimmed.slice(5)}`;
  }
  if (/^wss:\/\//i.test(trimmed)) {
    return `https://${trimmed.slice(6)}`;
  }
  return trimmed;
}

/**
 * Intercepts WebSocket connections initiated by scraped pages and validates
 * the target URL via `validateScrapeUrl` (mapping `ws://` -> `http://` and
 * `wss://` -> `https://`) to prevent SSRF over WebSockets.
 */
export function createPlaywrightSsrfWebSocketHandler(): (
  ws: PlaywrightWebSocketRouteLike,
) => Promise<void> {
  return async (ws: PlaywrightWebSocketRouteLike) => {
    try {
      const check = await validateScrapeUrl(wsUrlToHttpUrl(ws.url()));
      if (!check.allowed) {
        await ws
          .close({ code: 1008, reason: 'Blocked by SSRF policy' })
          .catch(() => undefined);
        return;
      }
      ws.connectToServer();
    } catch {
      await ws.close().catch(() => undefined);
    }
  };
}

const CHROMIUM_CHANNEL = 'chromium-headless-shell';
const SYSTEM_CHROMIUM_PATH = '/usr/bin/chromium';
let chromiumAvailable: boolean | undefined;

function resolveChromiumExecutablePath(): string | undefined {
  const configured = getEnvOrFile('AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH')?.trim();
  if (configured) return configured;
  if (fs.existsSync(SYSTEM_CHROMIUM_PATH)) return SYSTEM_CHROMIUM_PATH;
  return undefined;
}

export function isPlaywrightAvailable(): boolean {
  if (chromiumAvailable === undefined) {
    try {
      const configured = getEnvOrFile('AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH')?.trim();
      if (configured) {
        chromiumAvailable = fs.existsSync(configured);
      } else {
        const req = createRequire(import.meta.url);
        const { registry } = req('playwright-core/lib/server/registry/index');
        const executable = registry.findExecutable(CHROMIUM_CHANNEL)?.executablePath();
        chromiumAvailable = Boolean(executable && fs.existsSync(executable));
      }
    } catch {
      chromiumAvailable = false;
    }
  }
  return chromiumAvailable;
}

export class PlaywrightScraper implements ScraperProvider {
  readonly name = 'playwright' as const;

  private static browser: Browser | undefined;
  private static IDLE_KILL_TIMEOUT = 30000;
  private static idleTimeout: NodeJS.Timeout | undefined;
  private static browserMutex = new Mutex();
  private static userCount = 0;

  private static async initBrowser() {
    await this.browserMutex.runExclusive(async () => {
      if (!this.browser) {
        const playwright = await import('playwright');
        const executablePath = resolveChromiumExecutablePath();
        this.browser = await playwright.chromium.launch({
          headless: true,
          ...(executablePath
            ? { executablePath }
            : { channel: CHROMIUM_CHANNEL }),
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
      if (typeof page.routeWebSocket === 'function') {
        await page.routeWebSocket(
          '**/*',
          createPlaywrightSsrfWebSocketHandler(),
        );
      }

      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: opts?.timeoutMs ?? getScrapingConfig().timeoutMs,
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

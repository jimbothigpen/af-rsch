import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import dns from 'node:dns/promises';
import { chromium } from 'playwright';
import configManager from '../src/lib/config';
import { Crawl4AIScraper } from '../src/lib/scraper/crawl4ai';
import { FetchScraper } from '../src/lib/scraper/fetchScraper';
import type { ScrapeResult } from '../src/lib/scraper/types';
import { mockSafeFetchTransport } from './mockSafeFetch';

const { registry } = require('playwright-core/lib/server/registry/index');
const executable = '/nonexistent-test-browser/chromium-headless-shell';
const url = 'https://example.com/article';

function loadScraper() {
  delete require.cache[require.resolve('../src/lib/scraper/playwrightScraper')];
  delete require.cache[require.resolve('../src/lib/scraper')];
  return {
    ...require('../src/lib/scraper/playwrightScraper'),
    Scraper: require('../src/lib/scraper').default,
  };
}

function result(backend: 'fetch' | 'playwright'): ScrapeResult {
  return {
    title: 'Article',
    markdown: 'Article body',
    text: 'Article body',
    content: 'Article body',
    backend,
    metadata: { url },
  };
}

for (const installed of [false, true]) {
  test(`crawl4ai fallback ${installed ? 'retains installed' : 'skips missing'} headless shell`, async (t) => {
    t.mock.method(configManager, 'getConfig', () => ({
      backend: 'crawl4ai',
      crawl4aiUrl: '',
      cacheTtlSeconds: 0,
      failOpenFallback: true,
    }));
    t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
    const findExecutable = t.mock.method(registry, 'findExecutable', (channel: string) => {
      assert.equal(channel, 'chromium-headless-shell');
      return { executablePath: () => executable };
    });
    const existsSync = fs.existsSync;
    let checks = 0;
    t.mock.method(fs, 'existsSync', (path: fs.PathLike) => {
      if (path !== executable) return existsSync(path);
      checks++;
      return installed;
    });
    const launch = t.mock.method(chromium, 'launch', async () => {
      throw new Error("Executable doesn't exist");
    });
    const warn = t.mock.method(console, 'warn', () => undefined);
    const { Scraper, PlaywrightScraper, isPlaywrightAvailable } = loadScraper();
    const playwright = t.mock.method(PlaywrightScraper.prototype, 'scrape', async () => {
      if (!installed) await chromium.launch();
      return result('playwright');
    });
    const fetch = t.mock.method(FetchScraper.prototype, 'scrape', async () => result('fetch'));

    for (let i = 0; i < 2; i++) {
      const scraped = await Scraper.scrapeRich(url, { bypassCache: true });
      assert.equal(scraped.backend, installed ? 'playwright' : 'fetch');
      assert.equal(scraped.metadata.fallbackReason, 'crawl4ai: AF_RSCH_CRAWL4AI_URL not configured');
    }
    assert.equal(isPlaywrightAvailable(), installed);
    assert.equal(findExecutable.mock.callCount(), 1);
    assert.equal(checks, 1);
    assert.equal(playwright.mock.callCount(), installed ? 2 : 0);
    assert.equal(fetch.mock.callCount(), installed ? 0 : 2);
    assert.equal(launch.mock.callCount(), 0);
    assert.equal(warn.mock.callCount(), 0);
  });
}

test('headless shell detection safely caches resolution failure', (t) => {
  const findExecutable = t.mock.method(registry, 'findExecutable', () => {
    throw new Error('Registry unavailable');
  });
  const { isPlaywrightAvailable } = loadScraper();
  assert.equal(isPlaywrightAvailable(), false);
  assert.equal(isPlaywrightAvailable(), false);
  assert.equal(findExecutable.mock.callCount(), 1);
});

test('missing headless shell does not skip explicitly selected Playwright', async (t) => {
  t.mock.method(configManager, 'getConfig', () => ({
    backend: 'playwright',
    cacheTtlSeconds: 0,
    failOpenFallback: true,
  }));
  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  const findExecutable = t.mock.method(registry, 'findExecutable', () => undefined);
  const { Scraper, PlaywrightScraper } = loadScraper();
  const playwright = t.mock.method(PlaywrightScraper.prototype, 'scrape', async () => result('playwright'));
  assert.equal((await Scraper.scrapeRich(url)).backend, 'playwright');
  assert.equal(playwright.mock.callCount(), 1);
  assert.equal(findExecutable.mock.callCount(), 0);
});

for (const bypassCache of [undefined, false, true]) {
  test(`Crawl4AI /md sends cache flag for bypassCache=${bypassCache}`, async (t) => {
    const requests: Array<{ url: string; payload: unknown }> = [];
    mockSafeFetchTransport(t, (req) => {
      requests.push({ url: req.url, payload: JSON.parse(req.body) });
      return Response.json({ markdown: '# Article\n\nArticle body' });
    });
    const scraper = new Crawl4AIScraper({
      crawl4aiUrl: 'https://crawler.example.com',
      crawl4aiApiToken: '',
    });
    const scraped = await scraper.scrape(url, { bypassCache, markdownMode: 'fit' });
    assert.equal(scraped.backend, 'crawl4ai');
    assert.deepEqual(requests, [{
      url: 'https://crawler.example.com/md',
      payload: { url, f: 'fit', q: null, c: bypassCache ? '1' : '0' },
    }]);
  });
}

test('FetchScraper cuts a slow server at the configured timeoutMs', async (t) => {
  t.mock.method(configManager, 'getConfig', () => ({
    backend: 'fetch',
    timeoutMs: 100,
  }));
  const { getScrapingConfig } = await import('../src/lib/scraper/config');
  // getScrapingConfig clamps timeoutMs to [3000, 120000]; mock getScrapingConfig via configManager
  // Wait: getScrapingConfig clamps, so test with opts.timeoutMs and also verify configManager value is used when >= 3000.
  assert.equal(getScrapingConfig().timeoutMs, 3000);

  let aborted = false;
  mockSafeFetchTransport(t, (req) => {
    return new Promise<Response>((resolve) => {
      const timer = setTimeout(() => {
        resolve(new Response('<html><body>too late</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }));
      }, 400);
      req.onAbort = () => {
        aborted = true;
        clearTimeout(timer);
      };
    });
  });

  const started = Date.now();
  await assert.rejects(
    () => new FetchScraper().scrape('https://93.184.216.34/slow', { timeoutMs: 100 }),
    (err: unknown) =>
      (err instanceof Error && err.name === 'AbortError') ||
      (err instanceof Error && /timeout|abort/i.test(err.message)),
  );
  const elapsed = Date.now() - started;
  assert.equal(aborted, true, 'slow server request must be aborted');
  assert.ok(elapsed < 300, `expected timeout near 100ms, got ${elapsed}ms`);
});

test('FetchScraper and Crawl4AIScraper forward configured timeoutMs > 15s to safeFetch without clipping at 15s', async (t) => {
  const { EventEmitter } = await import('node:events');
  const https = (await import('node:https')).default;
  const observedTimeouts: number[] = [];

  t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  t.mock.method(https, 'request', (options: any, cb?: (res: any) => void) => {
    const req = new EventEmitter() as any;
    req.write = () => true;
    req.setTimeout = (ms: number) => {
      observedTimeouts.push(ms);
      return req;
    };
    req.destroy = () => req;
    req.end = () => {
      const res = new EventEmitter() as any;
      res.statusCode = 200;
      const isMd = String(options.path || '').includes('/md');
      const body = isMd
        ? JSON.stringify({ markdown: '# Title\n\nBody' })
        : '<html><title>Ok</title><body><p>Hello world content</p></body></html>';
      const ct = isMd ? 'application/json' : 'text/html';
      res.rawHeaders = ['content-type', ct];
      res.headers = { 'content-type': ct };
      res.resume = () => res;
      res.destroy = () => res;
      cb?.(res);
      queueMicrotask(() => {
        res.emit('data', Buffer.from(body));
        res.emit('end');
      });
      return req;
    };
    return req;
  });

  t.mock.method(configManager, 'getConfig', () => ({
    backend: 'fetch',
    timeoutMs: 25000,
    crawl4aiUrl: 'https://crawler.example.com',
    crawl4aiApiToken: '',
  }));

  await new FetchScraper().scrape('https://93.184.216.34/article');
  await new Crawl4AIScraper({
    crawl4aiUrl: 'https://crawler.example.com',
    crawl4aiApiToken: '',
    timeoutMs: 25000,
  }).scrape('https://93.184.216.34/article');

  assert.equal(observedTimeouts.length, 2);
  for (const ms of observedTimeouts) {
    assert.ok(
      ms > 20000 && ms <= 25000,
      `expected safeFetch transport timeout ~25000ms (not clipped to 15000ms default), got ${ms}ms`,
    );
  }
});

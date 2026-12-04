import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import dns from 'node:dns/promises';
import { chromium } from 'playwright';
import configManager from '../src/lib/config';
import { Crawl4AIScraper } from '../src/lib/scraper/crawl4ai';
import { FetchScraper } from '../src/lib/scraper/fetchScraper';
import type { ScrapeResult } from '../src/lib/scraper/types';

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
      assert.equal(scraped.metadata.fallbackReason, 'crawl4ai: CRAWL4AI_URL not configured');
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
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), payload: JSON.parse(String(init?.body)) });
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

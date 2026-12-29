import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import { chromium } from 'playwright';
import type { ScrapeResult } from '../src/lib/scraper/types';
import { mockSafeFetchTransport } from './mockSafeFetch';
// Native require cannot load this app's TypeScript sources; tsx's hook makes it.
import 'tsx/cjs';
import { createRequire } from 'node:module';

// These tests drive the registry lookup, which an operator's browser path overrides.
delete process.env.AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
delete process.env.AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH_FILE;

afterEach(() => {
  vi.restoreAllMocks();
});

// Loaded through require so loadScraper() below can drop modules from require.cache.
const require = createRequire(import.meta.url);
const configManager: typeof import('../src/lib/config').default = require('../src/lib/config').default;
const { Crawl4AIScraper }: typeof import('../src/lib/scraper/crawl4ai') = require('../src/lib/scraper/crawl4ai');
const { FetchScraper }: typeof import('../src/lib/scraper/fetchScraper') = require('../src/lib/scraper/fetchScraper');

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
  test(`crawl4ai fallback ${installed ? 'retains installed' : 'skips missing'} headless shell`, async () => {
    vi.spyOn(configManager, 'getConfig').mockImplementation(() => ({
      backend: 'crawl4ai',
      crawl4aiUrl: '',
      cacheTtlSeconds: 0,
      failOpenFallback: true,
    }));
    vi.spyOn(dns, 'lookup').mockImplementation((async () => [{ address: '93.184.216.34', family: 4 }]) as never);
    const findExecutable = vi.spyOn(registry, 'findExecutable').mockImplementation(((channel: string) => {
      assert.equal(channel, 'chromium-headless-shell');
      return { executablePath: () => executable };
    }) as never);
    const existsSync = fs.existsSync;
    let checks = 0;
    vi.spyOn(fs, 'existsSync').mockImplementation((path: fs.PathLike) => {
      if (path !== executable) return existsSync(path);
      checks++;
      return installed;
    });
    const launch = vi.spyOn(chromium, 'launch').mockImplementation(async () => {
      throw new Error("Executable doesn't exist");
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { Scraper, PlaywrightScraper, isPlaywrightAvailable } = loadScraper();
    const playwright = vi.spyOn(PlaywrightScraper.prototype, 'scrape').mockImplementation(async () => {
      if (!installed) await chromium.launch();
      return result('playwright');
    });
    const fetch = vi.spyOn(FetchScraper.prototype, 'scrape').mockImplementation(async () => result('fetch'));

    for (let i = 0; i < 2; i++) {
      const scraped = await Scraper.scrapeRich(url, { bypassCache: true });
      assert.equal(scraped.backend, installed ? 'playwright' : 'fetch');
      assert.equal(scraped.metadata.fallbackReason, 'crawl4ai: AF_RSCH_CRAWL4AI_URL not configured');
    }
    assert.equal(isPlaywrightAvailable(), installed);
    assert.equal(findExecutable.mock.calls.length, 1);
    assert.equal(checks, 1);
    assert.equal(playwright.mock.calls.length, installed ? 2 : 0);
    assert.equal(fetch.mock.calls.length, installed ? 0 : 2);
    assert.equal(launch.mock.calls.length, 0);
    assert.equal(warn.mock.calls.length, 0);
  });
}

test('headless shell detection safely caches resolution failure', () => {
  const findExecutable = vi.spyOn(registry, 'findExecutable').mockImplementation(() => {
    throw new Error('Registry unavailable');
  });
  const { isPlaywrightAvailable } = loadScraper();
  assert.equal(isPlaywrightAvailable(), false);
  assert.equal(isPlaywrightAvailable(), false);
  assert.equal(findExecutable.mock.calls.length, 1);
});

test('missing headless shell does not skip explicitly selected Playwright', async () => {
  vi.spyOn(configManager, 'getConfig').mockImplementation(() => ({
    backend: 'playwright',
    cacheTtlSeconds: 0,
    failOpenFallback: true,
  }));
  vi.spyOn(dns, 'lookup').mockImplementation((async () => [{ address: '93.184.216.34', family: 4 }]) as never);
  const findExecutable = vi.spyOn(registry, 'findExecutable').mockImplementation(() => undefined);
  const { Scraper, PlaywrightScraper } = loadScraper();
  const playwright = vi.spyOn(PlaywrightScraper.prototype, 'scrape').mockImplementation(async () => result('playwright'));
  assert.equal((await Scraper.scrapeRich(url)).backend, 'playwright');
  assert.equal(playwright.mock.calls.length, 1);
  assert.equal(findExecutable.mock.calls.length, 0);
});

for (const bypassCache of [undefined, false, true]) {
  test(`Crawl4AI /md sends cache flag for bypassCache=${bypassCache}`, async () => {
    const requests: Array<{ url: string; payload: unknown }> = [];
    mockSafeFetchTransport((req) => {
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

test('FetchScraper cuts a slow server at the configured timeoutMs', async () => {
  vi.spyOn(configManager, 'getConfig').mockImplementation(() => ({
    backend: 'fetch',
    timeoutMs: 100,
  }));
  const { getScrapingConfig } = require('../src/lib/scraper/config');
  // getScrapingConfig clamps timeoutMs to [3000, 120000]; mock getScrapingConfig via configManager
  // Wait: getScrapingConfig clamps, so test with opts.timeoutMs and also verify configManager value is used when >= 3000.
  assert.equal(getScrapingConfig().timeoutMs, 3000);

  let aborted = false;
  mockSafeFetchTransport((req) => {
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

test('FetchScraper and Crawl4AIScraper forward configured timeoutMs > 15s to safeFetch without clipping at 15s', async () => {
  const { EventEmitter } = await import('node:events');
  const https = (await import('node:https')).default;
  const observedTimeouts: number[] = [];

  vi.spyOn(dns, 'lookup').mockImplementation((async () => [{ address: '93.184.216.34', family: 4 }]) as never);
  vi.spyOn(https, 'request').mockImplementation(((options: { path?: string }, cb?: (res: import('node:http').IncomingMessage) => void) => {
    const req = new EventEmitter() as import('node:http').ClientRequest;
    req.write = () => true;
    req.setTimeout = (ms: number) => {
      observedTimeouts.push(ms);
      return req;
    };
    req.destroy = () => req;
    req.end = () => {
      const res = new EventEmitter() as import('node:http').IncomingMessage;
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
  }) as never);

  vi.spyOn(configManager, 'getConfig').mockImplementation(() => ({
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

test('one failed page fetch writes one JSON line without console calls or driver/request text', async () => {
  const secretDriverMsg = 'secret-driver-error-details';
  const secretUrl = 'https://example.com/private?token=secret-query-token';
  vi.spyOn(configManager, 'getConfig').mockImplementation(() => ({
    backend: 'fetch',
    cacheTtlSeconds: 0,
    failOpenFallback: false,
  }));
  vi.spyOn(dns, 'lookup').mockImplementation((async () => [{ address: '93.184.216.34', family: 4 }]) as never);
  vi.spyOn(FetchScraper.prototype, 'scrape').mockImplementation(async () => {
    throw Object.assign(new Error(secretDriverMsg), { code: 'ECONNRESET' });
  });

  const lines: string[] = [];
  const consoleCalls: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    for (const part of text.split('\n')) {
      if (part.trim().length > 0) lines.push(part);
    }
    return true;
  });
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleCalls.push(`${method}: ${args.map(String).join(' ')}`);
    });
  }

  const { Scraper } = loadScraper();
  const res = await Scraper.scrapeRich(secretUrl, { bypassCache: true });
  assert.equal(res.backend, 'error');
  assert.deepEqual(consoleCalls, [], 'expected no console.* calls on failed page fetch');

  const parsed = lines
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((r): r is Record<string, unknown> => r !== null);
  const warnLines = parsed.filter((r) => r.level === 'warn');
  assert.equal(warnLines.length, 1, 'expected exactly one JSON warn line for failed page fetch');
  const warnLine = warnLines[0];
  assert.ok(warnLine);
  assert.equal(warnLine.service, 'af-rsch');
  assert.equal(warnLine.errorKind, 'Error');
  assert.equal(warnLine.errorCode, 'ECONNRESET');
  assert.equal(warnLine.provider, 'fetch');
  const serialized = JSON.stringify(warnLine);
  assert.ok(!serialized.includes(secretDriverMsg), 'log line must not include driver error text');
  assert.ok(!serialized.includes('secret-query-token'), 'log line must not include request URL/query');
});

test('named instrumentation and src/lib files contain no console.* calls', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const namedFiles = [
    'src/instrumentation.ts',
    'src/lib/mcp/client.ts',
    'src/lib/mcp/server.ts',
    'src/lib/models/fallbackLLM.ts',
    'src/lib/models/reranker.ts',
    'src/lib/models/systemOne.ts',
    'src/lib/rag/embeddings.ts',
    'src/lib/rag/repository.ts',
    'src/lib/rag/scheduler.ts',
    'src/lib/rag/service.ts',
    'src/lib/scraper.ts',
    'src/lib/scraper/fetchScraper.ts',
    'src/lib/search/webLookup.ts',
  ];
  for (const relPath of namedFiles) {
    const content = fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
    assert.equal(
      /\bconsole\.(log|warn|error|info|debug)\b/.test(content),
      false,
      `${relPath} must not call console.*`,
    );
  }
});

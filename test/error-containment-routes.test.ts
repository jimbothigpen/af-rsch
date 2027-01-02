import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, test, vi } from 'vitest';
import { NextRequest } from 'next/server';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-error-containment-'));
Object.assign(process.env, {
  DATA_DIR: dir,
  DB_BACKEND: 'sqlite',
  AUTH_MODE: 'open-dev',
  HOSTNAME: '127.0.0.1',
  REDIS_ENABLED: 'false',
  S3_ENABLED: 'false',
  SEED_DEFAULTS: 'false',
  AF_RSCH_ANDROID_APK_URL: 'none',
});

const SECRET = 'raw-detail-marker';

beforeAll(async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.AF_RSCH_ANDROID_APK_PATH;
});

afterAll(async () => {
  const { closeDbConnections } = await import('../src/lib/db/client');
  await closeDbConnections();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function assertSanitized(res: Response, message: string) {
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'internal_error', message });
}

async function brief(): Promise<Response> {
  const { GET } = await import('../src/app/api/jobs/[id]/run-files/brief.json/route');
  return GET(new NextRequest('http://127.0.0.1:3000/api/jobs/j1/run-files/brief.json'), {
    params: Promise.resolve({ id: 'j1' }),
  });
}

test('brief.json: a failing job lookup gives a sanitized 500', async () => {
  const { default: dbRepo } = await import('../src/lib/db/repository');
  vi.spyOn(dbRepo, 'getResearchJob').mockRejectedValue(new Error(SECRET));
  await assertSanitized(await brief(), 'Failed to load the run file');
});

test('brief.json: a failing artifact listing gives a sanitized 500', async () => {
  const { default: dbRepo } = await import('../src/lib/db/repository');
  vi.spyOn(dbRepo, 'getResearchJob').mockResolvedValue({
    id: 'j1',
    createdBy: null,
    tenantId: null,
  } as never);
  vi.spyOn(dbRepo, 'listResearchJobArtifacts').mockRejectedValue(new Error(SECRET));
  await assertSanitized(await brief(), 'Failed to load the run file');
});

async function apk(method: 'HEAD' | 'GET'): Promise<Response> {
  const route = await import('../src/app/api/downloads/android/route');
  return route[method](
    new Request('http://127.0.0.1:3000/api/downloads/android', { method }),
  );
}

for (const method of ['HEAD', 'GET'] as const) {
  test(`${method} android download: a directory as the APK path gives a sanitized 500`, async () => {
    process.env.AF_RSCH_ANDROID_APK_PATH = dir;
    const res = await apk(method);
    await assertSanitized(res, 'Failed to read the Android app');
  });

  test(`${method} android download: an unreadable APK file gives a sanitized 500`, async () => {
    const file = path.join(dir, `unreadable-${method}.apk`);
    fs.writeFileSync(file, 'PK');
    process.env.AF_RSCH_ANDROID_APK_PATH = file;
    // Injected rather than chmod, which does not stop root from reading.
    const denied = () => {
      throw Object.assign(new Error(`EACCES: permission denied, open '${file}'`), {
        code: 'EACCES',
      });
    };
    vi.spyOn(fs, 'accessSync').mockImplementation(denied);
    vi.spyOn(fs, 'readFileSync').mockImplementation(denied);
    const res = await apk(method);
    await assertSanitized(res, 'Failed to read the Android app');
  });
}

async function scrapeTest(body: unknown): Promise<Response> {
  const { POST } = await import('../src/app/api/scraping-settings/test/route');
  return POST(
    new Request('http://127.0.0.1:3000/api/scraping-settings/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3000' },
      body: JSON.stringify(body),
    }),
  );
}

const crawl4aiConfig = { backend: 'crawl4ai', crawl4aiUrl: 'http://127.0.0.1:1' };
// A public IP literal passes the SSRF check without a DNS lookup.
const testUrl = 'http://93.184.216.34/';

async function assertFixedScrapeError(res: Response, message: string) {
  assert.equal(res.status, 502);
  const text = await res.text();
  assert.ok(!text.includes('raw-detail'), text);
  const body = JSON.parse(text);
  assert.equal(body.ok, false);
  assert.equal(body.error, message);
}

test('scraper test: a thrown Crawl4AI error is logged and answered with a fixed message', async () => {
  const { Crawl4AIScraper } = await import('../src/lib/scraper');
  const { logger } = await import('../src/lib/logger');
  const logged = vi.spyOn(logger, 'error');
  vi.spyOn(Crawl4AIScraper.prototype, 'scrape').mockRejectedValue(new Error(SECRET));
  const res = await scrapeTest({ testUrl, config: crawl4aiConfig });
  await assertFixedScrapeError(res, 'Crawl4AI scrape failed');
  assert.equal(logged.mock.calls.length, 1);
});

test('scraper test: a failed health check answers with a fixed message', async () => {
  const urlSecurity = await import('../src/lib/utils/urlSecurity');
  vi.spyOn(urlSecurity, 'safeFetchService').mockRejectedValue(new Error(SECRET));
  const res = await scrapeTest({ config: crawl4aiConfig });
  await assertFixedScrapeError(res, 'Crawl4AI health check failed');
});

test('scraper test: a failed fallback chain does not echo provider errors', async () => {
  const { default: Scraper } = await import('../src/lib/scraper');
  vi.spyOn(Scraper, 'scrapeRich').mockResolvedValue({
    title: 'Failed to scrape',
    markdown: `Error scraping content: ${SECRET}`,
    text: '',
    content: '',
    backend: 'error',
    metadata: { url: testUrl, fallbackReason: SECRET },
  });
  const res = await scrapeTest({ testUrl, config: { backend: 'fetch' } });
  await assertFixedScrapeError(res, 'Scrape failed');
});

test('scraper test: a success after fallback does not echo the failed provider error', async () => {
  const { default: Scraper } = await import('../src/lib/scraper');
  vi.spyOn(Scraper, 'scrapeRich').mockResolvedValue({
    title: 'Page',
    markdown: 'hello',
    text: 'hello',
    content: 'hello',
    backend: 'fetch',
    metadata: { url: testUrl, fallbackReason: `crawl4ai: ${SECRET}` },
  });
  const res = await scrapeTest({ testUrl, config: { backend: 'fetch' } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.preview, 'hello');
  assert.equal(body.fallbackReason, 'An earlier scraper failed; see the server log');
});

const PAGE = 'http://93.184.216.34/page';
const REASON = `fetch: ${SECRET} at ${PAGE}?token=hunter2`;

async function mockScrape(backend: 'error' | 'blocked' | 'fetch', fallbackReason?: string) {
  const markdown = backend === 'fetch' ? 'page body' : `Error scraping content: ${REASON}`;
  vi.spyOn((await import('../src/lib/scraper')).default, 'scrapeRich').mockResolvedValue({
    title: 'Page',
    markdown,
    text: markdown,
    content: markdown,
    backend,
    metadata: { url: PAGE, fallbackReason },
  });
}

async function spyWarn() {
  const { logger } = await import('../src/lib/logger');
  return vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
}

function assertLogged(log: Awaited<ReturnType<typeof spyWarn>>, message: string) {
  assert.deepEqual(log.mock.calls, [[message, { detail: `fetch: ${SECRET} at [url]` }]]);
}

async function webFetch() {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const tool = createAfRschMcpTools({ actor: SYSTEM_ADMIN_ACTOR, authMethod: 'api_key' }).find(
    (t) => t.name === 'rsch_web_fetch',
  )!;
  const handler = tool.handler as (args: unknown, ctx: unknown) => Promise<{
    results: Array<{ markdown: string; error?: string; metadata?: Record<string, unknown> }>;
  }>;
  const { results } = await handler({ urls: [PAGE], includeMetadata: true }, undefined);
  return results[0]!;
}

test('rsch_web_fetch: an error result gives fixed text and logs the reason', async () => {
  await mockScrape('error', REASON);
  const log = await spyWarn();
  const result = await webFetch();
  assert.equal(result.error, 'Failed to scrape URL');
  assert.equal(result.markdown, '');
  assert.ok(!JSON.stringify(result).includes(SECRET));
  assertLogged(log, 'web fetch failed');
});

test('rsch_web_fetch: an earlier scraper failure is not echoed in metadata', async () => {
  await mockScrape('fetch', REASON);
  const result = await webFetch();
  assert.equal(result.markdown, 'page body');
  assert.equal(result.metadata?.fallbackReason, 'An earlier scraper failed; see the server log');
  assert.ok(!JSON.stringify(result).includes(SECRET));
});

for (const backend of ['error', 'blocked'] as const) {
  test(`ingestUrl: ${backend} backend result gives a fixed 400 and logs the reason`, async () => {
    await mockScrape(backend, REASON);
    const log = await spyWarn();
    const { ingestUrl, SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
    await assert.rejects(ingestUrl({ url: PAGE }, SYSTEM_ADMIN_ACTOR), {
      status: 400,
      code: 'crawl_failed',
      message: 'Failed to crawl URL',
    });
    assertLogged(log, 'RAG URL crawl failed');
  });
}

// A thrown error may carry a DSN, so only its kind is logged.
const thrown = () => new Error(`redis://user:hunter2@cache ${SECRET}`);
const FIXED_CRAWL = { status: 500, code: 'crawl_failed', message: 'Failed to crawl URL' };
const OTHER_PAGE = 'http://93.184.216.34/other';

function page(url: string) {
  return {
    title: 'Page',
    markdown: 'page body',
    text: 'page body',
    content: 'page body',
    backend: 'fetch' as const,
    metadata: { url },
  };
}

async function webFetchBatch(args: { query?: string } = {}) {
  const { createAfRschMcpTools } = await import('../src/lib/mcp/server');
  const { SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  const tool = createAfRschMcpTools({ actor: SYSTEM_ADMIN_ACTOR, authMethod: 'api_key' }).find(
    (t) => t.name === 'rsch_web_fetch',
  )!;
  const handler = tool.handler as (
    a: unknown,
    ctx: unknown,
  ) => Promise<{ results: Array<{ url: string; markdown: string; error?: string }> }>;
  return (await handler({ urls: [PAGE, OTHER_PAGE], ...args }, undefined)).results;
}

test('rsch_web_fetch: a thrown scraper error fails only its own URL', async () => {
  const { default: Scraper } = await import('../src/lib/scraper');
  vi.spyOn(Scraper, 'scrapeRich').mockImplementation(async (url) => {
    if (url === PAGE) throw thrown();
    return page(url);
  });
  const log = await spyWarn();
  const [failed, ok] = await webFetchBatch();
  assert.equal(failed!.url, PAGE);
  assert.equal(failed!.error, 'Failed to scrape URL');
  assert.equal(failed!.markdown, '');
  assert.equal(ok!.markdown, 'page body');
  assert.equal(ok!.error, undefined);
  assert.ok(!JSON.stringify([failed, ok]).includes(SECRET));
  assert.deepEqual(log.mock.calls, [['web fetch failed', { errorKind: 'Error' }]]);
});

test('rsch_web_fetch: a thrown excerpt error fails only its own URL', async () => {
  const { default: Scraper } = await import('../src/lib/scraper');
  vi.spyOn(Scraper, 'scrapeRich').mockImplementation(async (url) => page(url));
  const excerpts = await import('../src/lib/mcp/excerpts');
  vi.spyOn(excerpts, 'extractExcerpts')
    .mockRejectedValueOnce(thrown())
    .mockResolvedValue({ excerpts: [], markdown: '' });
  const log = await spyWarn();
  const results = await webFetchBatch({ query: 'body' });
  assert.deepEqual(
    results.map((r) => r.error),
    ['Failed to scrape URL', undefined],
  );
  assert.ok(!JSON.stringify(results).includes(SECRET));
  assert.deepEqual(log.mock.calls, [['web fetch failed', { errorKind: 'Error' }]]);
});

for (const source of ['scrapeRich', 'validateScrapeUrl'] as const) {
  test(`ingestUrl: a thrown ${source} error gives a fixed 500 and is logged`, async () => {
    if (source === 'scrapeRich') {
      const { default: Scraper } = await import('../src/lib/scraper');
      vi.spyOn(Scraper, 'scrapeRich').mockRejectedValue(thrown());
    } else {
      const urlSecurity = await import('../src/lib/utils/urlSecurity');
      vi.spyOn(urlSecurity, 'validateScrapeUrl').mockRejectedValue(thrown());
    }
    const log = await spyWarn();
    const { ingestUrl, SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
    await assert.rejects(ingestUrl({ url: PAGE }, SYSTEM_ADMIN_ACTOR), FIXED_CRAWL);
    assert.deepEqual(log.mock.calls, [['RAG URL crawl failed', { errorKind: 'Error' }]]);
  });
}

test('POST /api/crawls: a thrown scraper error answers the fixed message', async () => {
  const { default: Scraper } = await import('../src/lib/scraper');
  vi.spyOn(Scraper, 'scrapeRich').mockRejectedValue(thrown());
  await spyWarn();
  const { POST } = await import('../src/app/api/crawls/route');
  const res = await POST(
    new Request('http://127.0.0.1:3000/api/crawls', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3000' },
      body: JSON.stringify({ url: PAGE }),
    }),
  );
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'crawl_failed', message: 'Failed to crawl URL' });
});

const REFUSAL = { status: 400, code: 'invalid_request', message: 'Invalid URL format.' };

test('ingestUrl: a URL validation refusal keeps its message and status', async () => {
  const { ingestUrl, SYSTEM_ADMIN_ACTOR } = await import('../src/lib/rag/service');
  await assert.rejects(ingestUrl({ url: 'not a url' }, SYSTEM_ADMIN_ACTOR), REFUSAL);
});

async function storedUrlDocument(url: string) {
  const { default: Scraper } = await import('../src/lib/scraper');
  const spy = vi.spyOn(Scraper, 'scrapeRich').mockResolvedValue(page(url));
  const service = await import('../src/lib/rag/service');
  const { document } = await service.ingestUrl({ url }, service.SYSTEM_ADMIN_ACTOR);
  const stored = async () => {
    const { ragRepo } = await import('../src/lib/rag/repository');
    return (await ragRepo.getDocumentById(document.id, document.tenantId))!;
  };
  const recrawl = () => service.recrawlDocument(document.id, service.SYSTEM_ADMIN_ACTOR);
  return { spy, stored, recrawl };
}

test('recrawlDocument: a thrown scraper error stores and answers the fixed message', async () => {
  const doc = await storedUrlDocument('http://93.184.216.34/recrawl-scrape');
  doc.spy.mockRejectedValue(thrown());
  await spyWarn();
  await assert.rejects(doc.recrawl(), FIXED_CRAWL);
  const after = await doc.stored();
  assert.equal(after.crawlStatus, 'error');
  assert.equal(after.crawlError, 'Failed to crawl URL');
});

test('recrawlDocument: another thrown error is logged and not stored as its text', async () => {
  const doc = await storedUrlDocument('http://93.184.216.34/recrawl-repo');
  const { ragRepo } = await import('../src/lib/rag/repository');
  vi.spyOn(ragRepo, 'findDocumentByCanonicalUrl').mockRejectedValue(thrown());
  const log = await spyWarn();
  await assert.rejects(doc.recrawl());
  assert.equal((await doc.stored()).crawlError, 'Failed to crawl URL');
  assert.deepEqual(log.mock.calls, [['RAG URL recrawl failed', { errorKind: 'Error' }]]);
});

test('recrawlDocument: a URL validation refusal is stored with its message', async () => {
  const doc = await storedUrlDocument('http://93.184.216.34/recrawl-refused');
  const urlSecurity = await import('../src/lib/utils/urlSecurity');
  vi.spyOn(urlSecurity, 'validateScrapeUrl').mockResolvedValue({
    allowed: false,
    reason: REFUSAL.message,
  });
  await assert.rejects(doc.recrawl(), REFUSAL);
  assert.equal((await doc.stored()).crawlError, REFUSAL.message);
});

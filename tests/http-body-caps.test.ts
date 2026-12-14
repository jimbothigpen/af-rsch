import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mockSafeFetchTransport } from './mockSafeFetch';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-body-caps-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';

const ENV_KEYS = [
  'SCRAPER_MAX_BYTES',
  'SCRAPER_MAX_PDF_BYTES',
  'SEARCH_MAX_RESPONSE_BYTES',
  'BRAVE_SEARCH_API_KEY',
  'BRAVE_SEARCH_API_URL',
  'SEARCH_PROVIDER',
  'SEARXNG_API_URL',
] as const;

function saveEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

test('httpBody: declared Content-Length over the cap is rejected before reading', async () => {
  const { assertDeclaredLength, ResponseTooLargeError } = await import(
    '../src/lib/utils/httpBody'
  );
  const res = new Response('small', { headers: { 'content-length': '999999999' } });
  assert.throws(
    () => assertDeclaredLength(res, 1024, 'Test'),
    ResponseTooLargeError,
  );
});

test('httpBody: oversized streams are truncated with a marker for text', async () => {
  const { readTextCapped, TRUNCATION_MARKER } = await import(
    '../src/lib/utils/httpBody'
  );
  const res = new Response('x'.repeat(5000));
  const out = await readTextCapped(res, 1000, 'Test');
  assert.equal(out.truncated, true);
  assert.equal(out.text.length, 1000 + TRUNCATION_MARKER(1000).length);
  assert.ok(out.text.startsWith('x'.repeat(1000)));
  assert.ok(out.text.includes('truncated'));
});

test('httpBody: oversized binary bodies are rejected, not truncated', async () => {
  const { readBufferCapped, ResponseTooLargeError } = await import(
    '../src/lib/utils/httpBody'
  );
  await assert.rejects(
    () => readBufferCapped(new Response('y'.repeat(4000)), 512, 'PDF'),
    ResponseTooLargeError,
  );
});

test('httpBody: oversized JSON bodies are rejected', async () => {
  const { readJsonCapped, ResponseTooLargeError } = await import(
    '../src/lib/utils/httpBody'
  );
  await assert.rejects(
    () =>
      readJsonCapped(
        Response.json({ pad: 'z'.repeat(4000) }),
        256,
        'Brave',
      ),
    ResponseTooLargeError,
  );
});

test('fetchScraper: oversized HTML is truncated, not buffered whole', async (t) => {
  const saved = saveEnv();
  clearEnv();
  // getTextMaxBytes() clamps to a 64 KiB floor, so drive the cap with a larger body.
  process.env.SCRAPER_MAX_BYTES = '65536';
  try {
    const html = `<html><head><title>Big</title></head><body><p>${'a'.repeat(300000)}</p></body></html>`;
    mockSafeFetchTransport(t, () =>
      new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );
    const { FetchScraper } = await import('../src/lib/scraper/fetchScraper');
    const out = await new FetchScraper().scrape('https://93.184.216.34/big');
    assert.equal(out.backend, 'fetch');
    assert.ok(
      out.rawHtml && out.rawHtml.length <= 65536 + 200,
      'raw HTML must be capped near SCRAPER_MAX_BYTES',
    );
    assert.ok(out.rawHtml?.includes('truncated'), 'truncation marker expected');
  } finally {
    restoreEnv(saved);
  }
});

test('brave: oversized JSON response is rejected', async (t) => {
  const saved = saveEnv();
  clearEnv();
  process.env.BRAVE_SEARCH_API_KEY = 'brave-key';
  mockSafeFetchTransport(t, () =>
    Response.json({ web: { results: [{ title: 'x'.repeat(200000), url: 'https://example.com' }] } }),
  );
  try {
    process.env.SEARCH_MAX_RESPONSE_BYTES = '1024';
    const { createBraveProvider } = await import('../src/lib/search/providers/brave');
    await assert.rejects(() => createBraveProvider().search('q'), /cap|exceeded/i);
  } finally {
    restoreEnv(saved);
  }
});

test('brave: offset is a zero-based page index clamped to 0..9', async (t) => {
  const saved = saveEnv();
  clearEnv();
  process.env.BRAVE_SEARCH_API_KEY = 'brave-key';
  const offsets: (string | null)[] = [];
  mockSafeFetchTransport(t, (req) => {
    offsets.push(new URL(req.url).searchParams.get('offset'));
    return Response.json({ web: { results: [] } });
  });
  try {
    const { createBraveProvider } = await import('../src/lib/search/providers/brave');
    const provider = createBraveProvider();
    await provider.search('q', { pageno: 1 });
    await provider.search('q', { pageno: 2 });
    await provider.search('q', { pageno: 11 });
    assert.deepEqual(offsets, [null, '1', '9']);
  } finally {
    restoreEnv(saved);
  }
});

test('brave: language mapping drops unsupported codes', async () => {
  const { mapBraveLanguage } = await import('../src/lib/search/providers/brave');
  assert.equal(mapBraveLanguage('en'), 'en');
  assert.equal(mapBraveLanguage('en-US'), 'en');
  assert.equal(mapBraveLanguage('zh-tw'), 'zh-hant');
  assert.equal(mapBraveLanguage('pt'), 'pt-br');
  assert.equal(mapBraveLanguage('all'), undefined);
  assert.equal(mapBraveLanguage('klingon'), undefined);
  assert.equal(mapBraveLanguage(undefined), undefined);
});

test('brave: non-https endpoint override is refused', async () => {
  const saved = saveEnv();
  clearEnv();
  process.env.BRAVE_SEARCH_API_URL = 'http://brave.test/search';
  try {
    const { getBraveSearchUrl } = await import('../src/lib/search/providers/brave');
    assert.throws(() => getBraveSearchUrl(), /must use https/);
  } finally {
    restoreEnv(saved);
  }
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
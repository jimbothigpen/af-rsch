import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-ssrf-redirect-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
delete process.env.SCRAPER_ALLOW_INTERNAL_URLS;
delete process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS;

const PUBLIC_IP = '93.184.216.34';
const PUBLIC_URL = `https://${PUBLIC_IP}/article`;

type Recorded = { url: string; redirect?: RequestRedirect };

function recordingFetch(
  t: { mock: { method: (target: unknown, name: string, impl: (...args: any[]) => any) => any } },
  handler: (url: string, hop: number) => Response,
) {
  const calls: Recorded[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, redirect: init?.redirect });
    return handler(url, calls.length - 1);
  });
  return calls;
}

function redirectTo(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

test('fetchWithUrlValidation: manual redirect mode, max 5 hops', async (t) => {
  const calls = recordingFetch(t, () => new Response('ok', { status: 200 }));
  const { fetchWithUrlValidation, MAX_REDIRECT_HOPS } = await import(
    '../src/lib/utils/urlSecurity'
  );

  assert.equal(MAX_REDIRECT_HOPS, 5);
  const res = await fetchWithUrlValidation(PUBLIC_URL);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].redirect, 'manual');
});

test('fetchWithUrlValidation: blocks redirect to loopback', async (t) => {
  const calls = recordingFetch(t, () => redirectTo('http://127.0.0.1:8080/admin'));
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  await assert.rejects(
    () => fetchWithUrlValidation(PUBLIC_URL),
    /Blocked URL "http:\/\/127\.0\.0\.1:8080\/admin"/,
  );
  assert.equal(calls.length, 1, 'private redirect target must never be requested');
});

test('fetchWithUrlValidation: blocks redirect to link-local metadata', async (t) => {
  const calls = recordingFetch(t, () =>
    redirectTo('http://169.254.169.254/latest/meta-data/iam/security-credentials/'),
  );
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  await assert.rejects(() => fetchWithUrlValidation(PUBLIC_URL), /169\.254\.169\.254/);
  assert.equal(calls.length, 1);
});

test('fetchWithUrlValidation: blocks redirect to RFC 1918 host', async (t) => {
  const calls = recordingFetch(t, () => redirectTo('http://10.0.0.5/internal')); // af-verify-scrub-ignore: synthetic RFC 1918 SSRF fixture
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  await assert.rejects(() => fetchWithUrlValidation(PUBLIC_URL), /10\.0\.0\.5/);
  assert.equal(calls.length, 1);
});

test('fetchWithUrlValidation: blocks redirect chain longer than 5 hops', async (t) => {
  const calls = recordingFetch(t, (_url, hop) => redirectTo(`https://${PUBLIC_IP}/hop-${hop + 1}`));
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  await assert.rejects(
    () => fetchWithUrlValidation(PUBLIC_URL),
    /more than 5 hops/,
  );
  assert.equal(calls.length, 6, 'original + 5 followed hops, sixth redirect refused');
});

test('fetchWithUrlValidation: follows safe redirects and returns final response', async (t) => {
  const calls = recordingFetch(t, (url) =>
    url.endsWith('/article')
      ? redirectTo(`https://${PUBLIC_IP}/final`)
      : new Response('final body', { status: 200 }),
  );
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  const res = await fetchWithUrlValidation(PUBLIC_URL);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'final body');
  assert.deepEqual(
    calls.map((c) => c.url),
    [PUBLIC_URL, `https://${PUBLIC_IP}/final`],
  );
});

test('fetchWithUrlValidation: relative Location is resolved against current hop', async (t) => {
  const calls = recordingFetch(t, (url) =>
    url.endsWith('/article') ? redirectTo('/next') : new Response('next', { status: 200 }),
  );
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  await fetchWithUrlValidation(PUBLIC_URL);
  assert.deepEqual(
    calls.map((c) => c.url),
    [PUBLIC_URL, `https://${PUBLIC_IP}/next`],
  );
});

test('FetchScraper: does not follow a redirect into private space', async (t) => {
  const calls = recordingFetch(t, () => redirectTo('http://192.168.1.10/secret')); // af-verify-scrub-ignore: synthetic RFC 1918 SSRF fixture
  const { FetchScraper } = await import('../src/lib/scraper/fetchScraper');

  await assert.rejects(() => new FetchScraper().scrape(PUBLIC_URL), /192\.168\.1\.10/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].redirect, 'manual');
});

test('Crawl4AIScraper: PDF redirect into private space is not followed', async (t) => {
  const pdfUrl = `https://${PUBLIC_IP}/paper.pdf`;
  const calls = recordingFetch(t, (url) => {
    if (url === pdfUrl) return redirectTo('http://169.254.169.254/latest/meta-data');
    return Response.json({ markdown: '# Article\n\nBody' });
  });
  const { Crawl4AIScraper } = await import('../src/lib/scraper/crawl4ai');

  const scraper = new Crawl4AIScraper({
    crawl4aiUrl: `https://${PUBLIC_IP}/crawler`,
    crawl4aiApiToken: '',
  });
  const result = await scraper.scrape(pdfUrl);
  assert.equal(result.backend, 'crawl4ai');
  assert.equal(
    calls.some((c) => c.url.includes('169.254.169.254')),
    false,
    'metadata redirect must never be requested',
  );
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
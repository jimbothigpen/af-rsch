import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SafeFetchError } from '@agent-fabric/core/net';
import { mockSafeFetchTransport } from './mockSafeFetch';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-ssrf-redirect-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
delete process.env.SCRAPER_ALLOW_INTERNAL_URLS;
delete process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS;

const PUBLIC_IP = '93.184.216.34';
const PUBLIC_URL = `https://${PUBLIC_IP}/article`;

type Recorded = { url: string };

function recordingFetch(
  t: { mock: { method: (target: unknown, name: string, impl: (...args: any[]) => any) => any } },
  handler: (url: string, hop: number) => Response,
) {
  return mockSafeFetchTransport(t, (req, hop) => handler(req.url, hop), {
    dnsAddress: PUBLIC_IP,
    dnsFamily: 4,
  });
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
});

test('fetchWithUrlValidation: blocks redirect to loopback', async (t) => {
  const calls = recordingFetch(t, () => redirectTo('http://127.0.0.1:8080/admin'));
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  await assert.rejects(
    () => fetchWithUrlValidation(PUBLIC_URL),
    (err: unknown) => err instanceof SafeFetchError,
  );
  assert.equal(calls.length, 1, 'private redirect target must never be requested');
});

test('fetchWithUrlValidation: blocks redirect to link-local metadata', async (t) => {
  const calls = recordingFetch(t, () =>
    redirectTo('http://169.254.169.254/latest/meta-data/iam/security-credentials/'),
  );
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  await assert.rejects(
    () => fetchWithUrlValidation(`http://${PUBLIC_IP}/article`),
    (err: unknown) => err instanceof SafeFetchError && err.code === 'blocked_address',
  );
  assert.equal(calls.length, 1);
});

test('fetchWithUrlValidation: blocks redirect to RFC 1918 host', async (t) => {
  const calls = recordingFetch(t, () => redirectTo('http://10.0.0.5/internal')); // af-verify-scrub-ignore: synthetic RFC 1918 SSRF fixture
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  await assert.rejects(
    () => fetchWithUrlValidation(`http://${PUBLIC_IP}/article`),
    (err: unknown) => err instanceof SafeFetchError && err.code === 'blocked_address',
  );
  assert.equal(calls.length, 1);
});

test('fetchWithUrlValidation: blocks redirect chain longer than 5 hops', async (t) => {
  const calls = recordingFetch(t, (_url, hop) => redirectTo(`https://${PUBLIC_IP}/hop-${hop + 1}`));
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  await assert.rejects(
    () => fetchWithUrlValidation(PUBLIC_URL),
    /Exceeded 5 redirects/,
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

  await assert.rejects(
    () => new FetchScraper().scrape(`http://${PUBLIC_IP}/article`),
    (err: unknown) => err instanceof SafeFetchError && err.code === 'blocked_address',
  );
  assert.equal(calls.length, 1);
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

test('isPrivateOrReservedIp: IPv6 embedded IPv4 forms are blocked', async () => {
  const { isPrivateOrReservedIp } = await import('../src/lib/utils/urlSecurity');

  for (const ip of [
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '::127.0.0.1',
    '::7f00:1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::7f00:1',
    '64:ff9b:1::a9fe:a9fe',
    '192.0.0.192',
    '192.0.2.1',
    '198.51.100.1',
    '203.0.113.1',
    '2002:a9fe:a9fe::1',
    '2002:7f00:1::',
    '::1',
    '::',
    'fe80::1',
    'fe80::abcd',
    'febf::1',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
  ]) {
    assert.equal(isPrivateOrReservedIp(ip), true, `${ip} must be blocked`);
  }

  for (const ip of ['2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateOrReservedIp(ip), false, `${ip} must be allowed`);
  }
  assert.equal(isPrivateOrReservedIp('2001:db8::1'), true, '2001:db8::/32 documentation is blocked by core');

  assert.equal(isPrivateOrReservedIp('[::ffff:127.0.0.1]'), true);
  assert.equal(isPrivateOrReservedIp('fe80::1%eth0'), true);
  assert.equal(isPrivateOrReservedIp('not-an-ip'), true);
});

test('isPrivateOrReservedIp: NAT64 well-known /96 is unwrapped, local-use /48 is blanket-blocked', async () => {
  const { isPrivateOrReservedIp } = await import('../src/lib/utils/urlSecurity');

  // 64:ff9b::/96 well-known prefix: IPv4 in the last 32 bits, unwrap and re-check.
  assert.equal(isPrivateOrReservedIp('64:ff9b::808:808'), false, '8.8.8.8 via NAT64 must be allowed');
  assert.equal(isPrivateOrReservedIp('64:ff9b::a9fe:a9fe'), true, 'metadata via NAT64 must be blocked');
  assert.equal(isPrivateOrReservedIp('64:ff9b::7f00:1'), true, 'loopback via NAT64 must be blocked');
  assert.equal(isPrivateOrReservedIp('64:ff9b::a00:1'), true, 'RFC 1918 via NAT64 must be blocked');

  // 64:ff9b:1::/48 local-use prefix: RFC 6052 places the IPv4 at a
  // prefix-length-dependent offset, so no single unwrap is safe -> block all.
  for (const ip of [
    '64:ff9b:1:abcd::a9fe:a9fe', // /96 layout
    '64:ff9b:1:abcd:0:0:7f00:1', // /96 layout, loopback
    '64:ff9b:1:abcd:a9:fea9:fe00:0', // /64 layout
    '64:ff9b:1:808:808::', // /48-adjacent layout, 8.8.8.8
    '64:ff9b:1::a9fe:a9fe',
    '64:ff9b:1::808:808',
    '64:ff9b:1:a9fe:a9fe::',
  ]) {
    assert.equal(isPrivateOrReservedIp(ip), true, `${ip} must be blocked (local-use NAT64)`);
  }

  assert.equal(isPrivateOrReservedIp('64:ff9b:2::808:808'), true, 'other 64:ff9b::/32 ranges stay blocked');
});

test('isPrivateOrReservedIp: IPv4-translated, site-local, and Teredo ranges are blocked', async () => {
  const { isPrivateOrReservedIp } = await import('../src/lib/utils/urlSecurity');

  assert.equal(isPrivateOrReservedIp('::ffff:0:0:0'), true); // ::ffff:0:0:0/96, IPv4 0.0.0.0
  assert.equal(isPrivateOrReservedIp('::ffff:0:1.2.3.4'), false, 'public IPv4 via translated prefix allowed');
  assert.equal(isPrivateOrReservedIp('::ffff:0:7f00:1'), true, 'loopback via translated prefix blocked');
  assert.equal(isPrivateOrReservedIp('::ffff:0:a9fe:a9fe'), true);
  assert.equal(isPrivateOrReservedIp('fec0::1'), true); // fec0::/10 site-local
  assert.equal(isPrivateOrReservedIp('feff::1'), true);
  assert.equal(isPrivateOrReservedIp('2001::1'), true); // 2001::/32 Teredo
  assert.equal(isPrivateOrReservedIp('2001:0:4136:e378:8000:63bf:3fff:fdd2'), true);
  assert.equal(isPrivateOrReservedIp('2001:db8::1'), true, '2001:db8::/32 documentation is blocked by core');
});

test('validateScrapeUrl: bracketed IPv6 literals bypassing IPv4 checks are blocked', async () => {
  const { validateScrapeUrl } = await import('../src/lib/utils/urlSecurity');

  for (const url of [
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/latest/meta-data',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://[::1]/',
    'http://[fe80::1]/',
    'http://[fec0::1]/',
    'http://[2001::1]/',
    'http://[fd00::1]/',
    'http://[2002:a9fe:a9fe::1]/',
  ]) {
    const check = await validateScrapeUrl(url);
    assert.equal(check.allowed, false, `${url} must be blocked`);
  }

  assert.equal((await validateScrapeUrl('http://[2606:2800:220:1::1]/')).allowed, true);
  assert.equal((await validateScrapeUrl('http://[64:ff9b::808:808]/')).allowed, true);

  for (const url of [
    'http://[64:ff9b:1:abcd::a9fe:a9fe]/',
    'http://[64:ff9b:1:abcd:0:0:7f00:1]/',
    'http://[64:ff9b:1:abcd:a9:fea9:fe00:0]/',
  ]) {
    const check = await validateScrapeUrl(url);
    assert.equal(check.allowed, false, `${url} must be blocked (local-use NAT64)`);
  }
});

test('validateScrapeUrl: DNS answers pointing at IPv6 embedded IPv4 are blocked', async (t) => {
  const dns = (await import('node:dns/promises')).default;
  const lookup = t.mock.method(dns, 'lookup', async () => [
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    { address: '::ffff:169.254.169.254', family: 6 },
  ]);
  const { validateScrapeUrl } = await import('../src/lib/utils/urlSecurity');

  const check = await validateScrapeUrl('https://rebind.example.com/page');
  assert.equal(check.allowed, false);
  assert.match(String(check.reason), /private\/reserved IP/);

  lookup.mock.mockImplementation(async () => [
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ]);
  assert.equal((await validateScrapeUrl('https://rebind.example.com/page')).allowed, true);
});

test('fetchWithUrlValidation: multi-hop chain ending at metadata is blocked at the last hop', async (t) => {
  const startUrl = `http://${PUBLIC_IP}/article`;
  const calls = recordingFetch(t, (url) => {
    if (url.endsWith('/article')) return redirectTo(`http://${PUBLIC_IP}/hop-1`);
    if (url.endsWith('/hop-1')) return redirectTo(`http://${PUBLIC_IP}/hop-2`);
    if (url.endsWith('/hop-2')) return redirectTo('http://[::ffff:169.254.169.254]/latest/meta-data');
    return new Response('should not be reached', { status: 200 });
  });
  const { fetchWithUrlValidation } = await import('../src/lib/utils/urlSecurity');

  await assert.rejects(
    () => fetchWithUrlValidation(startUrl),
    (err: unknown) => err instanceof SafeFetchError && err.code === 'blocked_address',
  );
  assert.deepEqual(
    calls.map((c) => c.url),
    [startUrl, `http://${PUBLIC_IP}/hop-1`, `http://${PUBLIC_IP}/hop-2`],
    'metadata hop must never be requested',
  );
});

test('F28: safeFetchService allows localhost/127.0.0.1 while blocking link-local/metadata with blocked_address', async (t) => {
  const calls = mockSafeFetchTransport(
    t,
    (req) => new Response(`ok:${req.url}`, { status: 200 }),
    { dnsAddress: '127.0.0.1', dnsFamily: 4 },
  );
  const { safeFetchService } = await import('../src/lib/utils/urlSecurity');

  const resLocalhost = await safeFetchService('http://localhost:8080/search?q=test');
  assert.equal(resLocalhost.status, 200);

  const resLoopback = await safeFetchService('http://127.0.0.1:8080/health');
  assert.equal(resLoopback.status, 200);
  assert.equal(calls.length, 2);

  for (const blockedUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[fe80::1]/',
  ]) {
    await assert.rejects(
      () => safeFetchService(blockedUrl),
      (err: unknown) =>
        err instanceof SafeFetchError &&
        err.code === 'blocked_address' &&
        !/Could not resolve/i.test(err.message),
    );
  }
  assert.equal(calls.length, 2, 'link-local/metadata targets must never be requested');
});

test('egress modes: metadata and link-local refused in both public and private; loopback and LAN allowed only in private', async (t) => {
  const calls = mockSafeFetchTransport(
    t,
    (req) => new Response(`ok:${req.url}`, { status: 200 }),
    { dnsAddress: '10.0.0.5', dnsFamily: 4 }, // af-verify-scrub-ignore: synthetic RFC 1918 SSRF fixture
  );
  const { fetchWithUrlValidation, safeFetchService } = await import(
    '../src/lib/utils/urlSecurity'
  );

  const alwaysBlocked = [
    'http://169.254.169.254/latest/meta-data/',
    'http://169.254.0.1/',
    'http://[fe80::1]/',
    'http://[::ffff:169.254.169.254]/',
    'http://[fd00:ec2::254]/',
    'http://metadata.google.internal/computeMetadata/v1/', // af-verify-scrub-ignore: synthetic cloud metadata SSRF fixture
  ];

  for (const url of alwaysBlocked) {
    await assert.rejects(
      () => fetchWithUrlValidation(url),
      (err: unknown) => err instanceof SafeFetchError && err.code === 'blocked_address',
      `public mode must refuse ${url}`,
    );
    await assert.rejects(
      () => safeFetchService(url),
      (err: unknown) => err instanceof SafeFetchError && err.code === 'blocked_address',
      `private mode must refuse ${url}`,
    );
  }
  assert.equal(calls.length, 0, 'metadata and link-local must never be requested');

  const privateOnly = [
    'http://127.0.0.1:8080/health',
    'http://[::1]:8080/health',
    'http://localhost:8080/health',
    'http://10.0.0.5/internal', // af-verify-scrub-ignore: synthetic RFC 1918 SSRF fixture
    'http://172.16.0.1/internal', // af-verify-scrub-ignore: synthetic RFC 1918 SSRF fixture
    'http://192.168.1.10/internal', // af-verify-scrub-ignore: synthetic RFC 1918 SSRF fixture
    'http://[fd00::1]/internal',
  ];

  for (const url of privateOnly) {
    await assert.rejects(
      () => fetchWithUrlValidation(url),
      (err: unknown) => err instanceof SafeFetchError && (err.code === 'blocked_address' || err.code === 'invalid_port'),
      `public mode must refuse ${url}`,
    );
  }
  assert.equal(calls.length, 0, 'public mode must never request loopback or LAN');

  for (const url of privateOnly) {
    const res = await safeFetchService(url);
    assert.equal(res.status, 200, `private mode must allow ${url}`);
  }
  assert.equal(calls.length, privateOnly.length);
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
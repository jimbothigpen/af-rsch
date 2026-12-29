import dns from 'node:dns/promises';
import { afterAll, afterEach, beforeAll, test, vi } from 'vitest';
import assert from 'node:assert/strict';

/** Cloud metadata and link-local destinations are refused whatever access is allowed. */

const ALWAYS_BLOCKED_HOSTS = [
  '169.254.169.254',
  '169.254.170.2',
  '169.254.1.1',
  '2852039166',
  '100.100.100.200',
  '[fe80::1]',
  '[febf::1]',
  '[fd00:ec2::254]',
  '[::ffff:169.254.169.254]',
  '[::ffff:0:a9fe:a9fe]',
  '[64:ff9b::a9fe:a9fe]',
  '[64:ff9b:1::a9fe:a9fe]',
  '[64:ff9b:2::a9fe:a9fe]',
  '[64:ff9b::6464:64c8]',
  '[2002:a9fe:a9fe::1]',
  'metadata.google.internal',
  'metadata.google.internal.',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
];

/** What an operator-allowed name may resolve to and still be refused. */
const ALWAYS_BLOCKED_ADDRESSES = [
  '169.254.169.254',
  'fe80::1',
  'fd00:ec2::254',
  '::ffff:a9fe:a9fe',
  '64:ff9b::a9fe:a9fe',
  '100.100.100.200',
];

const modes = {
  'SCRAPER_ALLOW_INTERNAL_URLS': () => {
    process.env.SCRAPER_ALLOW_INTERNAL_URLS = 'true';
  },
  'SCRAPER_ALLOWED_INTERNAL_HOSTS': (hosts: string[]) => {
    process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS = hosts.join(',');
  },
};

beforeAll(() => {
  delete process.env.SCRAPER_ALLOW_INTERNAL_URLS;
  delete process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS;
  delete process.env.OUTBOUND_ALLOWED_HOSTS;
  delete process.env.OUTBOUND_ALLOW_PRIVATE;
});

afterEach(() => {
  delete process.env.SCRAPER_ALLOW_INTERNAL_URLS;
  delete process.env.SCRAPER_ALLOWED_INTERNAL_HOSTS;
  vi.restoreAllMocks();
});

afterAll(() => vi.restoreAllMocks());

function resolveTo(...addresses: string[]) {
  vi.spyOn(dns, 'lookup').mockImplementation((async () =>
    addresses.map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    }))) as never);
}

for (const [mode, allow] of Object.entries(modes)) {
  test(`validateScrapeUrl: ${mode} never allows a metadata or link-local host`, async () => {
    const { validateScrapeUrl } = await import('../src/lib/utils/urlSecurity');
    resolveTo('10.0.0.5');
    allow(ALWAYS_BLOCKED_HOSTS.map((h) => new URL(`http://${h}/`).hostname));
    const allowed: string[] = [];
    for (const host of ALWAYS_BLOCKED_HOSTS) {
      const check = await validateScrapeUrl(`http://${host}/latest/meta-data`);
      if (check.allowed) allowed.push(host);
    }
    assert.deepEqual(allowed, []);
  });

  test(`validateScrapeUrl: ${mode} never allows a name resolving to metadata`, async () => {
    const { validateScrapeUrl } = await import('../src/lib/utils/urlSecurity');
    allow(['svc.corp.example']);
    const allowed: string[] = [];
    for (const address of ALWAYS_BLOCKED_ADDRESSES) {
      // One good record beside the bad one does not admit the name.
      resolveTo('10.0.0.5', address);
      const check = await validateScrapeUrl('http://svc.corp.example/');
      if (check.allowed) allowed.push(address);
    }
    assert.deepEqual(allowed, []);
  });

  test(`validateScrapeUrl: ${mode} still allows internal destinations`, async () => {
    const { validateScrapeUrl } = await import('../src/lib/utils/urlSecurity');
    const hosts = ['127.0.0.1', 'localhost', '10.0.0.5', '[::1]', '[fd12::1]', 'svc.internal'];
    resolveTo('10.0.0.5');
    allow(hosts);
    for (const host of hosts) {
      const check = await validateScrapeUrl(`http://${host}:8080/`);
      assert.equal(check.allowed, true, `${host}: ${check.reason}`);
    }
  });
}

test('MCP guard and Playwright handler refuse metadata with internal access on', async () => {
  const { assertMcpServerUrlSafe } = await import('../src/lib/mcp/client');
  const { createPlaywrightSsrfRouteHandler } = await import(
    '../src/lib/scraper/playwrightScraper'
  );
  process.env.SCRAPER_ALLOW_INTERNAL_URLS = 'true';
  await assert.rejects(() => assertMcpServerUrlSafe('http://[fd00:ec2::254]/mcp'));

  const calls: string[] = [];
  await createPlaywrightSsrfRouteHandler()({
    request: () => ({ url: () => 'http://169.254.169.254/latest/meta-data' }),
    fetch: async () => {
      throw new Error('must not be fetched');
    },
    fulfill: async () => void calls.push('fulfill'),
    abort: async (code?: string) => void calls.push(`abort:${code}`),
  } as never);
  assert.deepEqual(calls, ['abort:blockedbyclient']);
});

test('safeFetch paths refuse metadata in private egress', async () => {
  const { fetchWithUrlValidation, safeFetchService } = await import(
    '../src/lib/utils/urlSecurity'
  );
  for (const url of [
    'http://169.254.169.254/',
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/',
    'http://[::ffff:169.254.169.254]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://metadata.google.internal/',
  ]) {
    for (const call of [
      () => safeFetchService(url),
      () => fetchWithUrlValidation(url, {}, { allowPrivate: true }),
    ]) {
      await assert.rejects(call, { code: 'blocked_address' }, url);
    }
  }
});

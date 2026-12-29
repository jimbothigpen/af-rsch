import { afterAll, afterEach, onTestFinished, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SafeFetchError } from '@agent-fabric/core/net';
import { mockSafeFetchTransport } from './mockSafeFetch';

const safeFetchCalls: Array<{ url: string; options: Record<string, unknown> }> = [];
vi.mock('@agent-fabric/core/net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-fabric/core/net')>();
  return {
    ...actual,
    safeFetch: vi.fn((url: string, options?: Record<string, unknown>) => {
      safeFetchCalls.push({ url, options: options ?? {} });
      return actual.safeFetch(url, options as never);
    }),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-search-providers-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.SEED_DEFAULTS = 'false';

const ENV_KEYS = [
  'AF_RSCH_SEARCH_PROVIDER',
  'AF_RSCH_SEARXNG_API_URL',
  'AF_RSCH_BRAVE_SEARCH_API_KEY',
  'AF_RSCH_BRAVE_SEARCH_API_URL',
  'AF_RSCH_PII_GUARD_DEFAULT_ON',
] as const;

type SavedEnv = Record<string, string | undefined>;

function saveEnv(): SavedEnv {
  const saved: SavedEnv = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  return saved;
}

function restoreEnv(saved: SavedEnv) {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

async function setSearxng(url = 'http://searxng.test') {
  const { default: configManager } = await import('../src/lib/config');
  const original = configManager.getConfig.bind(configManager);
  configManager.getConfig = ((key: string, fallback?: unknown) =>
    key === 'search.searxngURL' ? url : original(key, fallback)) as typeof configManager.getConfig;
  return () => {
    configManager.getConfig = original;
  };
}

test('search providers: auto prefers SearXNG, falls back to Brave, then errors', async () => {
  const { resolveSearchProvider } = await import('../src/lib/search/providers');
  const saved = saveEnv();
  try {
    clearEnv();
    const restore = await setSearxng('http://searxng.test');
    try {
      assert.equal(resolveSearchProvider().id, 'searxng');
    } finally {
      restore();
    }

    process.env.AF_RSCH_BRAVE_SEARCH_API_KEY = 'brave-key';
    assert.equal(resolveSearchProvider().id, 'brave');

    clearEnv();
    const restoreEmpty = await setSearxng('');
    try {
      assert.throws(() => resolveSearchProvider(), /No search provider configured/);
    } finally {
      restoreEmpty();
    }
  } finally {
    restoreEnv(saved);
  }
});

test('search providers: explicit selection fails loudly when unconfigured', async () => {
  const { resolveSearchProvider } = await import('../src/lib/search/providers');
  const saved = saveEnv();
  try {
    clearEnv();
    process.env.AF_RSCH_SEARCH_PROVIDER = 'brave';
    assert.throws(() => resolveSearchProvider(), /AF_RSCH_BRAVE_SEARCH_API_KEY is not configured/);

    process.env.AF_RSCH_SEARCH_PROVIDER = 'searxng';
    const restore = await setSearxng('');
    try {
      assert.throws(() => resolveSearchProvider(), /AF_RSCH_SEARXNG_API_URL is not configured/);
    } finally {
      restore();
    }
  } finally {
    restoreEnv(saved);
  }
});

test('brave provider: sends auth header and maps web results', async () => {
  const saved = saveEnv();
  clearEnv();
  process.env.AF_RSCH_BRAVE_SEARCH_API_KEY = 'brave-key';
  process.env.AF_RSCH_BRAVE_SEARCH_API_URL = 'https://brave.test/res/v1/web/search';

  const calls: { url: URL; headers: Record<string, string> }[] = [];
  mockSafeFetchTransport((req) => {
    calls.push({
      url: new URL(req.url),
      headers: req.headers,
    });
    return Response.json({
      web: {
        results: [
          { title: 'First', url: 'https://example.com/a', description: 'Alpha' },
          { title: '', url: 'https://example.com/b' },
          { title: 'No url' },
        ],
      },
    });
  });

  try {
    const { createBraveProvider } = await import('../src/lib/search/providers/brave');
    const out = await createBraveProvider().search('alpha beta', {
      pageno: 2,
      time_range: 'week',
      language: 'en',
    });

    assert.equal(calls.length, 1);
    assert.ok(calls[0]);
    assert.equal(calls[0].url.searchParams.get('q'), 'alpha beta');
    assert.equal(calls[0].url.searchParams.get('count'), '20');
    assert.equal(calls[0].url.searchParams.get('offset'), '1', 'offset is a zero-based page index');
    assert.equal(calls[0].url.searchParams.get('freshness'), 'pw');
    assert.equal(calls[0].url.searchParams.get('search_lang'), 'en');
    assert.equal(calls[0].headers['X-Subscription-Token'], 'brave-key');

    assert.deepEqual(out.results.map((r) => r.url), [
      'https://example.com/a',
      'https://example.com/b',
    ]);
    assert.ok(out.results[0]);
    assert.equal(out.results[0].content, 'Alpha');
    assert.ok(out.results[1]);
    assert.equal(out.results[1].title, 'https://example.com/b');
    assert.deepEqual(out.results[0].engines, ['brave']);
    assert.deepEqual(out.suggestions, []);
  } finally {
    restoreEnv(saved);
  }
});

test('brave provider: surfaces HTTP errors', async () => {
  const saved = saveEnv();
  clearEnv();
  process.env.AF_RSCH_BRAVE_SEARCH_API_KEY = 'brave-key';
  mockSafeFetchTransport(() =>
    new Response('nope', { status: 429, statusText: 'Too Many Requests' }),
  );
  try {
    const { createBraveProvider } = await import('../src/lib/search/providers/brave');
    await assert.rejects(
      () => createBraveProvider().search('q'),
      /Brave search error: HTTP 429/,
    );
  } finally {
    restoreEnv(saved);
  }
});

test('searxng provider: builds query params and passes results through', async () => {
  const saved = saveEnv();
  clearEnv();
  const restore = await setSearxng('http://searxng.test');
  const calls: URL[] = [];
  mockSafeFetchTransport((req) => {
    calls.push(new URL(req.url));
    return Response.json({
      results: [{ title: 'T', url: 'https://example.com/x', content: 'C' }],
      suggestions: ['s'],
    });
  });

  try {
    const { createSearxngProvider } = await import('../src/lib/search/providers/searxng');
    const out = await createSearxngProvider().search('query one', {
      engines: ['brave', 'google'],
      pageno: 3,
      categories: ['news'],
    });

    assert.equal(calls.length, 1);
    assert.ok(calls[0]);
    assert.equal(calls[0].origin, 'http://searxng.test');
    assert.equal(calls[0].searchParams.get('format'), 'json');
    assert.equal(calls[0].searchParams.get('q'), 'query one');
    assert.equal(calls[0].searchParams.get('engines'), 'brave,google');
    assert.equal(calls[0].searchParams.get('categories'), 'news');
    assert.equal(calls[0].searchParams.get('pageno'), '3');
    assert.equal(calls[0].searchParams.get('skipPiiScrub'), null);
    assert.equal(out.results.length, 1);
    assert.deepEqual(out.suggestions, ['s']);
  } finally {
    restore();
    restoreEnv(saved);
  }
});

test('searchWeb: dispatches to the configured provider', async () => {
  const saved = saveEnv();
  clearEnv();
  process.env.AF_RSCH_SEARCH_PROVIDER = 'brave';
  process.env.AF_RSCH_BRAVE_SEARCH_API_KEY = 'brave-key';
  const calls: URL[] = [];
  mockSafeFetchTransport((req) => {
    calls.push(new URL(req.url));
    return Response.json({ web: { results: [] } });
  });

  try {
    const { searchWeb } = await import('../src/lib/search/providers');
    const out = await searchWeb('dispatch test');
    assert.equal(calls.length, 1);
    assert.ok(calls[0]);
    assert.ok(calls[0].href.startsWith('https://api.search.brave.com/'));
    assert.equal(calls[0].searchParams.get('q'), 'dispatch test');
    assert.deepEqual(out.results, []);
    assert.equal(out.piiRedacted, false);
  } finally {
    restoreEnv(saved);
  }
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
test('search providers: a timed-out search says no engine answered and to try again', async () => {
  const { searchWeb } = await import('../src/lib/search/providers');
  const saved = saveEnv();
  clearEnv();
  const restore = await setSearxng('http://searxng.test');
  onTestFinished(() => {
    restore();
    restoreEnv(saved);
  });
  mockSafeFetchTransport(() => {
    throw new SafeFetchError('timeout', 'request timed out');
  });

  await assert.rejects(searchWeb('q', { skipPiiScrub: true }), {
    message: 'no search engine answered, try again (SearXNG search timed out)',
  });
});

async function lookupWithStoredAnswer(answer: string) {
  const { default: ModelRegistry } = await import('../src/lib/models/registry');
  const { runWebLookup } = await import('../src/lib/search/webLookup');
  vi.spyOn(ModelRegistry.prototype, 'getActiveProviders').mockImplementation((async () => [
    { id: 'mock', name: 'mock', chatModels: [{ key: 'm' }], embeddingModels: [{ key: 'e' }] },
  ]) as never);
  vi.spyOn(ModelRegistry.prototype, 'loadChatModel').mockImplementation(async () => ({
    generateText: async () => ({ content: answer }),
  }) as unknown as Awaited<ReturnType<InstanceType<typeof ModelRegistry>['loadChatModel']>>);
  vi.spyOn(ModelRegistry.prototype, 'loadEmbeddingModel').mockImplementation(async () => ({}) as Awaited<ReturnType<InstanceType<typeof ModelRegistry>['loadEmbeddingModel']>>);
  return runWebLookup({
    query: 'q',
    rerank: false,
    searchFn: async () => ({
      results: [1, 2, 3].map((n) => ({ title: `T${n}`, url: `https://example.com/${n}` })),
    }),
  });
}

test('web lookup summary: a cut answer keeps the summaries that arrived whole', async () => {
  const out = await lookupWithStoredAnswer(
    '{"overview":"Overview.","summaries":["Uses {braces}.","Says \\"two\\".","Thi',
  );
  assert.equal(out.overview, 'Overview.');
  assert.equal(out.summarized, true);
  assert.deepEqual(out.results.map((r) => r.summary), ['Uses {braces}.', 'Says "two".', undefined]);
});

test('web lookup summary: unescaped quotes end the summaries at the broken one', async () => {
  const out = await lookupWithStoredAnswer(
    '```json\n{"overview":"Overview.","summaries":["One.","Calls it "fast", then stops.","Three."]}\n```',
  );
  assert.equal(out.overview, 'Overview.');
  assert.deepEqual(out.results.map((r) => r.summary), ['One.', undefined, undefined]);
});

test('web lookup summary: an answer with a cut overview gives no summary', async () => {
  const out = await lookupWithStoredAnswer('{"overview":"Over');
  assert.equal(out.overview, null);
  assert.equal(out.summarized, false);
  assert.equal(out.results.length, 3);
});

test('web lookup: a failing summarizer does not fail the search', async () => {
  const { runWebLookup } = await import('../src/lib/search/webLookup');
  const out = await runWebLookup({
    query: 'q',
    rerank: false,
    searchFn: async () => ({ results: [{ title: 'T', url: 'https://example.com/1' }] }),
    summarizerFn: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(out.results.length, 1);
  assert.equal(out.overview, null);
  assert.equal(out.summarized, false);
});

test('brave provider: uses egress public and refuses private/loopback URLs even when outbound.allowPrivate is true', async () => {
  const saved = saveEnv();
  clearEnv();
  process.env.AF_RSCH_BRAVE_SEARCH_API_KEY = 'brave-key';
  process.env.AF_RSCH_BRAVE_SEARCH_API_URL = 'https://127.0.0.1/res/v1/web/search';

  const { default: configManager } = await import('../src/lib/config');
  await configManager.hydrateFromDatabase();
  const prevAllowPrivate = configManager.providerSettings?.get('outbound.allowPrivate');
  await configManager.providerSettings?.set('outbound.allowPrivate', 'true');

  const transportCalls = mockSafeFetchTransport(() => Response.json({ web: { results: [] } }));
  safeFetchCalls.length = 0;

  try {
    const { createBraveProvider } = await import('../src/lib/search/providers/brave');
    await assert.rejects(
      () => createBraveProvider().search('q'),
      (err: unknown) => err instanceof SafeFetchError && err.code === 'blocked_address',
    );
    assert.equal(transportCalls.length, 0);
    assert.equal(safeFetchCalls.length, 1);
    assert.equal(safeFetchCalls[0]?.options.egress, 'public');
    assert.equal('allowPrivate' in (safeFetchCalls[0]?.options ?? {}), false);
  } finally {
    if (prevAllowPrivate === undefined) {
      await configManager.providerSettings?.delete('outbound.allowPrivate');
    } else {
      await configManager.providerSettings?.set('outbound.allowPrivate', prevAllowPrivate);
    }
    restoreEnv(saved);
  }
});

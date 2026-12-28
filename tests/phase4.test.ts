import { afterEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { mockSafeFetchTransport } from './mockSafeFetch';

afterEach(() => {
  vi.restoreAllMocks();
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-phase4-test-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.SCRAPER_ALLOW_INTERNAL_URLS = 'true';

test('Phase 4: fetch is the built-in default scraper backend', async () => {
  const { getEnvScrapingDefaults } = await import('../src/lib/scraper/config');
  const savedBackend = process.env.AF_RSCH_SCRAPER_BACKEND;
  const savedUrl = process.env.AF_RSCH_CRAWL4AI_URL;
  try {
    delete process.env.AF_RSCH_SCRAPER_BACKEND;
    delete process.env.AF_RSCH_CRAWL4AI_URL;
    assert.equal(getEnvScrapingDefaults().backend, 'fetch');

    process.env.AF_RSCH_CRAWL4AI_URL = 'https://crawl4ai.example.com';
    assert.equal(getEnvScrapingDefaults().backend, 'crawl4ai');

    process.env.AF_RSCH_SCRAPER_BACKEND = 'playwright';
    assert.equal(getEnvScrapingDefaults().backend, 'playwright');

    process.env.AF_RSCH_SCRAPER_BACKEND = 'fetch';
    assert.equal(getEnvScrapingDefaults().backend, 'fetch');
  } finally {
    if (savedBackend === undefined) delete process.env.AF_RSCH_SCRAPER_BACKEND;
    else process.env.AF_RSCH_SCRAPER_BACKEND = savedBackend;
    if (savedUrl === undefined) delete process.env.AF_RSCH_CRAWL4AI_URL;
    else process.env.AF_RSCH_CRAWL4AI_URL = savedUrl;
  }
});

test('Phase 4: scraping config redaction & untouched-secret preservation', async () => {
  const {
    saveScrapingConfig,
    getScrapingConfig,
    getRedactedScrapingConfig,
  } = await import('../src/lib/scraper/config');
  const { REDACTED_SECRET } = await import('../src/lib/config/secrets');
  // Saving a secret needs a key; the settings are stored encrypted.
  process.env.APP_ENCRYPTION_KEY = 'phase4-settings-test-key-0123456789abcdef';

  await saveScrapingConfig({
    backend: 'crawl4ai',
    crawl4aiUrl: 'https://crawl4ai.example.com/',
    crawl4aiApiToken: 'super-secret-crawl-token',
    markdownMode: 'fit',
    timeoutMs: 25000,
    cacheTtlSeconds: 600,
    failOpenFallback: true,
  });

  const redacted = getRedactedScrapingConfig();
  assert.equal(redacted.crawl4aiUrl, 'https://crawl4ai.example.com');
  assert.equal(redacted.crawl4aiApiToken, REDACTED_SECRET);

  // Saving with REDACTED_SECRET must preserve the original token
  await saveScrapingConfig({
    ...redacted,
    markdownMode: 'raw',
  });
  const stored = getScrapingConfig();
  assert.equal(stored.crawl4aiApiToken, 'super-secret-crawl-token');
  assert.equal(stored.markdownMode, 'raw');
});

test('Phase 4: Crawl4AI scraper parses /md response and falls back fail-open to FetchScraper', async () => {
  mockSafeFetchTransport((req) => {
    const parsed = new URL(req.url);
    if (parsed.hostname === 'crawl4ai.test' && parsed.pathname === '/md' && req.method === 'POST') {
      const auth = req.headers.authorization || req.headers.Authorization;
      if (auth !== 'Bearer test-token-123') {
        return new Response('unauthorized', { status: 401 });
      }
      return Response.json({
        success: true,
        markdown: '# Example Guide\n\nCrawl4AI extracted markdown body.',
      });
    }

    if (parsed.hostname === 'example.com' && parsed.pathname === '/page') {
      return new Response(
        '<html><head><title>Fallback Page</title></head><body><article><h1>Fallback Page</h1><p>Readability extracted body text for testing fail-open scraping.</p></article></body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html' } },
      );
    }

    return new Response('error', { status: 500 });
  });

  const baseUrl = 'http://crawl4ai.test';
  const pageUrl = 'https://example.com/page';

  {
    const { Crawl4AIScraper } = await import('../src/lib/scraper/crawl4ai');
    const c4 = new Crawl4AIScraper({
      crawl4aiUrl: baseUrl,
      crawl4aiApiToken: 'test-token-123',
      markdownMode: 'fit',
    });

    const ok = await c4.scrape(pageUrl);
    assert.equal(ok.backend, 'crawl4ai');
    assert.equal(ok.title, 'Example Guide');
    assert.ok(ok.markdown.includes('Crawl4AI extracted markdown body.'));

    // Now test fail-open fallback when Crawl4AI is pointed at a failing endpoint
    const { saveScrapingConfig } = await import('../src/lib/scraper/config');
    const { default: Scraper } = await import('../src/lib/scraper');
    await saveScrapingConfig({
      backend: 'crawl4ai',
      crawl4aiUrl: `${baseUrl}/broken`,
      crawl4aiApiToken: 'wrong-token',
      failOpenFallback: true,
      cacheTtlSeconds: 0,
    });

    const fallback = await Scraper.scrapeRich(pageUrl, {
      bypassCache: true,
    });
    assert.ok(
      fallback.backend === 'fetch' || fallback.backend === 'playwright',
      `expected fetch/playwright fallback, got ${fallback.backend}`,
    );
    assert.ok(fallback.text.includes('Readability extracted body text'));
  }
});

test('Phase 4: Markdown heading-aware chunker & canonical URL normalization', async () => {
  const { chunkMarkdown, canonicalizeUrl, hashContent } = await import(
    '../src/lib/rag/chunker'
  );

  assert.equal(
    canonicalizeUrl(
      'https://Docs.Example.com/guide/?utm_source=x&b=2&a=1#section',
    ),
    'https://docs.example.com/guide?a=1&b=2',
  );

  const md = [
    '# System Architecture',
    'Overview of the distributed platform.',
    '## Storage',
    'PostgreSQL with pgvector halfvec(2560).',
    '### Replication',
    'Patroni manages streaming replicas automatically.',
  ].join('\n\n');

  const chunks = chunkMarkdown(md, { maxChars: 600, overlapChars: 50 });
  assert.equal(chunks.length, 3);
  assert.ok(chunks[0]);
  assert.equal(chunks[0].headingPath, 'System Architecture');
  assert.ok(chunks[1]);
  assert.equal(chunks[1].headingPath, 'System Architecture > Storage');
  assert.ok(chunks[2]);
  assert.equal(
    chunks[2].headingPath,
    'System Architecture > Storage > Replication',
  );
  assert.equal(hashContent('hello  \r\n'), hashContent('hello'));
});

test('Phase 4: RAG collections ACLs, ingestion, deduplication, hybrid search, and research_kb action', async () => {
  const { runMigrations } = await import('../src/lib/db/migrate');
  await runMigrations();

  const {
    createCollection,
    listAccessibleCollections,
    ingestReport,
    upsertNote,
    ingestFile,
    searchRag,
    deleteAccessibleDocument,
  } = await import('../src/lib/rag/service');

  const alice = {
    userId: 'user-alice',
    groups: ['engineering'],
    role: 'user' as const,
    oidcEnabled: true,
  };
  const bob = {
    userId: 'user-bob',
    groups: ['marketing'],
    role: 'user' as const,
    oidcEnabled: true,
  };
  const admin = {
    userId: 'user-admin',
    groups: ['admins'],
    role: 'admin' as const,
    oidcEnabled: true,
  };

  const privCol = await createCollection(
    { name: 'Alice Private', visibility: 'private' },
    alice,
  );
  const engCol = await createCollection(
    {
      name: 'Engineering KB',
      visibility: 'group',
      allowedGroups: ['engineering'],
    },
    alice,
  );
  const sharedCol = await createCollection(
    { name: 'Shared Wiki', visibility: 'shared' },
    alice,
  );

  const aliceCols = await listAccessibleCollections(alice);
  assert.equal(aliceCols.length, 3);

  const bobCols = await listAccessibleCollections(bob);
  assert.deepEqual(
    bobCols.map((c) => c.id),
    [sharedCol.id],
  );

  const adminCols = await listAccessibleCollections(admin);
  assert.equal(adminCols.length, 3);

  // Ingest report + dedup check
  const r1 = await ingestReport(
    {
      collectionId: engCol.id,
      title: 'Patroni Failover Guide',
      query: 'How does Patroni failover work?',
      markdown:
        '## Failover\n\nPatroni uses etcd or DCS leader locks to promote a healthy PostgreSQL replica automatically.',
      citations: [{ title: 'Patroni Docs', url: 'https://docs.example.com/patroni' }],
      tags: ['postgres', 'ha'],
    },
    alice,
  );
  assert.equal(r1.deduplicated, false);
  assert.ok(r1.document.chunkCount >= 1);

  const r1Dup = await ingestReport(
    {
      collectionId: engCol.id,
      title: 'Patroni Failover Guide',
      query: 'How does Patroni failover work?',
      markdown:
        '## Failover\n\nPatroni uses etcd or DCS leader locks to promote a healthy PostgreSQL replica automatically.',
      citations: [{ title: 'Patroni Docs', url: 'https://docs.example.com/patroni' }],
      tags: ['postgres', 'ha'],
    },
    alice,
  );
  assert.equal(r1Dup.deduplicated, true);
  assert.equal(r1Dup.document.id, r1.document.id);

  // Ingest note & file
  await upsertNote(
    {
      collectionId: sharedCol.id,
      title: 'Redis Sentinel Notes',
      markdown: '# Redis Sentinel\n\nSentinel monitors Redis quorum and failover.',
      tags: ['redis'],
    },
    alice,
  );

  const fileRes = await ingestFile(
    {
      collectionId: privCol.id,
      fileName: 'notes.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('# Secret Roadmap\n\nPrivate planning milestones.'),
    },
    alice,
  );
  assert.equal(fileRes.document.kind, 'file');

  // Hybrid search respects ACLs: Bob must NEVER see Engineering or Alice Private docs
  const aliceSearch = await searchRag({ query: 'Patroni PostgreSQL DCS' }, alice);
  assert.ok(aliceSearch.hits.length >= 1);
  assert.ok(aliceSearch.hits[0]);
  assert.equal(aliceSearch.hits[0].title, 'Patroni Failover Guide');

  const bobSearch = await searchRag({ query: 'Patroni PostgreSQL DCS' }, bob);
  assert.equal(
    bobSearch.hits.some((h) => h.collectionId === engCol.id || h.collectionId === privCol.id),
    false,
  );

  const bobPrivate = await searchRag({ query: 'Secret Roadmap milestones' }, bob);
  assert.equal(
    bobPrivate.hits.some((h) => h.collectionId === privCol.id),
    false,
  );

  const bobShared = await searchRag({ query: 'Redis Sentinel quorum' }, bob);
  assert.ok(bobShared.hits.length >= 1);
  assert.ok(bobShared.hits[0]);
  assert.equal(bobShared.hits[0].title, 'Redis Sentinel Notes');

  // Bob cannot delete Alice's engineering doc
  await assert.rejects(
    () => deleteAccessibleDocument(r1.document.id, bob),
    /Forbidden/,
  );

  // research_kb_search action registered and toggled via sources
  const { ActionRegistry } = await import(
    '../src/lib/agents/search/researcher/actions'
  );
  const kbAction = ActionRegistry.get('research_kb_search');
  assert.ok(kbAction, 'research_kb_search should be registered');
  const dummyClassification = {
    classification: {
      skipSearch: false,
      personalSearch: false,
      academicSearch: false,
      discussionSearch: false,
      showCalculationWidget: false,
    },
    standaloneFollowUp: 'test',
  };
  assert.equal(
    kbAction.enabled({
      classification: dummyClassification,
      fileIds: [],
      mode: 'balanced',
      sources: ['web'],
    }),
    false,
  );
  assert.equal(
    kbAction.enabled({
      classification: dummyClassification,
      fileIds: [],
      mode: 'balanced',
      sources: ['research_kb'],
    }),
    true,
  );
});

test('Phase 4: scheduled URL recrawl skips re-embedding when content unchanged and updates when changed', async () => {
  let pageBody = 'Version one content for freshness scheduler test.';
  mockSafeFetchTransport(() => {
    return new Response(
      `<html><head><title>Freshness Doc</title></head><body><article><h1>Freshness Doc</h1><p>${pageBody}</p></article></body></html>`,
      { status: 200, headers: { 'Content-Type': 'text/html' } },
    );
  });
  const url = 'https://freshness.example.com/doc';

  try {
    const { saveScrapingConfig } = await import('../src/lib/scraper/config');
    await saveScrapingConfig({
      backend: 'fetch',
      crawl4aiUrl: '',
      failOpenFallback: true,
      cacheTtlSeconds: 0,
    });

    const { ingestUrl, SYSTEM_ADMIN_ACTOR } = await import(
      '../src/lib/rag/service'
    );
    const { ragRepo } = await import('../src/lib/rag/repository');
    const { runDueRecrawlsOnce } = await import('../src/lib/rag/scheduler');

    const ingested = await ingestUrl(
      { url, refreshIntervalHours: 1, bypassCache: true },
      SYSTEM_ADMIN_ACTOR,
    );
    assert.equal(ingested.document.kind, 'url');
    assert.ok(ingested.document.nextCrawlAt);

    // Force nextCrawlAt into the past
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    await ragRepo.upsertDocument({
      ...ingested.document,
      nextCrawlAt: pastIso,
    });

    // Run 1: content unchanged -> unchanged === 1
    const run1 = await runDueRecrawlsOnce(5);
    assert.equal(run1.processed, 1);
    assert.equal(run1.unchanged, 1);
    assert.equal(run1.updated, 0);

    // Change page body & force due again
    pageBody = 'Version two updated content with brand new findings.';
    const reloaded = await ragRepo.getDocumentById(ingested.document.id);
    assert.ok(reloaded);
    await ragRepo.upsertDocument({
      ...reloaded,
      nextCrawlAt: pastIso,
    });

    const run2 = await runDueRecrawlsOnce(5);
    assert.equal(run2.processed, 1);
    assert.equal(run2.updated, 1);

    const updatedDoc = await ragRepo.getDocumentById(ingested.document.id);
    assert.ok(updatedDoc?.markdown.includes('Version two updated content'));
    assert.equal(updatedDoc?.crawlStatus, 'ok');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

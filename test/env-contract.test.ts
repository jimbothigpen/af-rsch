import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-rsch-env-contract-'));
process.env.DATA_DIR = tmpDir;
process.env.DB_BACKEND = 'sqlite';
process.env.REDIS_ENABLED = 'false';
process.env.S3_ENABLED = 'false';
process.env.SEED_DEFAULTS = 'false';

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('src/lib/env.ts declares every af-rsch setting with AF_RSCH_ prefix and secret flags', async () => {
  const envMod = await import('../src/lib/env');
  assert.ok(envMod.serviceEnv, 'serviceEnv must be exported from src/lib/env.ts');
  assert.equal(envMod.serviceEnv.service, 'af-rsch');
  assert.equal(envMod.serviceEnv.prefix, 'AF_RSCH_');

  const expectedKeys = [
    'AF_RSCH_SEARCH_PROVIDER',
    'AF_RSCH_SEARCH_MAX_RESPONSE_BYTES',
    'AF_RSCH_SEARXNG_API_URL',
    'AF_RSCH_BRAVE_SEARCH_API_KEY',
    'AF_RSCH_BRAVE_SEARCH_API_URL',
    'AF_RSCH_SCRAPER_BACKEND',
    'AF_RSCH_SCRAPER_CACHE_TTL_SECONDS',
    'AF_RSCH_SCRAPER_FAIL_OPEN',
    'AF_RSCH_SCRAPER_MAX_BYTES',
    'AF_RSCH_SCRAPER_MAX_PDF_BYTES',
    'AF_RSCH_SCRAPER_MAX_RESPONSE_BYTES',
    'AF_RSCH_CRAWL4AI_URL',
    'AF_RSCH_CRAWL4AI_API_TOKEN',
    'AF_RSCH_CRAWL4AI_MARKDOWN_MODE',
    'AF_RSCH_CRAWL4AI_TIMEOUT_MS',
    'AF_RSCH_RAG_INDEX_TIMEOUT_MS',
    'AF_RSCH_RAG_IDEMPOTENCY_TTL_SECONDS',
    'AF_RSCH_RAG_REFRESH_BATCH_SIZE',
    'AF_RSCH_RAG_REFRESH_SCHEDULER_ENABLED',
    'AF_RSCH_RAG_REFRESH_POLL_SECONDS',
    'AF_RSCH_MCP_EVENTS_ENABLED',
    'AF_RSCH_MCP_EVENTS_URL',
    'AF_RSCH_MCP_EVENTS_TOKEN',
    'AF_RSCH_MCP_EVENTS_EVENT',
    'AF_RSCH_MCP_EVENTS_COLLECTION_ID',
    'AF_RSCH_MCP_EVENTS_TENANT_ID',
    'AF_RSCH_RERANK_BUDGET_MS',
    'AF_RSCH_RERANK_TOTAL_MS',
    'AF_RSCH_RERANK_MAX_DOCS',
    'AF_RSCH_RERANK_MAX_DOC_CHARS',
    'AF_RSCH_MAX_UPLOAD_BYTES',
    'AF_RSCH_PII_GUARD_DEFAULT_ON',
    'AF_RSCH_CENTRAL_KEY_DEFAULT_RPM',
    'AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH',
    'AF_RSCH_DEEP_MAX_CONCURRENCY',
    'AF_RSCH_DEEP_SUBAGENT_TIMEOUT_MS',
    'AF_RSCH_DEEP_LLM_TIMEOUT_MS',
    'AF_RSCH_WRITER_TIMEOUT_MS',
    'AF_RSCH_SKIP_SETUP_WIZARD',
    'AF_RSCH_ANDROID_APK_PATH',
    'AF_RSCH_ANDROID_APK_URL',
  ];

  for (const key of expectedKeys) {
    assert.ok(
      Object.hasOwn(envMod.serviceEnv.table, key),
      `Missing ${key} in serviceEnv.table`,
    );
  }

  for (const key of Object.keys(envMod.serviceEnv.table)) {
    assert.ok(key.startsWith('AF_RSCH_'), `${key} must start with AF_RSCH_`);
  }

  assert.equal(envMod.serviceEnv.table.AF_RSCH_BRAVE_SEARCH_API_KEY.secret, true);
  assert.equal(envMod.serviceEnv.table.AF_RSCH_CRAWL4AI_API_TOKEN.secret, true);
  assert.equal(envMod.serviceEnv.table.AF_RSCH_SEARXNG_API_URL.secret, false);
  assert.equal('AF_RSCH_PUBLIC_URL' in envMod.serviceEnv.table, false);
  assert.equal('AF_RSCH_LOCAL_LOGIN_UNKNOWN_IP_RPM' in envMod.serviceEnv.table, false);
});

test('runtime readers use AF_RSCH_* names and ignore old unprefixed names', async () => {
  const { getConfiguredProviderId } = await import('../src/lib/search/providers');
  const { getBraveSearchApiKey, getBraveSearchUrl } = await import('../src/lib/search/providers/brave');
  const { getEnvScrapingDefaults } = await import('../src/lib/scraper/config');
  const { getTextMaxBytes, getPdfMaxBytes, getJsonMaxBytes, getScraperJsonMaxBytes } = await import('../src/lib/utils/httpBody');
  const { getMaxUploadBytes } = await import('../src/lib/utils/uploadLimits');
  const { getRagIndexTimeoutMs } = await import('../src/lib/rag/service');

  const prev = { ...process.env };
  try {
    process.env.AF_RSCH_SEARCH_PROVIDER = 'brave';
    process.env.SEARCH_PROVIDER = 'searxng';
    assert.equal(getConfiguredProviderId(), 'brave');

    process.env.AF_RSCH_BRAVE_SEARCH_API_KEY = 'new-brave-key';
    process.env.BRAVE_SEARCH_API_KEY = 'old-brave-key';
    assert.equal(getBraveSearchApiKey(), 'new-brave-key');

    process.env.AF_RSCH_BRAVE_SEARCH_API_URL = 'https://new-brave.example/search';
    process.env.BRAVE_SEARCH_API_URL = 'https://old-brave.example/search';
    assert.equal(getBraveSearchUrl(), 'https://new-brave.example/search');

    process.env.AF_RSCH_CRAWL4AI_URL = 'https://new-crawl4ai.example';
    process.env.AF_RSCH_CRAWL4AI_API_TOKEN = 'new-token';
    process.env.AF_RSCH_SCRAPER_BACKEND = 'crawl4ai';
    process.env.AF_RSCH_CRAWL4AI_MARKDOWN_MODE = 'raw';
    process.env.AF_RSCH_CRAWL4AI_TIMEOUT_MS = '12000';
    process.env.AF_RSCH_SCRAPER_CACHE_TTL_SECONDS = '120';
    process.env.AF_RSCH_SCRAPER_FAIL_OPEN = 'false';

    const scraping = getEnvScrapingDefaults();
    assert.equal(scraping.crawl4aiUrl, 'https://new-crawl4ai.example');
    assert.equal(scraping.crawl4aiApiToken, 'new-token');
    assert.equal(scraping.backend, 'crawl4ai');
    assert.equal(scraping.markdownMode, 'raw');
    assert.equal(scraping.timeoutMs, 12000);
    assert.equal(scraping.cacheTtlSeconds, 120);
    assert.equal(scraping.failOpenFallback, false);

    process.env.AF_RSCH_SCRAPER_MAX_BYTES = '100000';
    process.env.AF_RSCH_SCRAPER_MAX_PDF_BYTES = '200000';
    process.env.AF_RSCH_SEARCH_MAX_RESPONSE_BYTES = '300000';
    process.env.AF_RSCH_SCRAPER_MAX_RESPONSE_BYTES = '400000';
    assert.equal(getTextMaxBytes(), 100000);
    assert.equal(getPdfMaxBytes(), 200000);
    assert.equal(getJsonMaxBytes(), 300000);
    assert.equal(getScraperJsonMaxBytes(), 400000);

    process.env.AF_RSCH_MAX_UPLOAD_BYTES = '1048576';
    assert.equal(getMaxUploadBytes(), 1048576);

    process.env.AF_RSCH_RAG_INDEX_TIMEOUT_MS = '5000';
    assert.equal(getRagIndexTimeoutMs(), 5000);
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in prev)) delete process.env[k];
    }
    Object.assign(process.env, prev);
  }
});

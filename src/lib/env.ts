import { defineServiceEnv } from '@agent-fabric/core/contract';

/**
 * Service-specific environment contract for `af-rsch`.
 * Every setting is declared once here with the `AF_RSCH_` prefix; core
 * settings (`PORT`, `PUBLIC_URL`, `DB_*`, `REDIS_*`, `S3_*`, `SCRAPER_ALLOW_*`,
 * etc.) are declared in `@agent-fabric/core/contract`.
 */
export const serviceEnv = defineServiceEnv('af-rsch', {
  // Search
  AF_RSCH_SEARCH_PROVIDER: {
    type: 'string',
    default: 'auto',
    secret: false,
    description: 'Search provider: auto, searxng, or brave',
  },
  AF_RSCH_SEARCH_MAX_RESPONSE_BYTES: {
    type: 'int',
    default: 2 * 1024 * 1024,
    secret: false,
    description: 'Maximum search provider JSON response size in bytes (min 16384)',
  },
  AF_RSCH_SEARXNG_API_URL: {
    type: 'string',
    secret: false,
    description: 'Base URL of the SearXNG JSON API',
  },
  AF_RSCH_BRAVE_SEARCH_API_KEY: {
    type: 'string',
    secret: true,
    description: 'Brave Search API key',
  },
  AF_RSCH_BRAVE_SEARCH_API_URL: {
    type: 'string',
    default: 'https://api.search.brave.com/res/v1/web/search',
    secret: false,
    description: 'Brave Search API endpoint URL (https only)',
  },
  AF_RSCH_PII_GUARD_DEFAULT_ON: {
    type: 'bool',
    default: false,
    secret: false,
    description: 'Scrub PII from outbound web search queries by default',
  },

  // Scraping & Crawl4AI
  AF_RSCH_SCRAPER_BACKEND: {
    type: 'string',
    default: 'auto',
    secret: false,
    description: 'Preferred web scraping backend: auto, fetch, crawl4ai, or playwright',
  },
  AF_RSCH_SCRAPER_CACHE_TTL_SECONDS: {
    type: 'int',
    default: 900,
    secret: false,
    description: 'Scraper result cache TTL in seconds (0..86400)',
  },
  AF_RSCH_SCRAPER_FAIL_OPEN: {
    type: 'bool',
    default: true,
    secret: false,
    description: 'Fall back to fetch when the primary scraper backend fails',
  },
  AF_RSCH_SCRAPER_MAX_BYTES: {
    type: 'int',
    default: 5 * 1024 * 1024,
    secret: false,
    description: 'Maximum scraped HTML/text/markdown response size in bytes (min 65536)',
  },
  AF_RSCH_SCRAPER_MAX_PDF_BYTES: {
    type: 'int',
    default: 25 * 1024 * 1024,
    secret: false,
    description: 'Maximum scraped PDF response size in bytes (min 65536)',
  },
  AF_RSCH_SCRAPER_MAX_RESPONSE_BYTES: {
    type: 'int',
    default: 5 * 1024 * 1024,
    secret: false,
    description: 'Maximum scraper backend JSON response size in bytes (min 65536)',
  },
  AF_RSCH_CRAWL4AI_URL: {
    type: 'string',
    secret: false,
    description: 'Base URL of the Crawl4AI scraping service',
  },
  AF_RSCH_CRAWL4AI_API_TOKEN: {
    type: 'string',
    secret: true,
    description: 'Bearer token for the Crawl4AI API',
  },
  AF_RSCH_CRAWL4AI_MARKDOWN_MODE: {
    type: 'string',
    default: 'fit',
    secret: false,
    description: 'Crawl4AI markdown mode: fit or raw',
  },
  AF_RSCH_CRAWL4AI_TIMEOUT_MS: {
    type: 'int',
    default: 30_000,
    secret: false,
    description: 'Crawl4AI request timeout in milliseconds (3000..120000)',
  },
  AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: {
    type: 'string',
    secret: false,
    description: 'Path to a Chromium executable for the Playwright scraper',
  },

  // RAG
  AF_RSCH_RAG_INDEX_TIMEOUT_MS: {
    type: 'int',
    default: 15_000,
    secret: false,
    description: 'Timeout in milliseconds for embedding/indexing a RAG document (min 1)',
  },
  AF_RSCH_RAG_IDEMPOTENCY_TTL_SECONDS: {
    type: 'int',
    default: 86_400,
    secret: false,
    description: 'TTL in seconds for RAG note idempotency keys (min 1)',
  },
  AF_RSCH_RAG_REFRESH_BATCH_SIZE: {
    type: 'int',
    default: 5,
    secret: false,
    description: 'Maximum due RAG documents recrawled per scheduler tick (1..50)',
  },
  AF_RSCH_RAG_REFRESH_SCHEDULER_ENABLED: {
    type: 'bool',
    default: true,
    secret: false,
    description: 'Enable the background RAG document refresh scheduler',
  },
  AF_RSCH_RAG_REFRESH_POLL_SECONDS: {
    type: 'int',
    default: 300,
    secret: false,
    description: 'RAG refresh scheduler polling interval in seconds (30..86400)',
  },
  AF_RSCH_MCP_EVENTS_ENABLED: {
    type: 'bool',
    default: false,
    secret: false,
    description: 'Subscribe to one MCP server\'s events and ingest each changed URL again',
  },
  AF_RSCH_MCP_EVENTS_URL: {
    type: 'string',
    secret: false,
    description: 'MCP endpoint of the server whose events are subscribed to',
  },
  AF_RSCH_MCP_EVENTS_TOKEN: {
    type: 'string',
    secret: true,
    description: 'Bearer token sent to the event MCP server',
  },
  AF_RSCH_MCP_EVENTS_EVENT: {
    type: 'string',
    secret: false,
    description: 'Event name to subscribe to; each event carries data.url',
  },
  AF_RSCH_MCP_EVENTS_COLLECTION_ID: {
    type: 'string',
    secret: false,
    description: 'Collection (id or slug) that receives the changed URLs',
  },
  AF_RSCH_MCP_EVENTS_TENANT_ID: {
    type: 'string',
    default: 'default',
    secret: false,
    description: 'Tenant that owns that collection',
  },

  // Reranker
  AF_RSCH_RERANK_BUDGET_MS: {
    type: 'int',
    default: 20_000,
    secret: false,
    description: 'Time limit in milliseconds for one rerank request to one target',
  },
  AF_RSCH_RERANK_TOTAL_MS: {
    type: 'int',
    default: 45_000,
    secret: false,
    description: 'Total rerank time budget in milliseconds including target queue wait',
  },
  AF_RSCH_RERANK_MAX_DOCS: {
    type: 'int',
    default: 16,
    secret: false,
    description: 'Maximum number of documents sent per rerank request',
  },
  AF_RSCH_RERANK_MAX_DOC_CHARS: {
    type: 'int',
    default: 450,
    secret: false,
    description: 'Maximum characters per document sent to the reranker',
  },

  // Uploads, Auth & Deep Research
  AF_RSCH_MAX_UPLOAD_BYTES: {
    type: 'int',
    default: 25 * 1024 * 1024,
    secret: false,
    description: 'Maximum multipart upload size in bytes',
  },
  AF_RSCH_CENTRAL_KEY_DEFAULT_RPM: {
    type: 'int',
    default: 60,
    secret: false,
    description: 'Default requests per minute limit for central API keys (1..6000)',
  },
  AF_RSCH_DEEP_MAX_CONCURRENCY: {
    type: 'int',
    default: 4,
    secret: false,
    description: 'Maximum concurrent subagents for deep research (1..16)',
  },
  AF_RSCH_DEEP_SUBAGENT_TIMEOUT_MS: {
    type: 'int',
    secret: false,
    description: 'Timeout in milliseconds for a deep research subagent (15000..3600000)',
  },
  AF_RSCH_DEEP_LLM_TIMEOUT_MS: {
    type: 'int',
    default: 90_000,
    secret: false,
    description: 'Default LLM call timeout in milliseconds for deep research roles (min 15000)',
  },
  AF_RSCH_WRITER_TIMEOUT_MS: {
    type: 'int',
    default: 240_000,
    secret: false,
    description: 'Default LLM call timeout in milliseconds for quality writer role (min 30000)',
  },
  AF_RSCH_SKIP_SETUP_WIZARD: {
    type: 'bool',
    default: false,
    secret: false,
    description: 'Skip the initial setup wizard and report setup as complete',
  },
  AF_RSCH_ANDROID_APK_PATH: {
    type: 'string',
    secret: false,
    description: 'Local filesystem path to the Android APK download',
  },
  AF_RSCH_ANDROID_APK_URL: {
    type: 'string',
    default: 'https://github.com/jimbothigpen/af-rsch/releases/latest/download/af-rsch-android.apk',
    secret: false,
    description: 'External URL for the Android APK download (or none/false to disable)',
  },
});

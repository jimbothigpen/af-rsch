# af-rsch

Run web, academic, and Research KB search.

Run deep research and URL scraping.

Serve MCP at `POST /api/mcp`.

Serve A2A v1.0.0 at `POST /api/a2a`, with the Agent Card at `GET /.well-known/agent-card.json` (also `agent.json`). See [A2A](docs/API/A2A.md).

Serve AG-UI at `GET` and `POST /api/ag-ui`.

Serve OpenAI-compatible APIs under `/api/v1`, with `rsch-assistant` and the `af-rsch-*` search models. An API key needs `rsch:data:read`, and for an `af-rsch-*` model, or to have the Assistant start research or run a research search, also `rsch:research:run`. See [Search API](docs/API/SEARCH.md).

Manage settings via `/settings` (`?section=providers`, `?section=models`, `?section=mcp-servers`) and `/api/settings` (`GET`/`PATCH`), or use the admin-only settings assistant at `/assistant`.

## Install

Run `npm ci`.

Copy `.env.example` to `.env`.

Set production secrets through environment variables or `*_FILE` variables. An unreadable `*_FILE` stops the start.

PostgreSQL settings come from environment variables (`DB_*`, `DATABASE_URL`, `DATABASE_READ_URL`, `DB_SSL`, `DB_SSL_CA_FILE`), while runtime settings, audit rows, and other infrastructure settings (Redis and S3, encrypted with `APP_ENCRYPTION_KEY`) live in the database (with one-time import from `data/bootstrap.json` if present). Single-replica deployments can run with SQLite and local blob storage in `NODE_ENV=production` without PostgreSQL, Redis, S3, or a model; a high-availability deployment must set both PostgreSQL and its shared Redis in the environment ([deployment](docs/DEPLOYMENT.md)). Local admin requires `LOCAL_ADMIN_PASSWORD_HASH` only (`LOCAL_ADMIN_PASSWORD` is rejected); if neither `OIDC_*` nor `LOCAL_ADMIN_*` is configured, startup logs an error and anonymous requests are refused (401/403) without falling back to `open-dev`; sessions last `AUTH_SESSION_MAX_AGE_SECONDS`; `AF_KEYS_URL` and `AF_KEYS_INTROSPECT_TOKEN` check central API keys (the token must be an introspection credential af-keys has bound to `af-rsch`, see [CHANGELOG.md](CHANGELOG.md)); `MCP_ENABLED=false` turns MCP off. Database and Redis use core names (`DB_*`, `REDIS_*`, `S3_*`). The image uses `/app` with no persistent `/data` volume. See [deployment](docs/DEPLOYMENT.md).

New since the last release: everyone signs in once more; `LOCAL_ADMIN_PASSWORD_HASH` only; OIDC group names match exact case; renamed settings (`old -> new`) are in [CHANGELOG.md](CHANGELOG.md).

Run `npm run dev`.

## API Key Rights

API keys use the canonical `rsch:*` rights (`rsch:search:read`, `rsch:research:run`, `rsch:rag:read`, `rsch:rag:write`, `rsch:data:read`, `rsch:data:write`, `rsch:data:delete`, `rsch:config:write`, `rsch:admin`). Stored legacy keys are migrated on startup:

| Legacy rights | New right |
| --- | --- |
| `search`, `scrape` | `rsch:search:read` |
| `search`, `scrape`, `openai`, `a2a`, `agui` | `rsch:research:run` |
| `rag:read` | `rsch:rag:read` |
| `rag:read`, `rag:write` | `rsch:rag:write` |
| `admin` (with any other rights) | `rsch:admin` |

API keys with `rsch:config:write` or `rsch:admin` can access `/api/settings` (the `setupComplete` key finishes first-run setup), `/api/infra-settings` and `/api/infra-settings/test`, and `/api/scraping-settings*`. `/api/oidc-tests` and local user management (`/api/auth/local-users*`) require `rsch:admin`.

In the Settings UI API key form, all non-admin `rsch:*` rights (`rsch:search:read`, `rsch:research:run`, `rsch:rag:read`, `rsch:rag:write`, `rsch:data:read`, `rsch:data:write`, `rsch:data:delete`) are offered, plus `rsch:config:write` and `rsch:admin` for admins; `rsch:search:read`, `rsch:research:run`, `rsch:rag:read`, `rsch:rag:write`, and `rsch:data:read` are selected by default.

## Settings

Service-specific settings are declared in [src/lib/env.ts](src/lib/env.ts) with the `AF_RSCH_` prefix.

| Name | Type | Default | Secret | What it does |
| --- | --- | --- | --- | --- |
| `AF_RSCH_SEARCH_PROVIDER` | string | `auto` | no | Search provider: auto, searxng, or brave |
| `AF_RSCH_SEARCH_MAX_RESPONSE_BYTES` | int | `2097152` | no | Maximum search provider JSON response size in bytes (min 16384) |
| `AF_RSCH_SEARXNG_API_URL` | string | | no | Base URL of the SearXNG JSON API |
| `AF_RSCH_BRAVE_SEARCH_API_KEY` | string | | yes | Brave Search API key |
| `AF_RSCH_BRAVE_SEARCH_API_URL` | string | `https://api.search.brave.com/res/v1/web/search` | no | Brave Search API endpoint URL (https only) |
| `AF_RSCH_PII_GUARD_DEFAULT_ON` | bool | `false` | no | Scrub PII from outbound web search queries by default |
| `AF_RSCH_SCRAPER_BACKEND` | string | `auto` | no | Preferred web scraping backend: auto, fetch, crawl4ai, or playwright |
| `AF_RSCH_SCRAPER_CACHE_TTL_SECONDS` | int | `900` | no | Scraper result cache TTL in seconds (0..86400) |
| `AF_RSCH_SCRAPER_FAIL_OPEN` | bool | `true` | no | Fall back to fetch when the primary scraper backend fails |
| `AF_RSCH_SCRAPER_MAX_BYTES` | int | `5242880` | no | Maximum scraped HTML/text/markdown response size in bytes (min 65536) |
| `AF_RSCH_SCRAPER_MAX_PDF_BYTES` | int | `26214400` | no | Maximum scraped PDF response size in bytes (min 65536) |
| `AF_RSCH_SCRAPER_MAX_RESPONSE_BYTES` | int | `5242880` | no | Maximum scraper backend JSON response size in bytes (min 65536) |
| `AF_RSCH_CRAWL4AI_URL` | string | | no | Base URL of the Crawl4AI scraping service |
| `AF_RSCH_CRAWL4AI_API_TOKEN` | string | | yes | Bearer token for the Crawl4AI API |
| `AF_RSCH_CRAWL4AI_MARKDOWN_MODE` | string | `fit` | no | Crawl4AI markdown mode: fit or raw |
| `AF_RSCH_CRAWL4AI_TIMEOUT_MS` | int | `30000` | no | Crawl4AI request timeout in milliseconds (3000..120000) |
| `AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | string | | no | Path to a Chromium executable for the Playwright scraper |
| `AF_RSCH_RAG_INDEX_TIMEOUT_MS` | int | `15000` | no | Timeout in milliseconds for embedding/indexing a RAG document (min 1) |
| `AF_RSCH_RAG_IDEMPOTENCY_TTL_SECONDS` | int | `86400` | no | TTL in seconds for RAG note idempotency keys (min 1) |
| `AF_RSCH_RAG_REFRESH_BATCH_SIZE` | int | `5` | no | Maximum due RAG documents recrawled per scheduler tick (1..50) |
| `AF_RSCH_RAG_REFRESH_SCHEDULER_ENABLED` | bool | `true` | no | Enable the background RAG document refresh scheduler |
| `AF_RSCH_RAG_REFRESH_POLL_SECONDS` | int | `300` | no | RAG refresh scheduler polling interval in seconds (30..86400) |
| `AF_RSCH_MCP_EVENTS_ENABLED` | bool | `false` | no | Subscribe to one MCP server's events and ingest each changed URL again ([details](docs/DEPLOYMENT.md#mcp-event-subscription)) |
| `AF_RSCH_MCP_EVENTS_URL` | string | - | no | MCP endpoint of that server |
| `AF_RSCH_MCP_EVENTS_TOKEN` | string | - | yes | Bearer token sent to that server |
| `AF_RSCH_MCP_EVENTS_EVENT` | string | - | no | Event name; each event carries `data.url` |
| `AF_RSCH_MCP_EVENTS_COLLECTION_ID` | string | - | no | Collection (id or slug) that receives the URLs |
| `AF_RSCH_MCP_EVENTS_TENANT_ID` | string | `default` | no | Tenant that owns the collection |
| `AF_RSCH_RERANK_BUDGET_MS` | int | `20000` | no | Time limit in milliseconds for one rerank request to one target |
| `AF_RSCH_RERANK_TOTAL_MS` | int | `45000` | no | Total rerank time budget in milliseconds including target queue wait |
| `AF_RSCH_RERANK_MAX_DOCS` | int | `16` | no | Maximum number of documents sent per rerank request |
| `AF_RSCH_RERANK_MAX_DOC_CHARS` | int | `450` | no | Maximum characters per document sent to the reranker |
| `AF_RSCH_MAX_UPLOAD_BYTES` | int | `26214400` | no | Maximum multipart upload size in bytes |
| `AF_RSCH_CENTRAL_KEY_DEFAULT_RPM` | int | `60` | no | Default requests per minute limit for central API keys (1..6000) |
| `AF_RSCH_DEEP_MAX_CONCURRENCY` | int | `4` | no | Maximum concurrent subagents for deep research (1..16) |
| `AF_RSCH_DEEP_SUBAGENT_TIMEOUT_MS` | int | | no | Timeout in milliseconds for a deep research subagent (15000..3600000) |
| `AF_RSCH_DEEP_LLM_TIMEOUT_MS` | int | `90000` | no | Default LLM call timeout in milliseconds for deep research roles (min 15000) |
| `AF_RSCH_WRITER_TIMEOUT_MS` | int | `240000` | no | Default LLM call timeout in milliseconds for quality writer role (min 30000) |
| `AF_RSCH_SKIP_SETUP_WIZARD` | bool | `false` | no | Skip the initial setup wizard and report setup as complete |
| `AF_RSCH_ANDROID_APK_PATH` | string | | no | Local filesystem path to the Android APK download |
| `AF_RSCH_ANDROID_APK_URL` | string | `https://github.com/jimbothigpen/af-rsch/releases/latest/download/af-rsch-android.apk` | no | External URL for the Android APK download (or none/false to disable) |

### Renamed settings (old -> new)

| Old name | New name |
| --- | --- |
| `SEARCH_PROVIDER` | `AF_RSCH_SEARCH_PROVIDER` |
| `SEARCH_MAX_RESPONSE_BYTES` | `AF_RSCH_SEARCH_MAX_RESPONSE_BYTES` |
| `SEARXNG_API_URL` | `AF_RSCH_SEARXNG_API_URL` |
| `BRAVE_SEARCH_API_KEY` | `AF_RSCH_BRAVE_SEARCH_API_KEY` |
| `BRAVE_SEARCH_API_URL` | `AF_RSCH_BRAVE_SEARCH_API_URL` |
| `PII_GUARD_DEFAULT_ON` | `AF_RSCH_PII_GUARD_DEFAULT_ON` |
| `SCRAPER_BACKEND` | `AF_RSCH_SCRAPER_BACKEND` |
| `SCRAPER_CACHE_TTL_SECONDS` | `AF_RSCH_SCRAPER_CACHE_TTL_SECONDS` |
| `SCRAPER_FAIL_OPEN` | `AF_RSCH_SCRAPER_FAIL_OPEN` |
| `SCRAPER_MAX_BYTES` | `AF_RSCH_SCRAPER_MAX_BYTES` |
| `SCRAPER_MAX_PDF_BYTES` | `AF_RSCH_SCRAPER_MAX_PDF_BYTES` |
| `SCRAPER_MAX_RESPONSE_BYTES` | `AF_RSCH_SCRAPER_MAX_RESPONSE_BYTES` |
| `CRAWL4AI_URL` | `AF_RSCH_CRAWL4AI_URL` |
| `CRAWL4AI_API_TOKEN` | `AF_RSCH_CRAWL4AI_API_TOKEN` |
| `CRAWL4AI_MARKDOWN_MODE` | `AF_RSCH_CRAWL4AI_MARKDOWN_MODE` |
| `CRAWL4AI_TIMEOUT_MS` | `AF_RSCH_CRAWL4AI_TIMEOUT_MS` |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | `AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` |
| `RAG_INDEX_TIMEOUT_MS` | `AF_RSCH_RAG_INDEX_TIMEOUT_MS` |
| `RAG_IDEMPOTENCY_TTL_SECONDS` | `AF_RSCH_RAG_IDEMPOTENCY_TTL_SECONDS` |
| `RAG_REFRESH_BATCH_SIZE` | `AF_RSCH_RAG_REFRESH_BATCH_SIZE` |
| `RAG_REFRESH_SCHEDULER_ENABLED` | `AF_RSCH_RAG_REFRESH_SCHEDULER_ENABLED` |
| `RAG_REFRESH_POLL_SECONDS` | `AF_RSCH_RAG_REFRESH_POLL_SECONDS` |
| `RERANK_BUDGET_MS` | `AF_RSCH_RERANK_BUDGET_MS` |
| `RERANK_TOTAL_MS` | `AF_RSCH_RERANK_TOTAL_MS` |
| `RERANK_MAX_DOCS` | `AF_RSCH_RERANK_MAX_DOCS` |
| `RERANK_MAX_DOC_CHARS` | `AF_RSCH_RERANK_MAX_DOC_CHARS` |
| `MAX_UPLOAD_BYTES` | `AF_RSCH_MAX_UPLOAD_BYTES` |
| `AF_CENTRAL_KEY_DEFAULT_RPM` | `AF_RSCH_CENTRAL_KEY_DEFAULT_RPM` |
| `AF_RSCH_PUBLIC_URL` | `PUBLIC_URL` |

## Verify

Run `npm run typecheck`.

Run `npm run lint`.

Run `npm test`. The live browser test uses `AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` or `/usr/bin/chromium`; without either, the test setup downloads Playwright's headless Chromium.

Run `npm run build`.

Run `npm run verify` (`af-verify --strict-adapters --strict-ui`, configured by [af-verify.json](af-verify.json)).

## Documentation

Read [architecture](docs/ARCHITECTURE.md).

Read [deployment](docs/DEPLOYMENT.md).

Read [search API](docs/API/SEARCH.md).

Read [research job run files](docs/API/JOBS.md).

Read [MCP](docs/MCP.md).

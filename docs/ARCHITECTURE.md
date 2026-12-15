# `af-rsch` Architecture

**Public URL:** `https://af-rsch.example.com`  
**Version:** `1.12.2` (`@agent-fabric/core@^0.2.0`, `@agent-fabric/models@^0.1.0`)  
**Deployment Model:** Standalone container service, starting at a single replica, designed for stateless horizontal scaling (`HA_MODE=true`, `REPLICAS=N` in your orchestrator).

---

## 1. Design Principles

1. **Preserve Single-Node Defaults:** Standalone installs with default SQLite, in-memory cache/sessions, local file uploads, and local admin credentials work out of the box when optional backends are not enabled.
2. **Stateless Multi-Replica Cluster Support:** When PostgreSQL (with `pgvector`), Redis (standalone or Sentinel), and an S3-compatible store are enabled, zero durable or session state remains tied to container-local disk or process memory.
3. **Hybrid Initial-Seed Configuration (Env + Web UI):**
   - **Runtime Config** (providers, role routing & fallback chains, Crawl4AI, SearXNG, S3, OIDC tuning, RAG policies, MCP client connectors, OTel) is seeded from environment variables on first boot into PostgreSQL `app_config` (or `data/config.json` on SQLite), then editable via the Web UI (or `ConfigAssistant`) with live Redis Pub/Sub invalidation across replicas.
   - **Bootstrap Infrastructure Config** (DB backend/URL, Redis connection/Sentinel hosts) is seeded from env vars / `*_FILE` Docker secrets into `bootstrap.json` (editable in UI with restart prompt, or locked read-only via `INFRA_CONFIG_LOCKED=true` while preserving live health and Test Connection checks).
   - **Universal `*_FILE` Secret Support:** Every credential env var supports a `*_FILE` sibling for file-based secrets (container-orchestrator secret mounts).
4. **Role-Based AI with Graceful Fallbacks:** Every internal pipeline step routes to one of 17 specialist roles configured via `AF_RSCH_ROLE_*` env vars or UI config, backed by ordered fallback chains and circuit-breaker timeouts.
5. **Lean App-Only Primary Docker Image:** Omits bundled SearXNG, Python/uwsgi, and Playwright/Chromium. Built-in fetch scraping and a provider-agnostic search layer mean no external service is mandatory; self-hosted `searxng`/`crawl4ai` (or a hosted Brave Search key) remain available as optional upgrades.
6. **Fail-Open Optional Services (Default Policy):** Whenever any optional capability is unavailable or times out, `af-rsch` **fails open**—logging a structured warning, recording the degradation in the per-answer pipeline trace, and continuing without blocking the user:
   - **PII Guard (`AF_RSCH_ROLE_PII_GUARD`):** Continue search unmasked (do not block query; omit redacted badge).
   - **Reranker (`AF_RSCH_ROLE_RERANKER`):** Walk fallback chain -> fall back to RRF / cosine similarity (or raw SearXNG ordering).
   - **Specialist LLM Roles (`classifier`, `utility`, `extractor`, `ocr`, `stt`, `tts`):** Walk fallback chain -> default `chatModel` -> graceful feature skip (e.g., skip follow-up suggestions/widgets, fall back to `pdf-parse` text or browser Web Speech TTS).
   - **Crawl4AI:** Fall back to Playwright (if present and configured) or the built-in fetch scraper so searches still complete.
   - **Search Providers:** `SEARCH_PROVIDER=auto` prefers a configured SearXNG instance, then a Brave API key; the selected provider is resolved per request and fails with an explicit configuration error rather than silently returning empty results.
   - **Redis (Cache / Non-Critical Rate Limits):** Bypass cache and serve directly from Postgres/upstream; degrade SSE to process-local delivery if Redis is transiently unreachable.
   - **S3-compatible store (Raw Snapshot Archival):** Still index extracted Markdown/chunks into Postgres (`s3RawKey = null`) rather than failing ingestion.
   - **OTLP Telemetry & External MCP Client Sources:** Strictly non-blocking; a down collector or external MCP server is skipped with a trace note.
   - *(Security exception: authentication and authorization checks via `requireApiKeyOrSession`, OIDC, local login, and API-key gates remain **fail-closed**; `AUTH_MODE=open-dev` is restricted to explicit loopback development.)*
7. **Token-Efficient Agent & MCP Surfaces:** Every MCP tool description, JSON Schema parameter description, and agent-ingested API schema/error message is **terse, direct, and unambiguous**—exact types, enums, bounds, and defaults with zero verbose prose or unnecessary examples.

---

## 2. Service Topology

```mermaid
flowchart TD
    Browser["Web Browser (OIDC / Local Login)"] --> RP["Reverse Proxy (af-rsch.example.com)"]
    Agent["AG-UI / A2A / MCP / OpenAI Client (Bearer API Key)"] --> RP

    RP --> App["Container Service: af-rsch (node:26.14.0-slim, replicas=1..N)"]

    App --> PG["PostgreSQL 14+ (pgvector, pg_trgm, pgcrypto)"]
    App --> RD["Redis (memory default, standalone or Sentinel)"]
    App --> S3["S3-compatible object store (path-style)"]
    App --> Auth["OIDC provider / af-keys (optional)"]

    App --> SX["SearXNG / Brave Search (optional)"]
    App --> C4["Crawl4AI (optional)"]
    App --> OR["OpenAI-compatible LLM provider(s)"]
    App --> LF["OTLP observability collector (optional)"]
    App --> ExtMCP["External MCP Servers (optional)"]
```

### Expected Dependency Capabilities

| Service | Requirement | Notes |
| :--- | :--- | :--- |
| **PostgreSQL** | One reachable endpoint, `sslmode=require` | PG 14+, extensions: `vector`, `pg_trgm`, `pgcrypto`. Use `halfvec(2560)` HNSW when embedding dimensions exceed standard `vector` HNSW limits. |
| **Redis** | `memory` (default), `standalone`, or `sentinel` | Per-service Redis ACL (`REDIS_USERNAME` + `REDIS_PASSWORD_FILE`) scoped to `af_rsch:*` and Sentinel auth (`REDIS_SENTINEL_USERNAME` + `REDIS_SENTINEL_PASSWORD_FILE`) when enabled. In-memory fallback reports `not_configured` on `/api/ready`. |
| **S3-compatible store** | Endpoint, bucket, region, credentials | Path-style addressing (`S3_FORCE_PATH_STYLE=true`) for stores that require it. |
| **OIDC / Auth** | Authorization code + PKCE (`S256`), `groups` claim, or `local_users` / `LOCAL_ADMIN_*` | Role mapping via `OIDC_ROLE_MAPPING` (`<group>:admin`). Optional central `af-keys` introspection via `AF_KEYS_URL`. |
| **SearXNG / Brave** | `SEARXNG_API_URL` or `BRAVE_SEARCH_API_KEY` | `SEARCH_PROVIDER=auto\|searxng\|brave`. |
| **Crawl4AI** | Base URL (`CRAWL4AI_URL`), optional API token | Optional; auto-selected when `CRAWL4AI_URL` is set. Requires `CRAWL4AI_API_TOKEN_FILE` when the instance enforces a token. |
| **LLM Provider** | OpenAI-compatible `/v1` base URL + API key (or Anthropic/Gemini/Groq/Ollama via `@agent-fabric/models`) | Serves configured `AF_RSCH_ROLE_*` models. |
| **OTLP collector** | OTLP/HTTP endpoint | Optional; spans per pipeline stage. |

---

## 3. Data & Storage Architecture

### 3.1 Dual-Dialect Drizzle Layer (`src/lib/db/`)
- `DB_BACKEND=sqlite` (default) uses `drizzle-orm/better-sqlite3` (`${DATA_DIR}/db.sqlite`).
- `DB_BACKEND=postgres` (or `DATABASE_URL` set) uses `drizzle-orm/node-postgres` (`pg.Pool` with short idle/connect timeouts, optional `DATABASE_READ_URL`, and `pg_advisory_lock`-guarded migrations in `src/lib/db/migrate.ts`).
- Explicit `ORDER BY` on all chat/message queries, `ensureChatExists` before message insertion, and indexes on `messages(chat_id)`, `messages(chat_id, message_id)`, `chats(user_id)`, and `audit_logs(created_at)`.

### 3.2 Core Schema Tables (`src/lib/db/schema.pg.ts`)
1. **`users`**: `id`, `oidcSub`, `issuer`, `username`, `email`, `name`, `groups`, `role` (`admin` | `user`), `preferences` (JSONB), `personalization` (JSONB), `createdAt`, `lastLoginAt`, `tenantId`.
2. **`local_users`**: DB-backed local user accounts (`corePgTables.localUsers` from `@agent-fabric/core/db`), managed via `LocalUsersPanel` in Settings.
3. **`user_sessions`**: `id`, `userId`, `expiresAt`, `createdAt`.
4. **`chats`**: `id`, `userId` (nullable), `title`, `createdAt`, `sources` (JSONB), `files` (JSONB), `mcpServerIds` (JSONB), `tenantId`.
5. **`messages`**: `id`, `messageId`, `chatId`, `backendId`, `query`, `createdAt`, `responseBlocks` (JSONB), `agenticDigest` (`agentic_digest` TEXT), `status` (`answering` | `completed` | `error`).
6. **`app_config`**: `key`, `value` (JSONB with AES-256-GCM encrypted secrets via `APP_ENCRYPTION_KEY`), `version`, `updatedAt`, `tenantId`.
7. **`api_keys`**: `id`, `userId`, `name`, `keyPrefix` (`af_rsch_...`), `keyHash` (SHA-256), `scopes` (JSONB array: `search`, `scrape`, `rag:read`, `rag:write`, `openai`, `a2a`, `agui`, `admin`), `rateLimitRpm`, `expiresAt`, `lastUsedAt`, `revokedAt`, `createdAt`, `tenantId`.
8. **`upload_files` & `upload_chunks`**: Chat-scoped attachments. `upload_files` (`id`, `userId`, `name`, `mimeType`, `sizeBytes`, `s3Key`, `localPath`, `embeddingModel`, `createdAt`, `tenantId`). `upload_chunks` (`id`, `fileId`, `chunkIndex`, `content`, `embeddingJson`, `createdAt`; PostgreSQL adds `tsv tsvector` GIN and `embedding halfvec(2560)` HNSW cosine index).
9. **Web-Research RAG Tables:**
   - **`research_collections`**: `id`, `slug`, `name`, `description`, `ownerUserId`, `visibility` (`private` | `group` | `shared`), `allowedGroups` (JSONB), `createdAt`, `updatedAt`, `tenantId` (unique composite index `idx_research_collections_tenant_slug` on `(tenant_id, slug)`).
   - **`research_documents`**: `id`, `collectionId`, `ownerUserId`, `kind` (`report` | `url` | `file` | `note`), `title`, `sourceUrl`, `canonicalUrl`, `contentHash`, `markdown`, `summary`, `tags` (JSONB), `citations` (JSONB), `s3RawKey`, `s3MarkdownKey`, `mimeType`, `embeddingModel`, `chunkCount`, `refreshIntervalHours`, `lastCrawledAt`, `nextCrawlAt`, `crawlStatus` (`idle` | `ok` | `unchanged` | `error`), `crawlError`, `createdAt`, `updatedAt`, `tenantId`.
   - **`research_chunks`**: `id`, `documentId`, `collectionId`, `chunkIndex`, `headingPath`, `content`, `embeddingJson`, `createdAt` (PostgreSQL adds `tsv tsvector` GIN, `pg_trgm` GIN index `idx_research_chunks_content_trgm` on `content`, and `embedding halfvec(2560)` HNSW index).
10. **`mcp_client_servers`**: External MCP servers (`id`, `name`, `url`, `enabled`, `authHeaderName`, `authHeaderEnc` AES-256-GCM, `allowedTools`, `allowedGroups`, `timeoutMs`, `scope` (`global_required` | `global_optional` | `user`), `ownerUserId`, `defaultEnabled`, `createdAt`, `updatedAt`, `tenantId`).
11. **`audit_logs`**: `id`, `actor`, `authMethod`, `resourceType`, `resourceId`, `action`, `summary`, `detail`, `tenantId`, `createdAt`.
12. **Deep Research Job Tables:**
    - **`research_jobs`**: `id`, `chatId`, `messageId`, `userId`, `status`, `effort`, `query`, `configJson`, `planJson`, `sourceRegistryJson`, `agenticDigest`, `error`, `createdAt`, `updatedAt`, `completedAt`, `tenantId`.
    - **`research_job_subagents`**: `id`, `jobId`, `specialist`, `goal`, `modelRole`, `status`, `stepsUsed`, `maxSteps`, `summary`, `scratchpadKey`, `startedAt`, `finishedAt`, `error`.
    - **`research_job_artifacts`**: `id`, `jobId`, `key`, `kind`, `contentText`, `s3Key`, `createdBy`, `createdAt`.

---

## 4. Redis Responsibilities

When `REDIS_BACKEND=sentinel` or `standalone`, `ioredis` handles (with default key prefix `af_rsch:`, configurable via `REDIS_KEY_PREFIX`):
1. **Multi-Replica SSE Streaming & Reconnects:** Replaces process-local `SessionManager` `EventEmitter` with Redis Pub/Sub (`af_rsch:session:<id>:pub`) + capped event replay list (`af_rsch:session:<id>:events`, 30-min TTL), plus Deep Research job control (`af_rsch:job:<id>:control`) and streaming.
2. **OIDC State & Sessions:** Short-lived PKCE `state`/`nonce`/`code_verifier` (10-min TTL) + revocable user sessions.
3. **Cross-Replica Config Cache Invalidation:** Publishes invalidation events on `af_rsch:config:invalidate` whenever an admin updates runtime config in Postgres.
4. **Hot Caches:** `/api/discover`, provider `/v1/models` lists, weather/stock widgets, and short-TTL SearXNG/Crawl4AI scrape caches.
5. **Distributed Locks & Rate Limits:** Sliding-window per-API-key and per-user rate limits, plus leader lock (`SET NX PX`) for the scheduled URL re-crawl worker so only one replica executes periodic refreshes.

---

## 5. Per-Role LLM Routing & Fallback Chains

`af-rsch` routes pipeline stages through 17 `ModelRoles` (`src/lib/models/roles.ts`). Roles are purely environment/config-driven (no hardcoded model defaults—each role resolves its ordered targets from `AF_RSCH_ROLE_*` or saved UI configuration, failing open to fallback roles or the active chat model):

| Role | Env Variable | Category | Pipeline Stage |
| :--- | :--- | :--- | :--- |
| `writerQuality` | `AF_RSCH_ROLE_WRITER_QUALITY` | `core` | Quality-mode synthesis and complex reasoning |
| `writerBalanced` | `AF_RSCH_ROLE_WRITER_BALANCED` | `core` | Balanced-mode synthesis |
| `writerSpeed` | `AF_RSCH_ROLE_WRITER_SPEED` (alias `AF_RSCH_ROLE_WRITER_FAST`) | `core` | Fast-mode synthesis |
| `researcher` | `AF_RSCH_ROLE_RESEARCHER` | `core` | Tool-calling planner for multi-step research iterations |
| `extractor` | `AF_RSCH_ROLE_EXTRACTOR` | `core` | Parallel scraped-chunk fact extraction & Agentic Digest |
| `classifier` | `AF_RSCH_ROLE_CLASSIFIER` | `core` | Structured intent classification & candidate URL selection |
| `utility` | `AF_RSCH_ROLE_UTILITY` | `core` | Follow-up suggestions, media search queries, widget extraction |
| `deepPlanner` | `AF_RSCH_ROLE_DEEP_PLANNER` | `deep` | Deep Research orchestrator (falls back to `writerBalanced` -> `researcher`) |
| `deepSubagent` | `AF_RSCH_ROLE_DEEP_SUBAGENT` | `deep` | Parallel Deep Research leaf subagents (falls back to `researcher` -> `extractor`) |
| `deepVerifier` | `AF_RSCH_ROLE_DEEP_VERIFIER` | `deep` | Fact verification & contradiction checks (falls back to `writerBalanced` -> `researcher`) |
| `embedding` | `AF_RSCH_ROLE_EMBEDDING` | `retrieval` | Vector embeddings for web snippets, uploads, and Research KB |
| `reranker` | `AF_RSCH_ROLE_RERANKER` | `retrieval` | Cross-encoder reranking via `/v1/rerank` |
| `ocr` | `AF_RSCH_ROLE_OCR` | `vision` | Text extraction from uploaded images and scanned PDFs |
| `stt` | `AF_RSCH_ROLE_STT` | `audio` | Speech-to-text (`/api/stt`) & audio upload transcription |
| `audioUnderstanding` | `AF_RSCH_ROLE_AUDIO` | `audio` | Audio understanding & STT fallback |
| `tts` | `AF_RSCH_ROLE_TTS` | `audio` | Server-side neural TTS (`/api/tts`; falls back to browser speech) |
| `piiGuard` | `AF_RSCH_ROLE_PII_GUARD` | `privacy` | Pre-SearXNG outbound query PII scrubbing (fails open by default) |

---

## 6. Web-Research RAG, Scraping & Scheduled Freshness

1. **Provider-Agnostic Web Search (`src/lib/search/providers/`):** A `SearchProvider` interface with adapters for self-hosted SearXNG JSON (`SEARXNG_API_URL`) and the Brave Search API (`BRAVE_SEARCH_API_KEY`, `BRAVE_SEARCH_API_URL` https-only). `searchWeb()` resolves the provider per request (`auto` prefers SearXNG, then Brave) and applies outbound PII scrubbing once.
2. **Pluggable Scraper (`src/lib/scraper/`):** The built-in `FetchScraper` is the default backend — zero external services, no Chromium, with `safeFetch` DNS pinning and Readability extraction. `Crawl4AIScraper` is automatically selected when `CRAWL4AI_URL` is set; `PlaywrightScraper` is opt-in via `SCRAPER_BACKEND=playwright`.
3. **Research KB Ingestion:**
   - One-click **"Save to Research KB"** on any answer (stores Markdown report + citations + archived crawled pages in S3).
   - **URL / Crawl Ingestion** via Web UI, `/api/rag/crawl`, or MCP (`rag_ingest_url`) -> S3 raw archive -> heading-aware Markdown chunking -> `embedding` role (`halfvec(2560)`).
   - **File / Media Ingestion:** Markdown, PDF, DOCX, images (`ocr`), audio (`stt`).
   - **Direct Agent Notes** via MCP (`rag_store`) with `canonicalUrl` / `contentHash` deduplication.
4. **Hybrid Retrieval + Rerank:** Parallel dense (`halfvec(2560)` HNSW) + lexical (`tsvector` + `pg_trgm`) -> Reciprocal Rank Fusion (top 40) -> `reranker` -> cited passages with document/URL provenance and freshness metadata.
5. **Integrated Search Source:** `"research_kb"` appears alongside `"web"`, `"academic"`, `"discussions"`, and enabled external MCP client sources in the chat UI.
6. **Scheduled URL Re-Crawl Worker:** Runs on an interval (Redis-locked across replicas), selects `research_documents` where `nextCrawlAt <= NOW()`, re-fetches, compares `contentHash`, and re-chunks/re-embeds only when content changed.

### 6.1 SSRF Protections (`@agent-fabric/core/net` + `src/lib/utils/urlSecurity.ts`)

- **DNS-Pinned `safeFetch` (`fetchWithUrlValidation`):** User-supplied URLs (scraping, Brave search, external MCP, OIDC public discovery) are fetched through `@agent-fabric/core/net`'s `safeFetch` (`fetchWithUrlValidation` in `src/lib/utils/urlSecurity.ts`). `safeFetch` resolves DNS once, validates all returned IPs against private/loopback/link-local/CGNAT/multicast/metadata/Teredo/NAT64/6to4/IPv4-mapped ranges, **pins the validated IP** on the outbound socket connection (closing DNS-rebinding/TOCTOU gaps), and re-validates every redirect hop (up to `MAX_REDIRECT_HOPS` = 5).
- **Operator Service Wrapper (`safeFetchService`):** Internal operator-configured services (SearXNG, Crawl4AI, LLM endpoints, OIDC internal endpoints, `/api/ready` probes) use `safeFetchService`, which wraps `safeFetch` with `allowPrivate: true` while still enforcing `http:`/`https:` scheme checks and redirect/response bounds.
- **Playwright Hop-by-Hop & WebSocket Interception (`src/lib/scraper/playwrightScraper.ts`):** When `SCRAPER_BACKEND=playwright` is enabled, `createPlaywrightSsrfRouteHandler()` intercepts every `page.route('**/*', ...)` navigation/subresource request and redirect hop with `validateScrapeUrl`, and `createPlaywrightSsrfWebSocketHandler()` intercepts `page.routeWebSocket(...)` (`ws://` -> `http://`, `wss://` -> `https://`) to prevent SSRF over WebSockets.
- **Response Size Caps (`src/lib/utils/httpBody.ts`):** Every fetched body is read through a capped stream reader (`SCRAPER_MAX_BYTES` = 5 MiB for HTML/text/Markdown, `SCRAPER_MAX_PDF_BYTES` = 25 MiB for PDFs, `SEARCH_MAX_RESPONSE_BYTES` = 2 MiB for search JSON). `SCRAPER_ALLOW_INTERNAL_URLS` / `SCRAPER_ALLOWED_INTERNAL_HOSTS` are the only bypasses.

---

## 7. Auth, API Surfaces & Observability

- **Request Proxy (`src/proxy.ts`):** Next.js 16 Node-runtime request proxy enforcing `UI_ENABLED=false` (`404 { error: 'ui_disabled' }` on UI routes while keeping `/api/*` and `/.well-known/*` active), forwarding `x-pathname`, and applying suite security headers (`applySecurityHeaders` from `@agent-fabric/core/ops`, including HSTS in production).
- **Authentication & RBAC (`src/lib/auth/`):**
  - **Session & Local Auth:** OIDC Authorization Code + PKCE (`S256`) with JWKS verification and `OIDC_ROLE_MAPPING`, DB-backed `local_users` (`LOCAL_LOGIN_ENABLED`), and break-glass `LOCAL_ADMIN_*`.
  - **API Keys & `af-keys`:** `requireApiKeyOrSession` validates local SHA-256 `af_rsch_live_*` keys, browser sessions, or central `af_live_*` tokens introspected against `AF_KEYS_URL`. Unauthenticated access is permitted only when `AUTH_MODE=open-dev` is explicitly set on loopback.
- **Agent Protocols (AG-UI v1.0, A2UI v0.8, A2A):**
  - **AG-UI (`/api/ag-ui` & `/api/ag-ui/{fast|balanced|quality|deep|web-search}`):** `GET` capabilities discovery and `POST` SSE streaming (`RUN_*`, `STEP_*`, `TEXT_MESSAGE_*`, `REASONING_*`, `TOOL_CALL_*`, `STATE_SNAPSHOT`/`STATE_DELTA`, `SUBAGENT_*`, `CUSTOM`), including Tier 2 client tools and HITL plan approval interrupts.
  - **A2UI v0.8:** Declarative UI envelopes (`surfaceUpdate`, `dataModelUpdate`, `beginRendering`) emitted over AG-UI (`forwardedProps.a2ui: true` / `X-A2UI: true`) and A2A (`https://a2ui.org/a2a-extension/a2ui/v0.8`).
  - **A2A (`/.well-known/agent.json`, `/.well-known/agent-card.json`, `/api/a2a`):** JSON-RPC 2.0 `message/send`, `message/stream`, `tasks/get`, `tasks/cancel`, and `tasks/resubscribe`.
- **Stateless Streamable HTTP MCP Server (`/api/mcp`):** Built with `@modelcontextprotocol/sdk` (gated by `MCP_ENABLED`), exposing 14 tools (`research_search`, `research_start`, `research_status`, `research_result`, `research_cancel`, `web_fetch`, `web_search`, `rag_search`, `rag_store`, `rag_ingest_url`, `rag_list_collections`, `rag_get_document`, `rag_delete_document`, `rag_create_collection`).
- **External MCP Client (`src/lib/mcp/client.ts`):** 3-tier user/global MCP servers (`/api/mcp-servers`) and admin global management (`/api/admin/mcp-servers`).
- **OpenAI-Compatible API (`/api/v1/models`, `/api/v1/chat/completions`):** Exposes `af-rsch-fast` (`af-rsch-speed` alias), `af-rsch-balanced`, `af-rsch-quality`, `af-rsch-deep`, `af-rsch-rag`, and `af-rsch-rag:<collection>` with streaming SSE support.
- **Observability:**
  - **OpenTelemetry:** Optional OTLP/HTTP exporter (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS_FILE`) emitting spans per search stage.
  - **Per-Answer Pipeline Trace & PII Badge:** Collapsible drawer on each assistant message showing models used, fallbacks triggered, timings, and a "PII redacted before web search" indicator when `piiGuard` masks outbound queries.

# Vane Fork Architecture (`jimbothigpen/vane`)

**Public URL:** `https://af-rsch.example.com`

**Upstream Repository:** `https://github.com/ItzCrazyKns/Vane` (`upstream` remote)

**Fork:** `https://github.com/jimbothigpen/af-rsch.git` (`origin` remote)
**Deployment Model:** Standalone Docker Swarm service on AI Swarm (`swarm-nodes`), starting at `--replicas 1`, designed for stateless horizontal scaling (`docker service scale vane=N`).

---

## 1. Design Principles

1. **Preserve Upstream Single-Node Defaults:** Standalone installs with default SQLite, in-memory sessions, local file uploads, and single-user mode continue to work out of the box when optional backends are not enabled.
2. **Stateless Multi-Replica Cluster Support:** When PostgreSQL (Patroni + `pgvector`), Redis (Sentinel), and S3 (S3-compatible) are enabled, zero durable or session state remains tied to container-local disk or process memory.
3. **Hybrid Initial-Seed Configuration (Env + Web UI):**
   - **Runtime Config** (providers, role routing & fallback chains, Crawl4AI, SearXNG, S3, OIDC tuning, RAG policies, MCP client connectors, Langfuse OTel) is seeded from Docker env vars on first boot into PostgreSQL `app_config` (or `data/config.json` on SQLite), then editable via the Web UI with live Redis Pub/Sub invalidation across replicas.
   - **Bootstrap Infrastructure Config** (DB backend/URL, Redis Sentinel hosts/credentials) is seeded from env vars / `*_FILE` Docker secrets into `bootstrap.json` (editable in UI with restart prompt, or locked read-only via `INFRA_CONFIG_LOCKED=true` while preserving live health and Test Connection checks).
   - **Universal `*_FILE` Secret Support:** Every credential env var supports a `*_FILE` sibling for Docker Swarm secrets.
4. **Role-Based Local AI with Graceful Fallbacks:** Every internal pipeline step routes to a dedicated specialist role on `llm-gateway`, backed by ordered fallback chains and circuit-breaker timeouts.
5. **Lean App-Only Primary Docker Image:** Omits bundled SearXNG, Python/uwsgi, and Playwright/Chromium. Built-in fetch scraping and a provider-agnostic search layer mean no external service is mandatory; self-hosted `searxng`/`crawl4ai` (or a hosted Brave Search key) remain available as optional upgrades.
6. **Fail-Open Optional Services (Default Policy):** Whenever any optional capability is unavailable or times out, Vane must **fail open**—logging a structured warning, recording the degradation in the per-answer pipeline trace, and continuing without blocking the user:
   - **PII Guard (`pii-tracer-local`):** Continue search unmasked (do not block query; omit redacted badge).
   - **Reranker (`reranker-local`):** Walk fallback chain -> fall back to RRF / cosine similarity (or raw SearXNG ordering).
   - **Specialist LLM Roles (`decision`, `utility`, `extractor`, `ocr`, `stt`, `tts`):** Walk fallback chain -> default `chatModel` -> graceful feature skip (e.g., skip follow-up suggestions/widgets, fall back to `pdf-parse` text or browser Web Speech TTS).
   - **Crawl4AI:** Fall back to Playwright (if present) or the built-in fetch scraper so searches still complete.
- **Search Providers:** `SEARCH_PROVIDER=auto` prefers a configured SearXNG instance, then a Brave API key; the selected provider is resolved per request and fails with an explicit configuration error rather than silently returning empty results.
   - **Redis (Cache / Non-Critical Rate Limits):** Bypass cache and serve directly from Postgres/upstream; degrade SSE to process-local delivery if Redis is transiently unreachable.
   - **Ceph S3 (Raw Snapshot Archival):** Still index extracted Markdown/chunks into Postgres (`s3Key = null`) rather than failing ingestion.
   - **Langfuse OTel & External MCP Client Sources:** Strictly non-blocking; a down collector or external MCP server is skipped with a trace note.
   - *(Security exception: when OIDC or MCP/API-key auth is enabled, authentication and authorization checks remain **fail-closed**.)*
7. **Token-Efficient Agent & MCP Surfaces:** Every MCP tool description, JSON Schema parameter description, and agent-ingested API schema/error message must be **terse, direct, and unambiguous**—exact types, enums, bounds, and defaults with zero verbose prose or unnecessary examples, minimizing agent context overhead while leaving no room for guesswork.

---

## 2. Live Cluster Topology

```mermaid
flowchart TD
    Browser["Web Browser (Authelia OIDC)"] --> Traefik["AI Swarm Traefik (af-rsch.example.com)"]
    Agent["MCP / OpenAI-API Client (Bearer API Key)"] --> Traefik

    Traefik --> Vane["Docker Service: vane (node:24-slim, replicas=1..N)"]

    Vane --> PG["Patroni PostgreSQL 18.7 (postgres.example.com:5000, pgvector 0.8.7, pg_trgm)"]
    Vane --> RD["Redis Sentinel (redis-0..2:26379, master=mymaster, ACLs)"]
    Vane --> S3["S3-compatible S3 (http://s3.example.com:7480, path-style)"]
    Vane --> Auth["Authelia OIDC (https://auth.example.com)"]

    Vane --> SX["SearXNG (https://searx.example.com)"]
    Vane --> C4["Crawl4AI (https://crawl4ai.example.com)"]
    Vane --> OR["LLM Gateway (https://llm-gateway.example.com/v1)"]
    Vane --> LF["Langfuse OTel (https://otel.example.com/api/public/otel)"]
    Vane --> ExtMCP["External MCP Servers (Blinko, Wiki, Forgejo, etc.)"]
```

### Verified Infrastructure Endpoints

| Service | Endpoint / Address | Notes |
| :--- | :--- | :--- |
| **PostgreSQL Patroni** | `postgres.example.com:5000` (primary), `:5001` (replicas) | PG 18.7, `sslmode=require`, extensions: `vector 0.8.7`, `pg_trgm 1.6`, `pgcrypto 1.4`, `uuid-ossp 1.1`. Use `halfvec(2560)` HNSW for 2560-dim `qwen3-embedding-4b` vectors (standard `vector` HNSW max is 2000 dims). |
| **Redis Sentinel** | `redis-0..2.example.com:26379` (TLS `:26380`) | Master `mymaster`; per-service Redis ACL (`REDIS_USERNAME` + `REDIS_PASSWORD_FILE`) and Sentinel auth (`REDIS_SENTINEL_USERNAME=sentinel-user` + `REDIS_SENTINEL_PASSWORD_FILE`). |
| **S3-compatible S3** | `http://s3.example.com:7480` | Region `us-east-1`, `forcePathStyle: true`, bucket `vane`. |
| **Authelia OIDC** | `https://auth.example.com` | Confidential PKCE client, `scopes: openid profile groups email offline_access`, `groups` claim (`ai:admin`), `preferred_username`. |
| **SearXNG** | `https://searx.example.com` | Full HTTPS FQDN preferred for cross-environment portability. |
| **Crawl4AI** | `https://crawl4ai.example.com` | Full HTTPS FQDN preferred for cross-environment portability (requires `CRAWL4AI_API_TOKEN_FILE`). Uses `openai/small-local` on LLM Gateway (upgrade/fallback candidates: `medium-local` or `02-agentic-failover`). |
| **LLM Gateway** | `https://llm-gateway.example.com/v1` | 3 replicas; exposes all `*-local` aliases + cloud/failover groups. |
| **Langfuse OTel** | `https://otel.example.com/api/public/otel` | Existing OTLP collector on AI Swarm. |
| **Container Registry** | `registry.example.com` (push via `127.0.0.1:5000`) | Used by AI Swarm services. |
| **DNS** | `dns-primary` / `dns-secondary` (`pdns` / `named`) | `af-rsch.example.com` CNAME -> `swarm-ingress.example.com.` (`192.0.2.10–97`). |

---

## 3. Data & Storage Architecture

### 3.1 Dual-Dialect Drizzle Layer (`src/lib/db/`)
- `DB_BACKEND=sqlite` (default) uses `drizzle-orm/better-sqlite3` (`data/db.sqlite`).
- `DB_BACKEND=postgres` uses `drizzle-orm/node-postgres` (`pg.Pool` with short idle/connect timeouts for clean Patroni failover, optional `DATABASE_READ_URL`, and `pg_advisory_lock`-guarded Drizzle migrations at startup).
- Explicit `ORDER BY` on all chat/message queries (fixes Postgres MVCC ordering bugs), `await ensureChatExists` before message insertion (fixes FK race), and indexes on `messages.chatId`, `(messages.chatId, messages.messageId)`, and `chats.userId`.

### 3.2 Core Schema Tables
1. **`users`**: `id`, `oidcSub`, `issuer`, `username`, `email`, `name`, `groups`, `role` (`admin` | `user`), `preferences` (JSONB), `personalization` (JSONB), `createdAt`, `lastLoginAt`.
2. **`chats`**: `id`, `userId` (nullable in single-user mode), `title`, `createdAt`, `sources` (JSONB), `files` (JSONB).
3. **`messages`**: `id`, `messageId`, `chatId` (FK `ON DELETE CASCADE`), `backendId`, `query`, `createdAt`, `responseBlocks` (JSONB), `status` (`answering` | `completed` | `error`), `traceMetadata` (JSONB: per-role latency/tokens/fallbacks/PII badge).
4. **`app_config`**: `key`, `value` (JSONB with AES-256-GCM encrypted secrets via `APP_ENCRYPTION_KEY`), `version`, `updatedBy`, `updatedAt`.
5. **`api_keys`**: `id`, `userId`, `name`, `keyPrefix` (`vane_live_...`), `keyHash` (SHA-256), `scopes` (JSONB array: `search`, `scrape`, `rag:read`, `rag:write`, `uploads`, `openai`, `admin`), `rateLimitRpm`, `expiresAt`, `lastUsedAt`, `revokedAt`, `createdAt`.
6. **`upload_files` & `upload_chunks`**: Chat-scoped attachments. Raw binary stored in Ceph S3 (`uploads/<userId>/<fileId>`) when S3 is enabled (or local disk fallback). Chunks store `embeddingModel`, `content`, `tsv tsvector`, and `embedding halfvec(2560)` (HNSW cosine index).
7. **Web-Research RAG Tables:**
   - **`research_collections`**: `id`, `slug`, `name`, `description`, `ownerUserId`, `visibility` (`private` | `group` | `shared`), `allowedGroups` (JSONB), `defaultRefreshHours`, `createdAt`, `updatedAt`.
   - **`research_documents`**: `id`, `collectionId` (FK), `ownerUserId`, `title`, `sourceType` (`vane_report` | `web_url` | `upload` | `mcp_note`), `sourceUrl`, `canonicalUrl`, `contentHash`, `s3Key`, `markdownContent`, `tags` (JSONB), `metadata` (JSONB), `embeddingModel`, `refreshIntervalHours`, `lastCrawledAt`, `nextCrawlAt`, `crawlStatus`, `createdAt`, `updatedAt`.
   - **`research_chunks`**: `id`, `documentId` (FK `ON DELETE CASCADE`), `collectionId`, `chunkIndex`, `headingPath`, `content`, `tokenCount`, `tsv tsvector`, `embedding halfvec(2560)` (HNSW index + GIN index on `tsv` + GIN trigram index on `content`/`title`).
8. **`mcp_client_servers`**: Configured external MCP servers Vane can query as search sources (`id`, `name`, `url`, `authType`, `encryptedCredentials`, `enabledTools`, `enabled`, `allowedGroups`, `timeoutMs`).

---

## 4. Redis Sentinel Responsibilities

When `REDIS_BACKEND=sentinel` (or `standalone`), `ioredis` handles:
1. **Multi-Replica SSE Streaming & Reconnects:** Replaces process-local `SessionManager` `EventEmitter` with Redis Pub/Sub (`vane:session:<id>:pub`) + capped event replay list (`vane:session:<id>:events`, 30-min TTL).
2. **Authelia OIDC State & Sessions:** Short-lived PKCE `state`/`nonce`/`code_verifier` (10-min TTL) + revocable user sessions (`vane:auth:sess:<id>`).
3. **Cross-Replica Config Cache Invalidation:** Publishes invalidation events on `vane:config:invalidate` whenever an admin updates runtime config in Postgres.
4. **Hot Caches:** `/api/discover` (eliminates 12 SearXNG queries/load), provider `/v1/models` lists, weather/stock widgets, and short-TTL SearXNG/Crawl4AI scrape caches.
5. **Distributed Locks & Rate Limits:** Sliding-window per-API-key and per-user rate limits, plus leader lock (`SET NX PX`) for the scheduled URL re-crawl worker so only one replica executes periodic refreshes.

---

## 5. Per-Role LLM Routing & Fallback Chains

Vane replaces its single `chatModel` with `ModelRoles` (`src/lib/models/roles.ts`). Each role defines an ordered fallback list (`[{ providerId, modelKey, timeoutMs }, ...]`) with per-target circuit-breaker cooldowns:

| Role | Primary (`llm-gateway`) | Default Fallback Chain | Pipeline Stage |
| :--- | :--- | :--- | :--- |
| `writerQuality` | `large-local` | `medium-local` -> `02-agentic-failover` | Quality-mode synthesis & complex vision |
| `writerBalanced` | `medium-local` | `large-local` -> `small-local` -> `02-agentic-failover` | Balanced-mode synthesis & everyday vision |
| `writerSpeed` | `small-local` | `tiny-local` -> `medium-local` | Speed-mode synthesis |
| `researcher` | `medium-local` (`large-local` in quality) | `small-local` -> `02-agentic-failover` | Researcher tool-calling loop |
| `extractor` | `small-local` | `tiny-local` -> `medium-local` | Parallel scraped-chunk fact extraction |
| `classifier` | `decision-local` | `tiny-local` -> `small-local` | Query intent classifier & quality URL picker |
| `utility` | `tiny-local` | `small-local` | Suggestions, image/video queries, widgets, titles |
| `embedding` | `embedding-local` | *(pinned per vector index; optional ephemeral web-snippet fallback)* | Web snippet scoring + `halfvec(2560)` RAG/upload vectors |
| `reranker` | `reranker-local` | `qwen3-reranker-4b` -> `rerank-v3.5` -> cosine fallback | `/v1/rerank` cross-encoder across web, uploads, and Research RAG |
| `ocr` | `ocr-local` | `medium-local` (vision) | Scanned PDF fallback, image uploads, Crawl4AI PDF/image OCR |
| `stt` | `stt-local` | `lfm3-audio-2b` | Mic voice input (`/api/stt`) & audio upload transcription |
| `audioUnderstanding` | `lfm3-audio-2b` | `stt-local` + `medium-local` | Direct audio Q&A & acoustic understanding |
| `tts` | `tts-local` | `tts-1` -> browser Web Speech | Server-side `/api/tts` streaming neural voice |
| `piiGuard` | `pii-tracer-local` | **fail-open by default** (proceed unmasked + log trace warning; optional fail-closed toggle) | Pre-SearXNG outbound query scrubbing + PII UI badge |

---

## 6. Web-Research RAG, Crawl4AI & Scheduled Freshness

1. **Provider-Agnostic Web Search (`src/lib/search/providers/`):** A `SearchProvider` interface with two adapters — self-hosted SearXNG JSON (`SEARXNG_API_URL`) and the Brave Search API (`BRAVE_SEARCH_API_KEY`, `BRAVE_SEARCH_API_URL` override). `searchWeb()` resolves the provider per request (`auto` prefers SearXNG, then Brave), applies outbound PII scrubbing once, and is the single entry point used by `webLookup`, researcher search actions, and image/video search. `searchSearxng` is kept as a back-compat alias. Language codes are mapped onto Brave's `search_lang` list (unsupported values such as `all` are dropped), `BRAVE_SEARCH_API_URL` must be https, and since Brave has no `engines`/`categories`, image and video search return empty results on a Brave-only deployment (configure SearXNG for those sources).
2. **Pluggable Scraper (`src/lib/scraper/`):** The built-in `FetchScraper` is the default backend — zero external services, no Chromium, with per-hop SSRF-checked redirects and Readability extraction. `Crawl4AIScraper` (`https://crawl4ai.example.com`) remains optional and is selected automatically when `CRAWL4AI_URL` is set; `PlaywrightScraper` is available only in full/slim builds and stays explicitly opt-in via `SCRAPER_BACKEND=playwright`.
3. **Research KB Ingestion:**
   - One-click **"Save to Research KB"** on any Vane answer (stores Markdown report + citations + archived crawled pages in S3).
   - **URL / Crawl Ingestion** via Web UI or MCP (`vane_rag_ingest_url`) -> Crawl4AI -> S3 raw archive -> heading-aware Markdown chunking -> `embedding-local` (`halfvec(2560)`).
   - **File / Media Ingestion:** Markdown, PDF, DOCX, images (`ocr-local`), audio (`stt-local`).
   - **Direct Agent Notes** via MCP (`vane_rag_store`) with `canonicalUrl` / `contentHash` deduplication.
4. **Hybrid Retrieval + Rerank:** Parallel dense (`halfvec(2560)` HNSW) + lexical (`tsvector` + `pg_trgm`) -> Reciprocal Rank Fusion (top 40) -> `reranker-local` -> cited passages with document/URL provenance and freshness metadata.
5. **Integrated Search Source:** `"research_kb"` appears alongside `"web"`, `"academic"`, `"discussions"`, and enabled external MCP client sources in Vane's chat UI.
6. **Scheduled URL Re-Crawl Worker:** Runs on an interval (Redis-locked across replicas), selects `research_documents` where `nextCrawlAt <= NOW()`, re-fetches via Crawl4AI, compares `contentHash`, and re-chunks/re-embeds only when content changed (archiving prior version hash/timestamp).

### 6.1 SSRF Protections (interim scope)

- **Target validation (`src/lib/utils/urlSecurity.ts`):** `validateScrapeUrl` allows only `http:`/`https:`, rejects `localhost`/`.internal` hosts, and checks the hostname plus every DNS answer against private, loopback, link-local, CGNAT, multicast, and cloud-metadata ranges. IPv6 is parsed to bytes, so IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible (`::/96`), NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), and 6to4 (`2002::/16`) embeddings are unwrapped and re-checked as IPv4 (`64:ff9b:1::/48` and other non-well-known `64:ff9b::/32` ranges blocked outright, since RFC 6052 embeds the IPv4 at a prefix-length-dependent offset), while IPv4-translated (`::ffff:0:0:0/96`), deprecated site-local (`fec0::/10`), and Teredo (`2001::/32`) ranges are blocked outright. `SCRAPER_ALLOW_INTERNAL_URLS` / `SCRAPER_ALLOWED_INTERNAL_HOSTS` are the only bypasses.
- **Redirect handling (`fetchWithUrlValidation`):** the built-in fetch path uses `redirect: 'manual'`, follows at most 5 hops, and re-validates every `Location` target (including relative targets) before each request; a redirect into private space aborts the scrape.
- **Response size caps (`src/lib/utils/httpBody.ts`):** every fetched body is read through a capped stream reader. A declared `Content-Length` over the cap is rejected before reading; HTML/text/markdown bodies are truncated at `SCRAPER_MAX_BYTES` (default 5 MiB) with an explicit marker, PDFs are rejected over `SCRAPER_MAX_PDF_BYTES` (default 25 MiB), and search-provider JSON is rejected over `SEARCH_MAX_RESPONSE_BYTES` (default 2 MiB).
- **Known interim limits (being closed in follow-up work):**
    - DNS-rebinding/TOCTOU: a hostname is resolved once for validation and re-resolved by the HTTP client, so the two answers can differ. Deferred to `@agent-fabric/core` `safeFetch` (0.1.11).
    - Crawl4AI (`/md`, `/crawl`) follows redirects inside the Crawl4AI service; only the start URL is validated there.
    - Playwright `page.goto` redirects and subresource loads are not validated; only the start URL is checked.
    - The built-in fetch path is the default scraper backend, which narrows the Crawl4AI/Playwright exposure.

---

## 7. Auth, API Surfaces & Observability

- **Authelia OIDC (`src/lib/auth/` + `src/middleware.ts`):** Optional (`OIDC_ENABLED=true`). Maps `groups` claim (`ai` -> `admin`, others -> `user`). Both `admin` and `user` can mint/revoke their own API keys; admins manage global settings, collections, and all keys.
- **Stateless Streamable HTTP MCP Server (`/api/mcp`):** Built with `@modelcontextprotocol/sdk`, API-key gated (`Authorization: Bearer vane_...` / `X-API-Key`), scoped & Redis rate-limited. Exposes:
  - `vane_search` (supports `responseFormat`: `full` | `metadata-only` | `summary-only`, plus optional `saveToCollection`)
  - `vane_scrape`
  - `vane_rag_search`, `vane_rag_store`, `vane_rag_ingest_url`, `vane_rag_list_collections`, `vane_rag_get_document`, `vane_rag_delete_document`
  - `vane_list_models`
- **Vane as MCP Client (`src/lib/mcp/client.ts`):** Admin-configurable external Streamable HTTP/SSE MCP servers (e.g., Blinko, Wiki, Forgejo) exposed as selectable researcher tools/sources.
- **OpenAI-Compatible API (`/api/v1/models`, `/api/v1/chat/completions`):** API-key gated, exposes `vane-speed`, `vane-balanced`, `vane-quality`, and `vane-rag` (plus `vane-rag:<collection>`) with streaming SSE support.
- **Observability:**
  - **Langfuse / OpenTelemetry:** Optional OTLP HTTP exporter (`OTEL_EXPORTER_OTLP_ENDPOINT=https://otel.example.com/api/public/otel`, `OTEL_EXPORTER_OTLP_HEADERS_FILE`) emitting spans per search stage (classifier, SearXNG, Crawl4AI, reranker, extractor, writer, fallbacks).
  - **Per-Answer Pipeline Trace & PII Badge:** Collapsible drawer on each assistant message showing models used, fallbacks triggered, timings, and a "PII redacted before web search" indicator when `pii-tracer-local` masks outbound queries.

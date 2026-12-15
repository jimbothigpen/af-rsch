# Architecture Overview

`af-rsch` is a Next.js App Router application designed to run either as a single-node SQLite instance or as a stateless multi-replica service backed by external infrastructure.

## Core Components

1. **Web UI & Proxy (`src/proxy.ts`, `src/app/`, `src/components/`):**
   - `src/proxy.ts` enforces `UI_ENABLED=false` (returning `404 { error: 'ui_disabled' }` on UI routes while keeping `/api/*` and `/.well-known/*` active) and applies suite security headers.
   - Built on `@agent-fabric/core/ui` (`<SuiteShell>`, `ThemeProvider`, `LocalUsersPanel`, `ConfigAssistantPanel`), providing unified navigation across Home, Search (`/search`), Library, Research (`/research`), and Settings.
   - Chat interface with source toggles (`web`, `academic`, `discussions`, `research_kb`, `mcp`), file attachments (documents, images via OCR, audio via STT), per-answer **Pipeline Trace** drawer, **PII Redacted** badge, **Agentic Digest** copy action, and one-click **Save to Research KB**.
   - **Research Library** (`/research`) for managing collections, crawling URLs with auto-refresh schedules, uploading files, writing notes, and running hybrid KB search.
   - Role-gated **Settings** UI (Preferences, Personalization, API Keys & MCP for all users; Models, 17 Model Roles, Search, Scraping/Crawl4AI, External MCP, Local Users via `LocalUsersPanel`, `ConfigAssistant`, Infrastructure, Authentication for admins).
2. **Search & Deep Research Pipelines (`src/lib/agents/search/`, `src/lib/agents/deep/`):**
   - **Standard Search (`src/lib/agents/search/`):** Classifier (`classifier` role) → parallel Widgets (`utility` role) & Researcher (`researcher` / `writerQuality` role) → Writer (`writerSpeed` / `writerBalanced` / `writerQuality` role) → async Agentic Digest (`extractor` / `utility` / `writerSpeed`).
   - **Deep Research (`src/lib/agents/deep/`):** Non-blocking orchestrator (`deepPlanner`) dispatching parallel specialist subagents (`deepSubagent`: `web_researcher`, `academic_analyst`, `kb_and_mcp`, `fact_verifier`) under `AF_RSCH_DEEP_MAX_CONCURRENCY`, fact verification (`deepVerifier`), durable job/subagent/artifact state in SQLite/PostgreSQL, and optional HITL plan approval.
   - **Pluggable Actions & Scraping:** SearXNG / Brave web/academic/social search (with optional `piiGuard` scrubbing), default `FetchScraper` (`crawl4ai` auto-selected when `CRAWL4AI_URL` is set, `playwright` opt-in via `SCRAPER_BACKEND=playwright`) with `@agent-fabric/core/net` `safeFetch` DNS-pinned SSRF protection, user upload search, Research KB hybrid search, and External MCP client search.
   - Reranking via `/v1/rerank` (`reranker` role, fail-open).
3. **Storage & State (`src/lib/db/`, `src/lib/cache/`, `src/lib/storage/`):**
   - Dual-dialect Drizzle ORM supporting SQLite (default) and PostgreSQL (`pgvector` `halfvec(2560)` HNSW + `tsvector` GIN + `pg_trgm` GIN, advisory-locked migrations, optional read replica).
   - Fail-open Redis (`memory` default, `standalone`, or `sentinel`) for response caching, `af_rsch:*` SSE Pub/Sub streaming across replicas, API-key caching/rate limits, and distributed locks.
   - Path-style S3 object storage (`@aws-sdk/client-s3`) with local blob fallback.
4. **Web-Research RAG (`src/lib/rag/`):**
   - Heading-aware Markdown chunker, canonical URL & SHA-256 deduplication, `private`/`group`/`shared` collection ACLs, hybrid dense + lexical RRF + reranker retrieval, and a Redis leader-locked background freshness re-crawl scheduler.
5. **Auth, Agent Protocols & Observability (`src/lib/auth/`, `src/lib/agui/`, `src/lib/mcp/`, `src/lib/telemetry/`):**
   - Native WebCrypto OIDC PKCE (`S256`) + JWKS verification + RBAC, DB-backed `local_users`, break-glass `LOCAL_ADMIN_*`, central `af-keys` introspection (`AF_KEYS_URL`), and explicit loopback-only `AUTH_MODE=open-dev`.
   - Full **AG-UI v1.0** (`/api/ag-ui`), **A2UI v0.8**, **A2A** (`/.well-known/agent.json`, `/api/a2a`), **MCP** (`/api/mcp`, 14 tools), and **OpenAI-compatible** (`/api/v1/*`) APIs gated by `requireApiKeyOrSession`.
   - Fail-open OTLP/HTTP trace export (`src/lib/telemetry/otel.ts`) and request-scoped `PipelineTraceCollector`.

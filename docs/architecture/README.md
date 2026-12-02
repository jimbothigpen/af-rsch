# Architecture Overview

af-rsch is a Next.js App Router application designed to run either as a single-node SQLite instance or as a stateless multi-replica service backed by external infrastructure.

## Core Components

1. **Web UI (`src/app/`, `src/components/`):**
   - Chat interface with source toggles (`web`, `academic`, `discussions`, `research_kb`, `mcp`), file attachments (documents, images via OCR, audio via STT), per-answer **Pipeline Trace** drawer, **PII Redacted** badge, and one-click **Save to Research KB**.
   - **Research Library** (`/research`) for managing collections, crawling URLs with auto-refresh schedules, uploading files, writing notes, and running hybrid KB search.
   - Role-gated **Settings** UI (Preferences, Personalization, API Keys & MCP for all users; Models, Model Roles, Search, Scraping/Crawl4AI, External MCP, Infrastructure, Authentication for admins).
2. **Search & Research Pipeline (`src/lib/agents/search/`):**
   - Classifier (`decision` / `classifier` role) → parallel Widgets (`utility` role) & Researcher (`researcher` / `writerQuality` role) → Writer (`writerSpeed` / `writerBalanced` / `writerQuality` role).
   - Pluggable actions: SearXNG web/academic/social search (with optional outbound PII scrubbing), Crawl4AI/Playwright/Fetch scraper (with SSRF protection), user upload search, Research KB hybrid search, and External MCP client search.
   - Reranking via `/v1/rerank` (`reranker` role, fail-open).
3. **Storage & State (`src/lib/db/`, `src/lib/cache/`, `src/lib/storage/`):**
   - Dual-dialect Drizzle ORM supporting SQLite (default) and PostgreSQL (`pgvector` `halfvec(2560)` HNSW + `tsvector` GIN + `pg_trgm` GIN, advisory-locked migrations, optional read replica).
   - Fail-open Redis / Redis Sentinel adapter for response caching, SSE Pub/Sub streaming across replicas, API-key caching/rate limits, and distributed locks.
   - Path-style S3 object storage (`@aws-sdk/client-s3`) with local blob fallback.
4. **Web-Research RAG (`src/lib/rag/`):**
   - Heading-aware Markdown chunker, canonical URL & SHA-256 deduplication, `private`/`group`/`shared` collection ACLs, hybrid dense + lexical RRF + reranker retrieval, and a Redis leader-locked background freshness re-crawl scheduler.
5. **Auth, APIs & Observability (`src/lib/auth/`, `src/lib/mcp/`, `src/lib/telemetry/`):**
   - Native WebCrypto OIDC PKCE (`S256`) + JWKS verification + RBAC.
   - Scoped SHA-256 API keys gating `/api/mcp`, `/api/v1/*`, and `/api/search`.
   - Fail-open OTLP/HTTP trace export (`src/lib/telemetry/otel.ts`) and request-scoped `PipelineTraceCollector`.

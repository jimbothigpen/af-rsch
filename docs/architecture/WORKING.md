# Request Lifecycle

1. **Auth & Isolation:** Browser routes verify the OIDC session cookie (when `OIDC_ENABLED=true`). Programmatic routes (`/api/mcp`, `/api/v1/*`, `/api/search`) verify the API key, required scope(s), and sliding-window RPM rate limit.
2. **Role Resolution:** `SearchAgent` / `APISearchAgent` resolves ordered model fallback chains per role (`classifier`, `utility`, `researcher`, `writer*`) wrapped in circuit-breaking `FallbackLLM`.
3. **Classification:** The classifier generates a standalone follow-up query and decides whether search or widgets are required.
4. **Parallel Execution:**
   - **Widgets:** Weather, stock, and calculation widgets run in parallel (fail-open).
   - **Researcher:** Calls enabled tools (`web_search`, `academic_search`, `social_search`, `scrape_url`, `uploads_search`, `research_kb_search`, `external_mcp_search`).
   - Outbound SearXNG queries pass through the optional `piiGuard` role (fail-open) and record redaction flags in the active pipeline trace.
   - Scraped URLs pass SSRF validation and execute via Crawl4AI → Playwright → Fetch (fail-open), with Redis caching.
   - Merged results are deduplicated by canonical URL and re-scored by the optional `reranker` role (fail-open).
5. **Synthesis & Streaming:** The writer model streams the cited answer over SSE (published to Redis Pub/Sub for multi-replica reconnects).
6. **Trace & Persistence:** `SearchAgent` emits a `trace` block (stage durations, models, PII redaction flag, reranker status, token estimate), exports OTLP spans fail-open, and persists all blocks into SQLite or PostgreSQL.

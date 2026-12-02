# af-rsch (Enterprise & Self-Hosted Fork)

An AI-powered search, research, and knowledge-base engine forked from [jimbothigpen/af-rsch](https://github.com/jimbothigpen/af-rsch). Keeps single-node SQLite simplicity out of the box while adding optional production infrastructure, multi-user SSO, per-role LLM routing, Crawl4AI scraping, a Web-Research RAG knowledge base, an API-key-gated MCP server, External MCP client sources, an OpenAI-compatible API, and OpenTelemetry tracing.

---

## Fork Highlights & Features

- **Optional HA Storage & Caching (SQLite Default Preserved):**
  - **PostgreSQL + `pgvector` (`halfvec(2560)` HNSW) + `pg_trgm` / `tsvector`:** Supports primary + read-replica endpoints, TLS (`sslmode=require`), advisory-locked migrations, and AES-256-GCM encrypted runtime config in `app_config`.
  - **Redis / Redis Sentinel:** Per-service ACLs, fail-open caching, multi-replica SSE Pub/Sub streaming & replay, sliding-window API key rate limits, and distributed leader locks (`SET NX PX`).
  - **S3-Compatible Object Storage:** Path-style S3 (Ceph RGW, MinIO, AWS S3) for raw uploads and RAG snapshots with local filesystem fallback.
  - **Hybrid Env-Seed + Settings UI Config:** Seed infrastructure and runtime settings from environment variables or Docker secrets (`*_FILE`), edit live in Settings UI (with Redis invalidation), and optionally lock infra edits via `INFRA_CONFIG_LOCKED=true`.
- **Multi-User OIDC SSO & RBAC:**
  - Zero-dependency WebCrypto OIDC Authorization Code + PKCE (`S256`) with JWKS verification, group-to-role mapping (`OIDC_ROLE_MAPPING=admins:admin`), and per-user isolation for chats, uploads, preferences, and private RAG collections.
- **Per-Role LLM Routing & Specialist Models:**
  - Assign distinct models and ordered comma-separated fallback chains with circuit breakers across 14 roles (`writerQuality`, `writerBalanced`, `writerSpeed`, `researcher`, `extractor`, `classifier`, `utility`, `embedding`, `reranker`, `ocr`, `stt`, `audioUnderstanding`, `tts`, `piiGuard`).
  - Automatic `/v1/models` discovery, custom headers, `/v1/rerank` hybrid reranking, outbound SearXNG PII scrubbing, scanned PDF/image OCR, audio transcription (`/api/stt`), and speech synthesis (`/api/tts`).
- **Pluggable Scraping & Lean Primary Docker Image:**
  - External **Crawl4AI** integration (`fit_markdown` / `raw_markdown`, Bearer auth, Redis scrape cache, remote PDF extraction) with fail-open fallback to optional Playwright or lightweight HTTP Fetch + Readability.
  - Primary `Dockerfile` builds a lean `node:24-slim` standalone image (**no bundled SearXNG, no Python/uWSGI, no Playwright/Chromium**). The all-in-one image remains available as `Dockerfile.full`.
- **Web-Research RAG Knowledge Base (`/research`):**
  - Save synthesized af-rsch answers, crawl URLs (with optional scheduled auto-refresh via Redis leader-locked worker), upload documents (`.md`, `.txt`, `.pdf`, `.docx`, images, audio), or write Markdown notes.
  - Markdown heading-aware chunking, canonical URL / SHA-256 deduplication, `private`/`group`/`shared` collection ACLs, hybrid vector + lexical RRF + reranker search, and integrated **`Research KB`** search source in chat.
- **API Keys, Stateless Streamable HTTP MCP Server (`/api/mcp`) & External MCP Client:**
  - Scoped SHA-256 API keys (`search`, `scrape`, `rag:read`, `rag:write`, `openai`, `admin`) with per-key RPM rate limits and one-time reveal in Settings → **API Keys & MCP**.
  - Stateless Streamable HTTP MCP server exposing 9 terse, token-efficient tools (`af_rsch_search`, `af_rsch_scrape`, `af_rsch_rag_*`, `af_rsch_list_models`).
  - External MCP Client mode (**Settings → External MCP**) to query external Streamable HTTP MCP servers fail-open as search sources.
- **OpenAI-Compatible API & Observability:**
  - `/api/v1/models` and `/api/v1/chat/completions` (`af-rsch-speed`, `af-rsch-balanced`, `af-rsch-quality`, `af-rsch-rag`, `af-rsch-rag:<collection-slug>`) supporting streaming SSE and JSON.
  - Fail-open OTLP/HTTP trace export (Langfuse and standard OTel collectors) + collapsible per-answer **Pipeline Trace** drawer and **PII Redacted** badge.
- **Fail-Open Optional Services / Fail-Closed Auth:**
  - Every auxiliary integration (reranker, PII guard, OCR/STT/TTS, Crawl4AI, Redis, S3 archival, OTel, external MCP sources) fails open so core search remains responsive. OIDC and API-key checks fail closed when enabled.

---

## Quick Start (Lean App-Only Docker Image)

The primary `Dockerfile` runs only the Next.js standalone server and connects to your external SearXNG (and optional Crawl4AI, PostgreSQL, Redis, S3, and OIDC services).

```bash
docker build -t af_rsch:local .

docker run -d \
  --name af-rsch \
  -p 3000:3000 \
  -v af-rsch-data:/home/af-rsch/data \
  -e SEARXNG_API_URL=https://searx.example.com \
  -e OPENAI_BASE_URL=https://llm.example.com/v1 \
  -e OPENAI_API_KEY=your-api-key \
  af_rsch:local
```

Open `http://localhost:3000` to finish setup in the browser, or configure everything declaratively via environment variables and `*_FILE` Docker secrets.

> Need bundled SearXNG + Chromium in a single container? Build with `docker build -f Dockerfile.full -t af_rsch:full .`.

---

## Production Configuration (Environment Variables & `*_FILE` Secrets)

Every secret variable accepts either `<VAR>` or `<VAR>_FILE` (for example `/run/secrets/af_rsch_db_password`), with `*_FILE` taking precedence.

| Group | Variables |
| :--- | :--- |
| **Core & Security** | `PUBLIC_URL`, `DATA_DIR`, `APP_ENCRYPTION_KEY[_FILE]`, `INFRA_CONFIG_LOCKED`, `API_KEY_REQUIRED`, `SEARXNG_API_URL` |
| **PostgreSQL** | `DB_BACKEND=postgres\|sqlite`, `DATABASE_URL[_FILE]` (or `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME`, `DATABASE_USER`, `DATABASE_PASSWORD[_FILE]`, `DATABASE_SSL_MODE`), `DATABASE_READ_URL[_FILE]` |
| **Redis / Sentinel** | `REDIS_BACKEND=none\|standalone\|sentinel`, `REDIS_URL[_FILE]`, `REDIS_SENTINEL_HOSTS`, `REDIS_SENTINEL_MASTER`, `REDIS_USERNAME`, `REDIS_PASSWORD[_FILE]`, `REDIS_SENTINEL_USERNAME`, `REDIS_SENTINEL_PASSWORD[_FILE]`, `REDIS_TLS`, `REDIS_KEY_PREFIX` |
| **S3 Object Storage** | `S3_ENABLED`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_FORCE_PATH_STYLE`, `S3_ACCESS_KEY[_FILE]`, `S3_SECRET_KEY[_FILE]` |
| **OIDC SSO & RBAC** | `OIDC_ENABLED`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET[_FILE]`, `OIDC_SCOPES`, `OIDC_GROUPS_CLAIM`, `OIDC_ROLE_MAPPING`, `OIDC_ALLOWED_GROUPS` |
| **Scraping / Crawl4AI** | `SCRAPER_BACKEND=crawl4ai\|playwright\|fetch`, `CRAWL4AI_URL`, `CRAWL4AI_API_TOKEN[_FILE]`, `CRAWL4AI_MARKDOWN_MODE=fit\|raw`, `CRAWL4AI_TIMEOUT_MS`, `SCRAPER_CACHE_TTL_SECONDS`, `SCRAPER_FAIL_OPEN`, `SCRAPER_ALLOW_INTERNAL_URLS`, `SCRAPER_ALLOWED_INTERNAL_HOSTS` |
| **LLM & Specialist Roles** | `OPENAI_BASE_URL`, `OPENAI_API_KEY[_FILE]`, `OPENAI_CUSTOM_HEADERS`, `AF_RSCH_ROLE_WRITER_QUALITY`, `AF_RSCH_ROLE_WRITER_BALANCED`, `AF_RSCH_ROLE_WRITER_SPEED`, `AF_RSCH_ROLE_RESEARCHER`, `AF_RSCH_ROLE_EXTRACTOR`, `AF_RSCH_ROLE_CLASSIFIER`, `AF_RSCH_ROLE_UTILITY`, `AF_RSCH_ROLE_EMBEDDING`, `AF_RSCH_ROLE_RERANKER`, `AF_RSCH_ROLE_OCR`, `AF_RSCH_ROLE_STT`, `AF_RSCH_ROLE_AUDIO`, `AF_RSCH_ROLE_TTS`, `AF_RSCH_ROLE_PII_GUARD` |
| **RAG Scheduler** | `RAG_REFRESH_SCHEDULER_ENABLED`, `RAG_REFRESH_POLL_SECONDS`, `RAG_REFRESH_BATCH_SIZE` |
| **Telemetry (OTLP)** | `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS[_FILE]`, `OTEL_SERVICE_NAME` |

### Health Probes
- `GET /api/health` — Liveness probe (`200`).
- `GET /api/ready` — Readiness probe checking DB, Redis, and S3 connectivity (`200` / `503`).

---

## Local Development

```bash
yarn install --frozen-lockfile
yarn dev
```

Run verification:
```bash
./node_modules/.bin/tsc --noEmit
npx tsx --test tests/phase*.test.ts
yarn build
```

---

## Documentation

- [Architecture Overview](docs/architecture/README.md)
- [Request Lifecycle](docs/architecture/WORKING.md)
- [Search & OpenAI-Compatible API](docs/API/SEARCH.md)
- [MCP Server & API Keys](docs/MCP.md)
- [Updating & Deployment Guide](docs/installation/UPDATING.md)

## Credits

Originally forked from [ItzCrazyKns/Vane](https://github.com/ItzCrazyKns/Vane).

## License

MIT — see [LICENSE](LICENSE).

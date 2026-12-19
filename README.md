# af-rsch (Agent Fabric Research)

Based on Perplexica by ItzCrazyKns, MIT licensed.

An AI-powered research, synthesis, direct web search, and knowledge-base platform built for both single-node SQLite simplicity and HA self-hosted production deployments. Combines a 4-tier effort-driven Deep Research orchestrator with non-blocking specialist subagents, live inline Generative UI, a Web-Research RAG Knowledge Base, direct reranked Google-style web search, and full multi-protocol interoperability (**AG-UI v1.0**, **A2UI v0.8**, **A2A**, **MCP**, and **OpenAI-compatible** APIs).

---

## Key Features

### Effort-Driven Research & Non-Blocking Deep Research
- **4-Tier Effort Ladder (`Fast` / `Balanced` / `Quality` / `Deep`):**
  - **Fast** (`speed` alias preserved): Rapid single-pass search and synthesis.
  - **Balanced**: Structured research plan + parallel specialist subagents.
  - **Quality**: Expanded multi-angle specialist subagents + fact verification + rich visuals.
  - **Deep**: Exhaustive multi-wave research with parallel subagents, dedicated fact verification, and long-form cited synthesis.
- **Non-Blocking Async Subagent Orchestration:**
  - Bounded concurrency semaphore (`AF_RSCH_DEEP_MAX_CONCURRENCY`), specialist subagents (`web_researcher`, `academic_analyst`, `kb_and_mcp`, `fact_verifier`), direct zero-LLM scraping inside subagents, deterministic `[1..N]` canonical URL deduplication (`SourceRegistry`), and persistent `JobScratchpad` notes (overflowing >64 KB blobs to S3).
  - Optional **Plan Approval Gate** (`reviewPlanFirst`), live mid-flight **Steering**, visible per-subagent **Cancel / Retry** controls, and cross-replica job control via Redis Pub/Sub (`/api/jobs/[id]/control` & `/api/jobs/[id]/stream`).
- **Flexible Timeouts & Resilient Streaming:**
  - **Disable Timeouts** toggle in the UI (`disableTimeouts: true` or `maxDurationSeconds: 0` via API/MCP/A2A/AG-UI) plus per-request caller duration budgets (`maxDurationSeconds`).
  - Automatic 15-second keepalive heartbeats on `/api/chat` and seamless client stream-drop recovery via `/api/chats/:id` polling so long-running jobs never appear stuck.

### Live Inline Generative UI & Normalized Interface
- **Inline Visuals Across All Effort Modes:**
  - Validated `af-ui` blocks render inline at their exact position in the narrative (showing a sleek loading placeholder while JSON streams) alongside automatic rendering of standard `mermaid` code fences:
    - **Comparison Tables:** Sortable, filterable, with Markdown & CSV export.
    - **SVG Charts:** Bar, horizontal bar, and line charts.
    - **Mermaid Diagrams:** Theme-synced (light/dark), zoomable, with SVG download.
    - **Artifacts:** Downloadable briefs/checklists/code with Copy, Download, and Save to Research KB actions.
  - Live **Research Plan** checklist (marking unstarted steps `skipped` on early completion) and **Subagent Activity Board**.
- **Unified Suite Shell & Theme Controls:**
  - Powered by `@agent-fabric/core/ui` (`<SuiteShell>`, `ThemeProvider`, `LocalUsersPanel`, and `ConfigAssistant`), providing unified `Montserrat` typography, shared page headers, and navigation rails across **Home**, **Search**, **Library**, **Research**, and **Settings**, plus quick **Light / Dark** theme toggles.
  - Full **Progressive Web App (PWA)** support (`manifest.json`, icons, network-first `sw.js`, home-screen shortcuts, and Android **Web Share Target** `/share` so shared URLs/text launch directly into Research).

### Direct Google-Like Web Search (`/search`, `/api/web-search`, `web_search`)
- Clean ranked links via SearXNG with canonical URL deduplication, fail-open cross-encoder reranking (`/v1/rerank`), and an optional single-pass `utility` LLM brief overview + per-result summaries (no full essay synthesis).
- Configurable result count (`1–30`, default `10`, persisted in UI), category tabs (`All`, `Tech / IT`, `Science`, `Files`), time-range filter, pagination, related queries, and one-click *"Research this with AI →"* handoff.

### Multi-Protocol Agent Interoperability (AG-UI, A2UI, A2A, MCP, OpenAI)
- **AG-UI v1.0 Protocol (`/api/ag-ui` & `/api/ag-ui/{fast|balanced|quality|deep|web-search}`):**
  - `GET /api/ag-ui` exposes `@ag-ui/core` `AgentCapabilities` discovery metadata (including A2UI support).
  - `POST /api/ag-ui` accepts `RunAgentInput` and streams spec-compliant SSE events (`RUN_*`, `STEP_*`, `TEXT_MESSAGE_*`, `REASONING_*`, `TOOL_CALL_*`, `STATE_SNAPSHOT`, RFC 6902 `STATE_DELTA`, `ACTIVITY_SNAPSHOT`, `SUBAGENT_*`, `CUSTOM`) with 15s keepalives.
  - **Tier 2 Interactive Support:**
    - **Client-Declared Frontend Tools (`tools`):** Automatically routes client-only UI actions back via `TOOL_CALL_*` + `RUN_FINISHED (pendingToolCallIds)` and resumes seamlessly when the client submits `role: "tool"` results.
    - **Human-in-the-Loop Plan Approval (`reviewPlanFirst: true`):** Pauses cleanly with `RUN_FINISHED (outcome: { type: "interrupt" })` and resumes the live orchestrator when the client sends `RunAgentInput.resume` (supporting both approval with optional `editedPlan` and cancellation).
  - Threads persist to `chats`/`messages` so AG-UI conversations appear in the web UI **Library**.
- **A2UI v0.8 Declarative UI Surfaces (Over AG-UI & A2A):**
  - Deterministically translates Research Plans (with interactive **Approve Plan** / **Cancel** buttons when `awaitingApproval`), Subagent Boards, Comparison Tables, Charts, Mermaid Diagrams, Artifacts, and direct Web Search results into standard A2UI v0.8 envelopes (`surfaceUpdate`, `dataModelUpdate`, `beginRendering`).
  - **Over AG-UI:** Pass `forwardedProps.a2ui: true` (or header `X-A2UI: true` / `X-A2A-Extensions: https://a2ui.org/a2a-extension/a2ui/v0.8`) to receive `CUSTOM` `a2ui.messages` events.
  - **Over A2A:** Advertised via `capabilities.extensions` (`https://a2ui.org/a2a-extension/a2ui/v0.8`) in `/.well-known/agent.json`; requests negotiating the extension receive `application/json+a2ui` `DataPart` artifacts and can submit A2UI `userAction` payloads (`approve_plan` / `cancel_plan`) directly to `POST /api/a2a`.
- **A2A Protocol (`/.well-known/agent.json`, `/.well-known/agent-card.json`, `/api/a2a`):**
  - JSON-RPC 2.0 `message/send`, `message/stream`, `tasks/get`, `tasks/cancel`, and `tasks/resubscribe` backed by durable Redis SSE job streams.
- **Stateless Streamable HTTP MCP Server (`/api/mcp`) & External MCP Client:**
  - **13 terse, token-efficient MCP tools**: `research_search`, `web_search`, `web_fetch`, `research_start`, `research_status`, `research_result`, `research_cancel`, and `rag_*` (6 knowledge-base tools). Model listing is REST-only.
  - **Scoped SHA-256 API Keys:** Fine-grained scopes (`search`, `scrape`, `rag:read`, `rag:write`, `openai`, `a2a`, `agui`, `admin`) with sliding-window RPM rate limits and one-time reveal in Settings → **API Keys & MCP**.
  - **External MCP Client:** Configure external Streamable HTTP MCP servers in **Settings → External MCP** as fail-open search sources.
- **OpenAI-Compatible API (`/api/v1/models`, `/api/v1/chat/completions`):**
  - Supports `af-rsch-fast` (`af-rsch-speed` alias), `af-rsch-balanced`, `af-rsch-quality`, `af-rsch-deep`, `af-rsch-rag`, and `af-rsch-rag:<collection-slug>` in streaming SSE and JSON modes.

### Web-Research RAG Knowledge Base (`/research`)
- Archive synthesized answers, crawl URLs (with optional scheduled auto-refresh via Redis leader-locked worker), upload documents (`.md`, `.txt`, `.pdf`, `.docx`, images, audio), or write Markdown notes.
- Heading-aware Markdown chunking, canonical URL / SHA-256 deduplication, `private`/`group`/`shared` collection ACLs, hybrid vector + lexical RRF + reranker search, and integrated **`Research KB`** chat source.

### Per-Role LLM Routing, Storage, Security & Observability
- **17 Specialist Model Roles with Circuit-Breaking Fallback Chains:**
  - `writerQuality`, `writerBalanced`, `writerSpeed`, `researcher`, `extractor`, `classifier`, `utility`, `deepPlanner`, `deepSubagent`, `deepVerifier`, `embedding`, `reranker`, `ocr`, `stt`, `audioUnderstanding`, `tts`, `piiGuard`.
  - Automatic `/v1/models` discovery, custom headers, `/v1/rerank` hybrid reranking, outbound SearXNG PII scrubbing, scanned PDF/image OCR, speech-to-text (`/api/stt`), and text-to-speech (`/api/tts`).
- **Optional HA Storage & Caching (SQLite Default Preserved):**
  - **PostgreSQL + `pgvector` (`halfvec(2560)` HNSW) + `pg_trgm` / `tsvector`:** Primary + read-replica support, TLS (`sslmode=require`), advisory-locked migrations, and AES-256-GCM encrypted runtime config in `app_config`.
  - **Redis / Redis Sentinel:** Per-service ACLs, fail-open caching, multi-replica SSE Pub/Sub streaming & replay, sliding-window rate limits, and distributed leader locks.
  - **S3-Compatible Object Storage:** Path-style S3 (Ceph RGW, MinIO, AWS S3) for uploads, RAG snapshots, and large scratchpad blobs with local filesystem fallback.
- **Pluggable Scraping & Lean Primary Docker Image:**
  - External **Crawl4AI** integration (`fit_markdown` / `raw_markdown`, Bearer auth, Redis scrape cache, remote PDF extraction) with fail-open fallback to optional Playwright or HTTP Fetch + Readability.
  - Primary `Dockerfile` builds a lean `node:26.14.0-slim` standalone image (no bundled SearXNG, Python, or Chromium). Full all-in-one image remains available as `Dockerfile.full`.
- **Multi-User Auth, RBAC & OTLP Telemetry:**
  - Zero-dependency WebCrypto OIDC Authorization Code + PKCE (`S256`) with JWKS verification, group-to-role mapping (`OIDC_ROLE_MAPPING=admins:admin`), DB-backed local users (`local_users`), break-glass `LOCAL_ADMIN_*`, and central `af-keys` introspection (`AF_KEYS_URL`).
  - Fail-open OTLP/HTTP trace export (Langfuse and standard OTel collectors) + collapsible per-answer **Pipeline Trace** drawer and **PII Redacted** badge.
  - **Fail-Open Optional Services / Fail-Closed Auth:** Auxiliary integrations degrade gracefully while `requireApiKeyOrSession`, OIDC, and API-key gates fail closed (`AUTH_MODE=open-dev` is restricted to explicit loopback dev).

---

## Quick Start (Lean App-Only Docker Image)

The primary `Dockerfile` runs only the Next.js standalone server and connects to your external SearXNG (and optional Crawl4AI, PostgreSQL, Redis, S3, and OIDC services).

```bash
docker build -t af-rsch:local .

docker run -d \
  --name af-rsch \
  -p 3000:3000 \
  -v af-rsch-data:/home/af-rsch/data \
  -e AUTH_SESSION_SECRET="$(openssl rand -hex 32)" \
  -e APP_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -e LOCAL_ADMIN_USERNAME=admin \
  -e LOCAL_ADMIN_PASSWORD="$(openssl rand -base64 24)" \
  -e SEARXNG_API_URL=https://searx.example.com \
  -e OPENAI_BASE_URL=https://llm.example.com/v1 \
  -e OPENAI_API_KEY=your-api-key \
  af-rsch:local
```

> Generate real values for `AUTH_SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `LOCAL_ADMIN_PASSWORD`, and `OPENAI_API_KEY` before starting in production. af-rsch refuses to start when any secret is a placeholder such as `change-me*` or `replace-with-*`.

Open `http://localhost:3000` to complete setup in the browser, or configure everything declaratively via environment variables and `*_FILE` Docker secrets.

> Need bundled SearXNG + Chromium in a single container? Build with `docker build -f Dockerfile.full -t af-rsch:full .`.

---

## Connecting Clients

### AG-UI & A2UI Clients (CopilotKit / `@ag-ui/client` / A2UI Renderers)
- **Discovery:** `GET https://<host>/api/ag-ui` (or `/api/ag-ui/deep`, `/api/ag-ui/balanced`, `/api/ag-ui/fast`, `/api/ag-ui/quality`, `/api/ag-ui/web-search`)
- **Run endpoint:** `POST https://<host>/api/ag-ui` with `Authorization: Bearer <api-key>` (`agui` or `search` scope) and `Accept: text/event-stream`.
- Pass optional `forwardedProps`: `{ effort, sources, reviewPlanFirst, disableTimeouts, maxDurationSeconds, thinkingLevel, ragCollection, a2ui, limit, rerank, summarize }`.
- To receive **A2UI v0.8** declarative UI surfaces, set `forwardedProps.a2ui: true` (AG-UI) or send header `X-A2A-Extensions: https://a2ui.org/a2a-extension/a2ui/v0.8` (AG-UI or A2A).

### A2A Clients
- **Agent Card:** `GET https://<host>/.well-known/agent.json` (and `/.well-known/agent-card.json`)
- **JSON-RPC Endpoint:** `POST https://<host>/api/a2a` (`a2a` or `search` scope).

### MCP Clients
- **Streamable HTTP Endpoint:** `POST https://<host>/api/mcp` with `Authorization: Bearer <api-key>`.

### Direct Web Search API
- `GET https://<host>/api/web-search?q=pgvector+hnsw&limit=10&rerank=true&summarize=true`
- `POST https://<host>/api/web-search` with JSON `{ query, limit, page, categories, timeRange, rerank, summarize }` (`search` scope).

---

## Production Configuration (Environment Variables & `*_FILE` Secrets)

Every secret variable accepts either `<VAR>` or `<VAR>_FILE` (for example `/run/secrets/af_rsch_db_password`), with `*_FILE` taking precedence.

| Group | Variables |
| :--- | :--- |
| **Core & Security** | `PUBLIC_URL`, `AF_RSCH_PUBLIC_URL`, `AF_RSCH_ANDROID_APK_URL`, `AF_RSCH_ANDROID_APK_PATH`, `DATA_DIR`, `MAX_UPLOAD_BYTES`, `TRUST_PROXY`, `UI_ENABLED`, `MCP_ENABLED`, `APP_ENCRYPTION_KEY[_FILE]`, `AUTH_SESSION_SECRET[_FILE]`, `INFRA_CONFIG_LOCKED`, `AUTH_MODE` (enforced via `requireApiKeyOrSession`), `AF_KEYS_URL`, `AF_CENTRAL_KEY_DEFAULT_RPM`, `SEARXNG_API_URL`, `SEARCH_PROVIDER=auto\|searxng\|brave`, `BRAVE_SEARCH_API_KEY[_FILE]`, `BRAVE_SEARCH_API_URL` (https only), `SEARCH_MAX_RESPONSE_BYTES` (default 2 MiB) |
| **HA & PostgreSQL** | `HA_MODE`, `REPLICAS`, `DB_BACKEND=postgres\|sqlite`, `DATABASE_URL[_FILE]` (or `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME`, `DATABASE_USER`, `DATABASE_PASSWORD[_FILE]`, `DATABASE_SSL_MODE`), `DATABASE_READ_URL[_FILE]` |
| **Redis / Sentinel** | `REDIS_BACKEND=memory\|standalone\|sentinel` (optional; when set it always wins, when unset `REDIS_SENTINELS` infers sentinel, else `REDIS_URL[_FILE]` infers standalone, else memory; `sentinel` requires sentinel hosts), `REDIS_URL[_FILE]`, `REDIS_SENTINELS`, `REDIS_MASTER_NAME`, `REDIS_USERNAME`, `REDIS_PASSWORD[_FILE]`, `REDIS_SENTINEL_USERNAME`, `REDIS_SENTINEL_PASSWORD[_FILE]`, `REDIS_DB`, `REDIS_TLS`, `REDIS_KEY_PREFIX` (default `af_rsch:`). Deprecated, accepted for one release: `REDIS_SENTINEL_HOSTS` and `REDIS_SENTINEL_NODES` (use `REDIS_SENTINELS`), `REDIS_SENTINEL_MASTER` and `REDIS_SENTINEL_MASTER_NAME` (use `REDIS_MASTER_NAME`). Canonical names win when both are set. |
| **S3 Object Storage** | `S3_ENABLED`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_FORCE_PATH_STYLE`, `S3_ACCESS_KEY[_FILE]`, `S3_SECRET_KEY[_FILE]` |
| **Auth, OIDC & Local** | `OIDC_ENABLED`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET[_FILE]`, `OIDC_SCOPES`, `OIDC_GROUPS_CLAIM`, `OIDC_ROLE_MAPPING`, `OIDC_ALLOWED_GROUPS`, `OIDC_SESSION_TTL_SECONDS`, `OIDC_FIRST_USER_ADMIN`, `LOCAL_LOGIN_ENABLED`, `LOCAL_ADMIN_ENABLED`, `LOCAL_ADMIN_USERNAME`, `LOCAL_ADMIN_PASSWORD[_FILE]`, `LOCAL_ADMIN_PASSWORD_HASH[_FILE]` |
| **Scraping / Crawl4AI** | `SCRAPER_BACKEND=fetch\|crawl4ai\|playwright` (default `fetch`; `crawl4ai` auto-selected when `CRAWL4AI_URL` is set), `CRAWL4AI_URL`, `CRAWL4AI_API_TOKEN[_FILE]`, `CRAWL4AI_MARKDOWN_MODE=fit\|raw`, `CRAWL4AI_TIMEOUT_MS`, `SCRAPER_CACHE_TTL_SECONDS`, `SCRAPER_FAIL_OPEN`, `SCRAPER_ALLOW_INTERNAL_URLS`, `SCRAPER_ALLOWED_INTERNAL_HOSTS`, `SCRAPER_MAX_BYTES` (default 5 MiB), `SCRAPER_MAX_PDF_BYTES` (default 25 MiB) |
| **LLM & Specialist Roles** | `OPENAI_BASE_URL`, `OPENAI_API_KEY[_FILE]`, `OPENAI_CUSTOM_HEADERS`, `AF_RSCH_ROLE_WRITER_QUALITY`, `AF_RSCH_ROLE_WRITER_BALANCED`, `AF_RSCH_ROLE_WRITER_SPEED`, `AF_RSCH_ROLE_RESEARCHER`, `AF_RSCH_ROLE_EXTRACTOR`, `AF_RSCH_ROLE_CLASSIFIER`, `AF_RSCH_ROLE_UTILITY`, `AF_RSCH_ROLE_DEEP_PLANNER`, `AF_RSCH_ROLE_DEEP_SUBAGENT`, `AF_RSCH_ROLE_DEEP_VERIFIER`, `AF_RSCH_ROLE_EMBEDDING`, `AF_RSCH_ROLE_RERANKER`, `AF_RSCH_ROLE_OCR`, `AF_RSCH_ROLE_STT`, `AF_RSCH_ROLE_AUDIO`, `AF_RSCH_ROLE_TTS`, `AF_RSCH_ROLE_PII_GUARD` |
| **Deep Research & Timeouts** | `AF_RSCH_DEEP_MAX_CONCURRENCY`, `AF_RSCH_DEEP_LLM_TIMEOUT_MS`, `AF_RSCH_DEEP_SUBAGENT_TIMEOUT_MS`, `AF_RSCH_WRITER_TIMEOUT_MS` |
| **RAG Scheduler** | `RAG_REFRESH_SCHEDULER_ENABLED`, `RAG_REFRESH_POLL_SECONDS`, `RAG_REFRESH_BATCH_SIZE` |
| **Telemetry (OTLP)** | `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS[_FILE]`, `OTEL_SERVICE_NAME` |

### Health Probes
- `GET /api/health` — Liveness probe (`200`).
- `GET /api/ready` — Readiness probe checking DB, Redis, and S3 connectivity (`200` / `503`).

---

## Local Development

Built on `@agent-fabric/core@^0.2.0` (`SuiteShell`, `ThemeProvider`, `LocalUsersPanel`, `ConfigAssistantPanel`, auth/config/ops) and `@agent-fabric/models@^0.1.0`.

```bash
cp .env.example .env
npm ci
npm run dev
```

Run verification:
```bash
npm run typecheck
npm run lint
npm test
npm run build
npx --no-install af-verify . --checks ui --strict-ui-tokens --skip http
```

---

## Documentation

- [System Architecture](docs/ARCHITECTURE.md)
- [Operational Deployment Runbook](docs/DEPLOYMENT.md)
- [Architecture Overview](docs/architecture/README.md)
- [Request Lifecycle](docs/architecture/WORKING.md)
- [Search & OpenAI-Compatible API](docs/API/SEARCH.md)
- [MCP Server & API Keys](docs/MCP.md)
- [Updating & Deployment Guide](docs/installation/UPDATING.md)

## Credits

Originally forked from Perplexica by ItzCrazyKns.

## License

MIT — see [LICENSE](LICENSE).

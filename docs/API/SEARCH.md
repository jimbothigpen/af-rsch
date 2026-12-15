# Search & OpenAI-Compatible API

Base URL placeholder: `https://search.example.com`

## Authentication

All API routes are gated by `requireApiKeyOrSession`: pass an API key via `Authorization: Bearer af_rsch_live_...` or `X-API-Key: af_rsch_live_...` (or central `af_live_...` keys when `AF_KEYS_URL` is set), or an authenticated browser session cookie. Unauthenticated access is only permitted when `AUTH_MODE=open-dev` is explicitly enabled on loopback. Create scoped keys in **Settings → API Keys & MCP** or via `/api/keys`.

---

## `POST /api/search`

Scope: `search` (plus `rag:write` when `saveToCollection` is set). Executes AI search over web, academic, discussions, `research_kb`, or `mcp` sources.

### Request Body
- `query` (string, required): Search query.
- `sources` (string[], optional): Subset of `["web", "academic", "discussions", "research_kb", "mcp"]`. Default `["web"]`.
- `optimizationMode` (string, optional): `"auto" | "fast" | "speed" | "balanced" | "quality" | "deep"`. Default `"fast"`.
- `format` (string, optional): `"brief" | "full"`. Returns Agentic Digest (`brief`) or complete narrative (`full`).
- `responseFormat` (string, optional): Legacy `"full" | "metadata-only" | "summary-only"`. Default `"full"`.
- `collection` (string, optional): Research KB collection slug or ID filter.
- `saveToCollection` (string, optional): Save completed report to this Research KB collection slug or ID.
- `disableTimeouts` (boolean, optional): Disable per-subagent and orchestrator timeouts (`false` by default).
- `maxDurationSeconds` (number, optional): Wall-clock duration budget in seconds (`0` disables timeouts).
- `chatModel` / `embeddingModel` (object, optional): `{ providerId, key }`. Omit to use configured defaults / model roles.
- `history` (`Array<["human" | "assistant", string]>`, optional): Prior turns.
- `systemInstructions` (string, optional): Custom instructions.
- `stream` (boolean, optional): `true` for NDJSON stream; default `false`.

### Response (`stream: false`)
- `full` / `summary-only`: `{ "message": "...", "agenticDigest"?: "...", "sources": [{ "title", "url", "content?" }] }`
- `metadata-only`: `{ "sources": [{ "title", "url", "snippet" }] }`

---

## `GET / POST /api/web-search`

Scope: `search`. Direct Google-style web search via SearXNG/Brave with canonical URL deduplication, fail-open cross-encoder reranking (`/v1/rerank`), and optional `utility` LLM summary (no full essay synthesis).

- `GET /api/web-search?q=...&limit=10&page=1&rerank=true&summarize=true`
- `POST /api/web-search` with `{ query, limit, page, categories, timeRange, rerank, summarize, domains }`

---

## OpenAI-Compatible Endpoints

Scope: `openai`.

### `GET /api/v1/models`
Returns OpenAI `list` of virtual models:
- `af-rsch-fast` — Fast web search (`fast` / `speed` mode)
- `af-rsch-balanced` — Standard web search (`balanced` mode)
- `af-rsch-quality` — Multi-angle web + academic search (`quality` mode)
- `af-rsch-deep` — Exhaustive multi-wave Deep Research (`deep` mode)
- `af-rsch-rag` — Hybrid search over all accessible Research KB collections
- `af-rsch-rag:<collection-slug>` — Hybrid search scoped to one Research KB collection

### `POST /api/v1/chat/completions`
Standard OpenAI Chat Completions payload (`model`, `messages`, `stream`).
- Supports both non-streaming JSON (`chat.completion` with inline `Sources:` footer) and streaming SSE (`chat.completion.chunk` ending in `data: [DONE]`).
- Optional `sources` array overrides the virtual model's default source list.

---

## Agent Protocol & Discovery Endpoints

- **AG-UI v1.0:** `GET /api/ag-ui` (capabilities discovery), `POST /api/ag-ui` (and `/api/ag-ui/{fast|balanced|quality|deep|web-search}`) — streaming SSE events with optional A2UI v0.8 surfaces (`forwardedProps.a2ui: true` or `X-A2UI: true`).
- **A2A Protocol:** `GET /.well-known/agent.json` (`/.well-known/agent-card.json`) and `POST /api/a2a` (JSON-RPC 2.0 `message/send`, `message/stream`, `tasks/get`, `tasks/cancel`, `tasks/resubscribe`).
- **OpenAPI Spec:** `GET /api/openapi.json` — Machine-readable OpenAPI specification.

---

## Research KB REST Endpoints

Authenticated via browser session or API key (`rag:read` / `rag:write` scopes):
- `GET /api/rag/collections`, `POST /api/rag/collections`
- `PATCH /api/rag/collections/:id`, `DELETE /api/rag/collections/:id`
- `GET /api/rag/documents`, `POST /api/rag/documents` (JSON `kind: "url" | "report" | "note"`, or `multipart/form-data` file upload)
- `GET /api/rag/documents/:id`, `DELETE /api/rag/documents/:id`
- `POST /api/rag/documents/:id/recrawl`
- `POST /api/rag/crawl` — Crawl and ingest URLs directly into Research KB (`rag:write`)
- `POST /api/rag/search`

## Other Endpoints
- `GET /api/providers` — Active configured model providers.
- `POST /api/stt` — Audio transcription (`stt` role).
- `POST /api/tts` — Speech synthesis (`tts` role).
- `GET /api/health` / `GET /api/ready` — Liveness & readiness probes.

# Search & OpenAI-Compatible API

Base URL placeholder: `https://search.example.com`

## Authentication

When `OIDC_ENABLED=true` or `API_KEY_REQUIRED=true`, pass an API key via `Authorization: Bearer af_rsch_live_...` or `X-API-Key: af_rsch_live_...` (or an authenticated browser session cookie). Create scoped keys in **Settings → API Keys & MCP** or via `/api/keys`.

---

## `POST /api/search`

Scope: `search`. Executes AI search over web, academic, discussions, `research_kb`, or `mcp` sources.

### Request Body
- `query` (string, required): Search query.
- `sources` (string[], optional): Subset of `["web", "academic", "discussions", "research_kb", "mcp"]`. Default `["web"]`.
- `optimizationMode` (string, optional): `"speed" | "balanced" | "quality"`. Default `"speed"`.
- `responseFormat` (string, optional): `"full" | "metadata-only" | "summary-only"`. Default `"full"`.
- `collection` (string, optional): Research KB collection slug or ID filter.
- `chatModel` / `embeddingModel` (object, optional): `{ providerId, key }`. Omit to use configured defaults / model roles.
- `history` (`Array<["human" | "assistant", string]>`, optional): Prior turns.
- `systemInstructions` (string, optional): Custom instructions.
- `stream` (boolean, optional): `true` for NDJSON stream; default `false`.

### Response (`stream: false`)
- `full` / `summary-only`: `{ "message": "...", "sources": [{ "title", "url", "content?" }] }`
- `metadata-only`: `{ "sources": [{ "title", "url", "snippet" }] }`

---

## OpenAI-Compatible Endpoints

Scope: `openai`.

### `GET /api/v1/models`
Returns OpenAI `list` of virtual models:
- `af-rsch-speed` — Fast web search (`speed` mode)
- `af-rsch-balanced` — Standard web search (`balanced` mode)
- `af-rsch-quality` — Deep web + academic search (`quality` mode)
- `af-rsch-rag` — Hybrid search over all accessible Research KB collections
- `af-rsch-rag:<collection-slug>` — Hybrid search scoped to one Research KB collection

### `POST /api/v1/chat/completions`
Standard OpenAI Chat Completions payload (`model`, `messages`, `stream`).
- Supports both non-streaming JSON (`chat.completion` with inline `Sources:` footer) and streaming SSE (`chat.completion.chunk` ending in `data: [DONE]`).
- Optional `sources` array overrides the virtual model's default source list.

---

## Research KB REST Endpoints

Authenticated via browser session (or API key on `/api/mcp`):
- `GET /api/rag/collections`, `POST /api/rag/collections`
- `PATCH /api/rag/collections/:id`, `DELETE /api/rag/collections/:id`
- `GET /api/rag/documents`, `POST /api/rag/documents` (JSON `kind: "url" | "report" | "note"`, or `multipart/form-data` file upload)
- `GET /api/rag/documents/:id`, `DELETE /api/rag/documents/:id`
- `POST /api/rag/documents/:id/recrawl`
- `POST /api/rag/search`

## Other Endpoints
- `GET /api/providers` — Active configured model providers.
- `POST /api/stt` — Audio transcription (`stt` role).
- `POST /api/tts` — Speech synthesis (`tts` role).
- `GET /api/health` / `GET /api/ready` — Liveness & readiness probes.

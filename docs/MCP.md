# MCP Server & API Keys

## Stateless Streamable HTTP MCP Server

Endpoint: `POST https://search.example.com/api/mcp`  
Transport: Stateless Streamable HTTP (JSON-RPC, no sticky sessions required across replicas; controlled by `MCP_ENABLED`, default `true`).  
Auth: `Authorization: Bearer af_rsch_live_<token>` or `X-API-Key: af_rsch_live_<token>` (also accepts central `af_live_<token>` keys when `AF_KEYS_URL` is configured).

### Client Configuration
```json
{
  "mcpServers": {
    "af-rsch": {
      "url": "https://search.example.com/api/mcp",
      "headers": {
        "Authorization": "Bearer af_rsch_live_YOUR_API_KEY"
      }
    }
  }
}
```

### Tools & Required Scopes (14 Tools)

| Tool | Scope(s) | Key Parameters | Purpose |
| :--- | :--- | :--- | :--- |
| `research_search` | `search` (`+ rag:write` if `saveToCollection`) | `query`, `sources`, `mode` (`fast\|speed\|balanced\|quality\|deep`), `format` (`brief\|full`), `domains`, `maxDurationSeconds`, `disableTimeouts`, `collection`, `saveToCollection` | AI web/KB search returning Agentic Digest (`brief`) or full report (`full`) and citations |
| `research_start` | `search` (`+ rag:write` if `saveToCollection`) | `query`, `mode`, `sources`, `maxDurationSeconds`, `disableTimeouts`, `saveToCollection`, `domains` | Start an async deep research job; returns `jobId` immediately |
| `research_status` | `search` | `jobId` | Poll durable status, plan progress, and subagent states for an async job |
| `research_result` | `search` | `jobId`, `format` (`brief\|full`), `responseFormat` | Fetch final Agentic Digest or full report, citations, and artifacts |
| `research_cancel` | `search` | `jobId`, `reason` | Cancel an active async research job and abort running subagents |
| `web_search` | `search` | `query`, `limit` (`1-30`), `page`, `categories`, `timeRange`, `rerank`, `summarize`, `domains` | Direct Google-style web search without synthesis, with optional brief summary |
| `web_fetch` | `scrape` | `urls` (`1-3`), `markdownMode` (`fit\|raw`), `bypassCache`, `query`, `includeLinks`, `includeMetadata` | Extract clean Markdown, query-focused excerpts, links, or metadata from 1–3 URLs |
| `rag_search` | `rag:read` | `query`, `collection`, `tags` | Hybrid vector + lexical + reranked Research KB search |
| `rag_store` | `rag:write` | `title`, `markdown`, `id`, `sourceUrl`, `tags`, `collection` | Upsert Markdown document into Research KB |
| `rag_ingest_url` | `rag:write`, `scrape` | `url`, `title`, `tags`, `collection`, `refreshIntervalHours` | Crawl and index URL with optional auto-refresh interval |
| `rag_list_collections` | `rag:read` | *(none)* | List accessible Research KB collections |
| `rag_get_document` | `rag:read` | `id` | Fetch full Research KB document by ID |
| `rag_delete_document` | `rag:write` | `id` | Delete Research KB document by ID |
| `rag_create_collection` | `rag:write` | `name`, `slug`, `description`, `visibility` (`private`/`group`/`shared`), `allowedGroups` | Create a Research KB collection with per-collection visibility/ACL |

### HTTP Error Codes
- `401` — Missing, invalid, revoked, or expired API key.
- `403` — Key lacks required scope for the requested tool.
- `429` — Per-key RPM rate limit exceeded (`Retry-After` header included).

---

## API Key Management

- **Settings → API Keys & MCP** (available to all authenticated users for personal keys; admins can manage all keys and mint `admin` scope).
- Tokens are hashed with SHA-256 at rest, cached briefly in Redis, and invalidated immediately upon revocation.
- Endpoints: `GET /api/keys`, `POST /api/keys`, `DELETE /api/keys/:id` (`?hard=true` to permanently delete).

---

## External MCP Client Mode

External Streamable HTTP MCP servers are managed across two API surfaces:
- **3-Tier User & Global Servers (`/api/mcp-servers`, `/api/mcp-servers/:id`, `/api/mcp-servers/test`):**
  - Supports three scopes: `global_required`, `global_optional`, and personal `user` servers (`scope: 'user'`, `ownerUserId`).
  - Authenticated users can list accessible global servers, manage their own personal servers, and toggle personal `defaultEnabled` preferences.
- **Admin Global Management (`/api/admin/mcp-servers`):**
  - Admins can register, update, and delete global servers (`global_required` / `global_optional`), configure `allowedTools` and `allowedGroups` RBAC filters, and set `tenantId` boundaries.
- Auth headers are encrypted at rest with AES-256-GCM.
- Enable **External MCP** in the chat sources menu (or pass `sources: ["mcp"]` to `/api/search`); failures degrade fail-open without blocking other sources.

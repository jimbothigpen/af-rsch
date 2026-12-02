# MCP Server & API Keys

## Stateless Streamable HTTP MCP Server

Endpoint: `POST https://search.example.com/api/mcp`  
Transport: Stateless Streamable HTTP (JSON-RPC, no sticky sessions required across replicas).  
Auth: `Authorization: Bearer af_rsch_live_<token>` or `X-API-Key: af_rsch_live_<token>`.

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

### Tools & Required Scopes

| Tool | Scope(s) | Purpose |
| :--- | :--- | :--- |
| `af_rsch_search` | `search` (`+ rag:write` if `saveToCollection`) | AI web/KB search returning answer and sources |
| `af_rsch_scrape` | `scrape` | Extract clean Markdown/PDF text from 1–3 URLs |
| `af_rsch_rag_search` | `rag:read` | Hybrid vector + lexical + reranked Research KB search |
| `af_rsch_rag_store` | `rag:write` | Upsert Markdown document into Research KB |
| `af_rsch_rag_ingest_url` | `rag:write`, `scrape` | Crawl and index URL with optional auto-refresh interval |
| `af_rsch_rag_list_collections` | `rag:read` | List accessible Research KB collections |
| `af_rsch_rag_get_document` | `rag:read` | Fetch full Research KB document by ID |
| `af_rsch_rag_delete_document` | `rag:write` | Delete Research KB document by ID |
| `af_rsch_list_models` | `search` | List active model roles and configured providers |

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

Admins can register external Streamable HTTP MCP servers in **Settings → External MCP** (`/api/admin/mcp-servers`).
- Auth headers are encrypted at rest with AES-256-GCM.
- Restrict access per server by tool allowlist and OIDC groups.
- Enable **External MCP** in the chat sources menu (or pass `sources: ["mcp"]` to `/api/search`); failures degrade fail-open without blocking other sources.

# MCP

Call `POST /api/mcp`.

Send `Authorization: Bearer <api-key>`.

Use `rsch_research_search`, `rsch_web_search`, and `rsch_web_fetch` for search and scraping.

Use `rsch_research_start`, `rsch_research_status`, `rsch_research_result`, and `rsch_research_cancel` for deep research.

Use `rsch_rag_search`, `rsch_rag_store`, `rsch_rag_ingest_url`, `rsch_rag_list_collections`, `rsch_rag_get_document`, `rsch_rag_delete_document`, and `rsch_rag_create_collection` for Research KB data.

Require `rsch:search:read` for research tools, `rsch_web_search`, and `rsch_web_fetch`.

Require `rsch:rag:read` for RAG reads.

Require `rsch:rag:write` for RAG writes. `rsch_rag_store` advertises `idempotentHint: false`.

Require `rsch:search:read` in addition for `rsch_rag_ingest_url`.

Use `format: "brief"` or `format: "full"` with `rsch_research_search` and `rsch_research_result`.

Scopes are enforced by core's MCP handler. Set `MCP_ENABLED=false` to refuse every call.

`rsch_rag_get_document` returns pages sized to fit the output budget (`MCP_MAX_OUTPUT_CHARS`); read the next page with the returned offset.

External MCP servers are called through core's guarded MCP client: private egress mode, URLs checked first, and tool schemas converted by core's shared converter.

Manage external MCP servers at `/api/mcp-servers`, `/api/mcp-servers/[id]`, and `/api/mcp-servers/test`, or in `/settings?section=mcp-servers` (`/api/admin/mcp-servers*` and `?section=external-mcp` are removed). An API key needs `rsch:search:read`, `rsch:config:write` or `rsch:admin` there; other keys get 403.

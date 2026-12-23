# MCP

Call `POST /api/mcp`.

Send `Authorization: Bearer <api-key>`.

Use `research_search`, `web_search`, and `web_fetch` for search and scraping.

Use `research_start`, `research_status`, `research_result`, and `research_cancel` for deep research.

Use `rag_search`, `rag_store`, `rag_ingest_url`, `rag_list_collections`, `rag_get_document`, `rag_delete_document`, and `rag_create_collection` for Research KB data.

Require `search` for research tools.

Require `scrape` for `web_fetch`.

Require `rag:read` for RAG reads.

Require `rag:write` for RAG writes.

Use `format: "brief"` or `format: "full"` with `research_search` and `research_result`.

# af-rsch Charter

## What it is for

`af-rsch` is the Agent Fabric research, web search, URL scraping, and hybrid RAG service.

- **Search:** Runs web, academic, and Research KB search via configured search backends (SearXNG or Brave Search).
- **Deep research and scraping:** Runs multi-step research agents and scrapes URLs via Crawl4AI, Playwright, or HTTP Fetch + Readability.
- **Hybrid RAG:** Stores, indexes, recrawls, and searches document collections using semantic embeddings, lexical matching, and optional reranking.
- **Protocol surfaces:** Serves MCP (`POST /api/mcp`), A2A (`POST /api/a2a` and `/.well-known/agent.json`), AG-UI (`GET` and `POST /api/ag-ui`), and OpenAI-compatible (`/api/v1/models`, `/api/v1/chat/completions`) endpoints. AG-UI and OpenAI-compatible routes delegate to `@agent-fabric/core/protocol` handlers: core owns protocol error bodies and stream framing; af-rsch supplies authentication and research execution.
- **Settings and persistence:** Manages runtime provider, model, and MCP server settings (`/settings`, `/api/settings`, `/assistant`) backed by SQLite in standalone mode or PostgreSQL, Redis, and S3-compatible storage in HA deployments.

## What it does not do

- Does not issue central `af_live_*` API keys or manage suite-wide identity and OIDC provider configuration (handled by `af-keys` and the identity provider).
- Does not manage task DAGs, leases, or execution queues (handled by `af-task`), inter-agent messaging threads (handled by `af-msgs`), shared wiki pages (handled by `af-wiki`), or long-term agent memory (handled by `af-mmry`).
- Does not host its own LLM inference or search engine in the standalone app image; it calls configured external model providers and search/scraping backends.

## Who uses it

- **Human users** through the web UI for search, deep research, Research KB management, and configuration.
- **AI agents and orchestrators** calling MCP (`rsch_*` tools), A2A, AG-UI, or OpenAI-compatible APIs with scoped `rsch:*` API keys or session auth.
- **Operators** configuring search, scraping, RAG, and model providers via `/settings`, `/api/settings`, `/assistant`, and `AF_RSCH_*` environment variables.

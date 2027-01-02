# Architecture

Run a Next.js App Router application.

Use SQLite for standalone deployments.

Use PostgreSQL, Redis, and S3-compatible storage for HA deployments. Redis must be set in the environment (`REDIS_URL` or `REDIS_SENTINELS`).

Run standard search from `src/lib/agents/search/`.

Run deep research from `src/lib/agents/deep/`.

Manage RAG data from `src/lib/rag/`.

Select search providers from `src/lib/search/providers/`.

Select scrapers from `src/lib/scraper.ts` and `src/lib/scraper/`.

Serve MCP from `src/app/api/mcp/` and `src/lib/mcp/`.

Authenticate through `src/lib/auth/`.

Persist state through `src/lib/db/`.

The database client, migrations, settings (`app_config`), audit rows (`audit_logs`), sessions, API key checks, OIDC, MCP handler and client, idempotency, rate limiter, lock, health and ready handlers come from `@agent-fabric/core`.

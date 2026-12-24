# Deployment

Build the primary image with `Dockerfile`.

Run the primary image as user `node` on port `3000`.

Set `AUTH_SESSION_SECRET` or `AUTH_SESSION_SECRET_FILE`.

Set `APP_ENCRYPTION_KEY` or `APP_ENCRYPTION_KEY_FILE`.

Configure OIDC, local administration, or loopback-only open development authentication.

Set `DB_BACKEND=postgres` for PostgreSQL.

Set `REDIS_BACKEND=sentinel` with `REDIS_SENTINELS` and `REDIS_MASTER_NAME` for Redis Sentinel.

Set `S3_ENABLED=true` and S3 settings for object storage.

Set `SEARXNG_API_URL` or `BRAVE_SEARCH_API_KEY` for web search.

Set `OPENAI_BASE_URL` and `OPENAI_API_KEY` for model access.

Set `RERANK_BUDGET_MS` (default `13000`) to bound one rerank step across all reranker targets.

Set `RERANK_MAX_DOCS` (default `16`) and `RERANK_MAX_DOC_CHARS` (default `450`) to size rerank requests.

Read `reranked: false` with `reason` `timeout`, `circuit_open` or `no_targets` in a search answer as an unranked order.

Probe `GET /api/health` for liveness.

Probe `GET /api/ready` for readiness.

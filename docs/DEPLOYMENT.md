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

Set `RERANK_MAX_DOCS` (default `12`) and `RERANK_MAX_DOC_CHARS` (default `450`) to size rerank requests.

`RERANK_MAX_DOCS` limits what is scored, not what is returned: unscored results follow the scored ones in their old order, up to the result limit. In page excerpts, unscored chunks only fill places the scored chunks leave free, with score `0`.

Measured under load, 5 queries, one call at a time, at 450 characters per document: 16 documents took a median 11.0 s and 9.4 s on two targets (maximum 11.2 s); 12 documents took a median 9.6 s and 5.9 s, with the same top 3 as 16 in 5 of 5 queries.

Read `reranked: false` with `reason` `timeout`, `failed`, `circuit_open` or `no_targets` in a search answer as an unranked order.

Probe `GET /api/health` for liveness.

Probe `GET /api/ready` for readiness.

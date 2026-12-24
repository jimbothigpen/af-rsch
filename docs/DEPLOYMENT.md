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

Set `RERANK_BUDGET_MS` (default `17000`) to bound one rerank step across all reranker targets.

Set `RERANK_MAX_DOCS` (default `16`) and `RERANK_MAX_DOC_CHARS` (default `450`) to size rerank requests.

`RERANK_MAX_DOCS` limits what is scored, not what is returned: unscored results follow the scored ones in their old order, up to the result limit. In page excerpts, unscored chunks only fill places the scored chunks leave free, with score `0`.

Median/maximum on a quiet server, 5 queries, 450 characters per document: target A took 7628/8308 ms for 16 documents and 5595/6014 ms for 12; target B took 10541/17162 ms for 16 documents and 8199/8536 ms for 12 (4 queries). One run had the same top 3 at 12 and 16 documents in 5 of 5 queries. A later check on 5 live web searches, inferred from result positions, found different top 3 in at least 2, so the default is 16 documents.

Read `reranked: false` with `reason` `timeout`, `failed`, `circuit_open` or `no_targets` in a search answer as an unranked order.

Probe `GET /api/health` for liveness.

Probe `GET /api/ready` for readiness.

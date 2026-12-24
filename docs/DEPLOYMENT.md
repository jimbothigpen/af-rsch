# Deployment

Build the primary image with `Dockerfile`.

Run the primary image as user `node` on port `3000`.

Pass `--build-arg GIT_COMMIT=<full sha>` to the image build so `/api/health` reports it as `revision`; without it `revision` is empty.

Set `AUTH_SESSION_SECRET` or `AUTH_SESSION_SECRET_FILE`.

Set `APP_ENCRYPTION_KEY` or `APP_ENCRYPTION_KEY_FILE`.

Configure OIDC, local administration, or loopback-only open development authentication.

Set `DB_BACKEND=postgres` for PostgreSQL.

Set `REDIS_BACKEND=sentinel` with `REDIS_SENTINELS` and `REDIS_MASTER_NAME` for Redis Sentinel.

Set `S3_ENABLED=true` and S3 settings for object storage.

Set `SEARXNG_API_URL` or `BRAVE_SEARCH_API_KEY` for web search.

Set `OPENAI_BASE_URL` and `OPENAI_API_KEY` for model access.

Set `AF_RSCH_ROLE_RERANKER` to the reranker model targets to enable reranking, unless the role is configured in the admin settings.

Set `RERANK_BUDGET_MS` (default `20000`) to bound one request to one reranker target, counted from the start of that request. A shorter `timeoutMs` on the target still applies.

Set `RERANK_TOTAL_MS` (default `45000`) to bound one rerank step for the caller, including the wait. A deployment that set `RERANK_BUDGET_MS` as the total must now set `RERANK_TOTAL_MS` for that.

Each target takes one rerank request at a time in each process; further calls wait in line. A call asks every free target at once, takes the first answer and aborts the others. This is per process: several replicas can each send one request to the same target.

A timeout cools a target for 5 s, doubling with each further timeout in a row up to 180 s; a success resets it. A connection error or a 5xx cools it for 180 s; `429` and `503` keep their short cooldown. An aborted request, or one cut by `RERANK_TOTAL_MS` before the target had its full limit, does not cool the target. A target that hangs while another answers is therefore not cooled.

Set `RERANK_MAX_DOCS` (default `16`) and `RERANK_MAX_DOC_CHARS` (default `450`) to size rerank requests.

`RERANK_MAX_DOCS` limits what is scored, not what is returned: unscored results follow the scored ones in their old order, up to the result limit. In page excerpts, unscored chunks only fill places the scored chunks leave free, with score `0`.

Median/maximum on a quiet server, 5 queries, 450 characters per document: target A took 7628/8308 ms for 16 documents and 5595/6014 ms for 12; target B took 10541/17162 ms for 16 documents and 8199/8536 ms for 12 (4 queries). One run had the same top 3 at 12 and 16 documents in 5 of 5 queries. A later check on 5 live web searches, inferred from result positions, found different top 3 in at least 2, so the default is 16 documents.

The default limits come from these timings: `20000` ms is above the slowest request (17162 ms), and `45000` ms lets 4 calls at once finish one after another at target B's median (42164 ms). Asking both free targets was chosen over one target at a time with the first capped at half the total, using stub targets that replay the median timings: with the first target hung, 3 searches in sequence took 10.5 s each instead of 30.6 s; with both healthy, 4 searches at once took median 19.1 s and maximum 30.5 s instead of 12.9 s and 21.1 s.

Read `reranked: false` with `reason` `timeout`, `failed`, `busy` (the total ran out, mostly waiting behind other calls), `circuit_open` or `no_targets` in a search answer as an unranked order.

Probe `GET /api/health` for liveness.

Probe `GET /api/ready` for readiness.

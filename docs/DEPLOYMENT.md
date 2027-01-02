# Deployment

Build the primary image with `Dockerfile`.

Run the primary image as user `node` on port `3000`.

Pass `--build-arg GIT_COMMIT=<full sha>` to the image build so `/api/health` reports it as `revision`; without it `revision` is empty.

Set `AUTH_SESSION_SECRET` or `AUTH_SESSION_SECRET_FILE`. Local and OIDC users share one server-side session system; set `AUTH_SESSION_MAX_AGE_SECONDS` (default `3600`) for the session lifetime.

The image keeps the program in `/app` with no `/data` volume or `DATA_DIR` set (`data/uploads` is created under `/app`). Single-replica production deployments support SQLite (`${DATA_DIR}/data/db.sqlite`, or `data/db.sqlite` under `/app`) and local blob storage (`${DATA_DIR}/data/blobs`), or PostgreSQL (`DATABASE_URL` / `DB_*`) and S3 (`S3_*`). Optionally mount persistent storage at `${DATA_DIR}/data` (or `/app/data`) to retain local files across container replacement. HA (`HA_MODE` or `REPLICAS` > 1) requires both PostgreSQL and Redis in the environment.

Set `APP_ENCRYPTION_KEY` or `APP_ENCRYPTION_KEY_FILE`.

Configure OIDC (`OIDC_*`), local administration (`LOCAL_ADMIN_*`), or loopback-only open development authentication (`AUTH_MODE=open-dev`). If no authentication is configured, the service still starts (logging an error naming `OIDC_*` / `LOCAL_ADMIN_*`) and refuses anonymous requests (401/403) without falling back to `open-dev`. The public `/login` page honors a same-origin `return_to` redirect after sign-in.

OIDC sign-in and token checks run through core. Group names match exactly; a user without a mapped group gets no role unless `OIDC_DEFAULT_ROLE` is set; `offline_access` is not requested; the public address comes from `PUBLIC_URL` only.

Local administration needs `LOCAL_ADMIN_USERNAME` and `LOCAL_ADMIN_PASSWORD_HASH` (or `_FILE`). **Breaking:** a set `LOCAL_ADMIN_PASSWORD` stops the start; replace it with the hash. Users in the database also count as a local user source, and API keys with `rsch:admin` can manage them via `/api/auth/local-users*`.

API keys (local and `af_live_*`) are checked by core's `authenticateApiKey`. `GET /api/keys` returns `{ items, nextCursor }`: 50 keys by default and at most 200 (`limit`), further pages with `cursor=<nextCursor>`, `q` searches name and prefix, and revoked and expired keys are left out unless `include=inactive`. An admin adds `all=true` for every key of the tenant. Local keys revoked or expired more than 7 days ago are deleted permanently (first a minute after start, then hourly), each with an `api_key.purge` audit entry; `af_live_` rows are never purged, and no table has a foreign key to `api_keys`, so no other data is deleted. Back up the database before upgrading. `POST /api/keys` returns `400` on wrongly typed fields. Set `AF_KEYS_URL` and `AF_KEYS_INTROSPECT_TOKEN` to check central keys at an af-keys service. Since core 0.4.22 the token must be the introspection credential af-keys has bound to `af-rsch` (`AF_KEYS_INTROSPECT_CREDENTIALS`), not the shared token; with the shared token, rights held only through a `*` service grant are lost. Set `MCP_ENABLED=false` to refuse all `POST /api/mcp` calls.

Set `DB_BACKEND=postgres` for PostgreSQL.

Set `DB_SSL` to `disable`, `require` or `verify-full` for PostgreSQL TLS; it wins over the stored `sslMode` and cannot be combined with `sslmode` parameters in the URLs. Set `DB_SSL_CA_FILE` to the CA file to verify against. An invalid value or unreadable CA file stops the start.

Database settings use core names: `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DB_POOL_MAX` and `DB_SSL` (the `DATABASE_*` names are no longer read). Set `S3_ENABLED` and the `S3_*` settings the same way. Set `GIT_COMMIT` and `BUILD_VERSION` for the revision and version.

Set `DATABASE_READ_URL` for a read replica; it serves reads only, writes always use the primary.

The database client, migrations (core's `runAdvisoryMigrations`, safe with parallel starts), settings and audit rows are all handled by `@agent-fabric/core`.

Runtime settings live in the `app_config` table as encrypted documents, one per top-level key, and are encrypted with `APP_ENCRYPTION_KEY`. A save is awaited; a failed write returns an error and leaves the running settings unchanged. On the first start of this version the old table is kept as `app_config_before_core` and the SQLite `data/config.json` as `data/config.json.before-core`.

Audit rows live in core's `audit_logs` table; `GET /api/audit` is admin-only and read-only (`PUT /api/audit` returns `405` `method_not_allowed`). `users`, `api_keys` and `user_sessions` are converted to core's form too. Old tables are kept as `audit_logs_before_core`, `users_before_core`, `api_keys_before_core` and `user_sessions_before_core`. The expired `rag_idempotency_keys` table is dropped; RAG note writes use core's SQL idempotency store. **Breaking:** rollback to an earlier version needs the `*_before_core` tables restored.

On the first start of this version `chats` gains an `owner_subject` column (SQLite and PostgreSQL), filled from `user_id`; a trigger on `users` clears it when a user row is deleted. Local sign-in users (environment administrator and database users) own chats through this column, because `user_id` cannot name them. **Breaking:** the previous release ignores `owner_subject`, and its chat ownership check runs only when `user_id` is set, so after a rollback any signed-in user who knows the chat id can post into a local user's chat.

PostgreSQL connection settings come from environment variables only (`DATABASE_URL`, `DATABASE_READ_URL`, `DB_*`). Other infrastructure settings (Redis and S3) are stored in the database with passwords encrypted with `APP_ENCRYPTION_KEY` (an existing `data/bootstrap.json` is imported once into the database on startup, ignoring any database settings). Redis settings are resolved by core's `resolveRedisConfig` from `REDIS_URL`, `REDIS_SENTINELS`, `REDIS_MASTER_NAME`, `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_SENTINEL_USERNAME`, `REDIS_SENTINEL_PASSWORD`, `REDIS_DB`, `REDIS_TLS` and `REDIS_KEY_PREFIX` (default `af_rsch:`); older Redis variable names are no longer read.

Set `REDIS_BACKEND=sentinel` with `REDIS_SENTINELS` and `REDIS_MASTER_NAME` for Redis Sentinel. `REDIS_SENTINELS` with no host counts as Redis not configured, and a high-availability topology then refuses to start.

**Breaking:** a high-availability deployment (`HA_MODE`, or `REPLICAS` above 1) must get its shared Redis from the environment: `REDIS_URL`, or `REDIS_SENTINELS` for Sentinel (each also as `_FILE`), without `REDIS_BACKEND=memory`. A Redis address held only in the saved settings does not count, and the service refuses to start with `HaTopologyError`. Saved settings that turn Redis off are refused too. Set the variables before you upgrade.

A `*_FILE` variable that cannot be read (missing, directory) stops the start; the entrypoint exits 1 naming the variable, and the inline value is not used instead.

Calls to operator-configured services (SearXNG, Crawl4AI, OIDC, local models) use core's private egress mode: loopback and private networks are allowed, link-local and cloud metadata addresses are always blocked.

Set `S3_ENABLED=true` and S3 settings for object storage.

Set `AF_RSCH_SEARXNG_API_URL` or `AF_RSCH_BRAVE_SEARCH_API_KEY` for web search.

Set `OPENAI_BASE_URL` and `OPENAI_API_KEY` for model access.

Set `AF_RSCH_ROLE_RERANKER` to the reranker model targets to enable reranking, unless the role is configured in the admin settings.

Model roles are the nine standard core roles (`agent`, `utility`, `embedding`, `reranker`, `decision`, `stt`, `tts`, `ocr`, `pii_guard`) plus this app's own roles (writers, `researcher`, `extractor`, deep planner/subagent/verifier, `audioUnderstanding`). Each takes targets from `AF_RSCH_ROLE_<NAME>` or the admin settings. The old `classifier` role is now `decision`, and `/api/admin/config-assistant` is removed.

Runtime settings are read and updated via `GET`/`PATCH /api/settings` (`/api/config` is removed; first-run setup is finished with `PATCH /api/settings`, key `setupComplete`). API keys with `rsch:config:write` or `rsch:admin` can access `/api/settings` (the `setupComplete` key), `/api/infra-settings`, `/api/infra-settings/test`, and `/api/scraping-settings*`, while `/api/oidc-tests` remains `rsch:admin`-only. The `/settings` UI uses core panels for `Providers` (`?section=providers`), `Models` (`?section=models`), and `MCP servers` (`?section=mcp-servers`, backed by `/api/mcp-servers*`; `/api/admin/mcp-servers*` and `?section=external-mcp` are removed).

The admin-only settings assistant is served at `/assistant` via `/api/assistant/*` (`chat`, `proposals/[id]/apply`, `proposals/[id]/reject`) and `/api/agents`, using the `agent` model role and `/api/settings` keys `agent.builtin.settings` and `agent.decisions.retentionDays`.

Set `AF_RSCH_RERANK_BUDGET_MS` (default `20000`) to bound one request to one reranker target, counted from the start of that request. A shorter `timeoutMs` on the target still applies.

Set `AF_RSCH_RERANK_TOTAL_MS` (default `45000`) to bound one rerank step for the caller, including the wait. A deployment that set `AF_RSCH_RERANK_BUDGET_MS` (previously `RERANK_BUDGET_MS`) as the total must now set `AF_RSCH_RERANK_TOTAL_MS` for that.

Each target takes one rerank request at a time in each process; further calls wait in line. A call asks every free target at once, takes the first answer and aborts the others. This is per process: several replicas can each send one request to the same target.

A timeout cools a target for 5 s, doubling with each further timeout in a row up to 180 s; a success resets it. A connection error or a 5xx cools it for 180 s; `429` and `503` keep their short cooldown. An aborted request, or one cut by `AF_RSCH_RERANK_TOTAL_MS` before the target had its full limit, does not cool the target. A target that hangs while another answers is therefore not cooled.

Set `AF_RSCH_RERANK_MAX_DOCS` (default `16`) and `AF_RSCH_RERANK_MAX_DOC_CHARS` (default `450`) to size rerank requests.

`AF_RSCH_RERANK_MAX_DOCS` limits what is scored, not what is returned: unscored results follow the scored ones in their old order, up to the result limit. In page excerpts, unscored chunks only fill places the scored chunks leave free, with score `0`.

Median/maximum on a quiet server, 5 queries, 450 characters per document: target A took 7628/8308 ms for 16 documents and 5595/6014 ms for 12; target B took 10541/17162 ms for 16 documents and 8199/8536 ms for 12 (4 queries). One run had the same top 3 at 12 and 16 documents in 5 of 5 queries. A later check on 5 live web searches, inferred from result positions, found different top 3 in at least 2, so the default is 16 documents.

The default limits come from these timings: `20000` ms is above the slowest request (17162 ms), and `45000` ms lets 4 calls at once finish one after another at target B's median (42164 ms). Asking both free targets was chosen over one target at a time with the first capped at half the total, using stub targets that replay the median timings: with the first target hung, 3 searches in sequence took 10.5 s each instead of 30.6 s; with both healthy, 4 searches at once took median 19.1 s and maximum 30.5 s instead of 12.9 s and 21.1 s.

Read `reranked: false` with `reason` `timeout`, `failed`, `busy` (the total ran out, mostly waiting behind other calls), `circuit_open` or `no_targets` in a search answer as an unranked order.

Probe `GET /api/health` for liveness. It answers core's health shape with `service`, `version` (from `BUILD_VERSION` or the package, via `resolveVersion`), `build` and `commit` (the revision).

Probe `GET /api/ready` for readiness. It answers core's ready shape. Critical checks `secrets`, `ha`, `database` and `migrations` answer 503 on failure; `redis`, `storage` and `searxng` are optional and only degrade the answer.

MCP tools are listed and called by their `rsch_` names only.

API errors answer `{ error, message }` with `Cache-Control: no-store`, and unknown `/api/*` routes return JSON `404` `{ error }`. This covers chat, search, voice, jobs, chats, uploads, documents and downloads; a refused job control action returns only that error, not `ok`/`delivery` fields. Streams use core's SSE framing and keepalive. `/api/openapi.json` lists every route once.

## MCP event subscription

af-rsch can subscribe to the events of one MCP server and ingest each changed URL into one collection. It is off by default and set only through the environment of the deployment.

| Setting | Value |
| --- | --- |
| `AF_RSCH_MCP_EVENTS_ENABLED` | `true` turns the subscription on |
| `AF_RSCH_MCP_EVENTS_URL` | MCP endpoint, `http` or `https`; internal addresses are allowed |
| `AF_RSCH_MCP_EVENTS_TOKEN` | Bearer token, if the server needs one (`_FILE` is accepted) |
| `AF_RSCH_MCP_EVENTS_EVENT` | Event name to subscribe to |
| `AF_RSCH_MCP_EVENTS_COLLECTION_ID` | Id or slug of an existing collection |
| `AF_RSCH_MCP_EVENTS_TENANT_ID` | Tenant that owns the collection (`default`) |

- Each event must carry the changed page as `data.url`. A URL not yet in the collection is added to it, so enable this only for a server you trust to choose its content.
- Pages are read with core's guarded fetch, without Crawl4AI or Playwright, so script-rendered pages may yield little text. Private, loopback and metadata addresses are refused, except hosts in `SCRAPER_ALLOWED_INTERNAL_HOSTS` on ports 80 and 443.
- A refused or unreadable URL is logged and skipped. Other failures leave the cursor in place and the event is delivered again.
- The cursor is kept in the database. An unreachable server is retried with backoff and does not stop startup or requests.
- Redis is not needed. With several replicas, Redis keeps two of them from ingesting the same URL at once.

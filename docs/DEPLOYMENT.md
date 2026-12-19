# `af-rsch` Operational Deployment Runbook (`af-rsch.example.com`)

> **Deployment Policy:** Standalone container service created in your container orchestrator (the commands below use Docker service syntax; adapt `--secret`, `--env`, and `--network` to your orchestrator's equivalents). Initial deployment runs with **1 replica** and is architected to scale cleanly (`HA_MODE=true`, `REPLICAS=N`).

Every dependency below is optional and generic. Substitute your own hostnames, ports, and credentials; nothing in this repository depends on a specific infrastructure vendor or topology.

---

## 1. One-Time Infrastructure Provisioning

### 1.1 DNS

Create a CNAME record for `af-rsch.example.com` pointing at your ingress host, then verify resolution from the host that runs the service:

```bash
dig +short af-rsch.example.com
```

### 1.2 PostgreSQL

On any node of your Postgres cluster that accepts DDL:

```sql
CREATE ROLE af_rsch LOGIN PASSWORD '<STRONG_PG_PASSWORD>';
CREATE DATABASE af_rsch OWNER af_rsch ENCODING 'UTF8';
\c af_rsch
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
```

- Verify connectivity through the endpoint your service will use (a single address, a load-balanced address, or a failover-aware service name):
  `psql "postgresql://af_rsch:<PASSWORD>@<postgres-host>:<postgres-port>/af_rsch?sslmode=require" -c "SELECT extname, extversion FROM pg_extension;"`

### 1.3 Redis (optional, with optional Sentinel)

Create a dedicated Redis ACL user `af_rsch` (scoped to key prefix `af_rsch:*` and pub/sub channels `af_rsch:*`) on every Redis node and reload ACLs (`ACL LOAD`):

```text
user af_rsch on ><STRONG_REDIS_PASSWORD> ~af_rsch:* &af_rsch:* +@all -@dangerous
```

- Standalone mode: point `REDIS_URL` (or `REDIS_URL_FILE`) at your Redis endpoint. `REDIS_BACKEND=standalone` is optional.
- Sentinel mode: point `REDIS_SENTINELS` at your Sentinel endpoints (comma-separated `host:port`, plain port 26379) and set `REDIS_MASTER_NAME` to your master name. `REDIS_BACKEND=sentinel` is optional and requires sentinel hosts. If your Sentinels require auth, set `REDIS_SENTINEL_USERNAME` + `REDIS_SENTINEL_PASSWORD_FILE`.
- Deprecated names, accepted for one release (canonical names win when both are set): `REDIS_SENTINEL_HOSTS` and `REDIS_SENTINEL_NODES` are read as `REDIS_SENTINELS`; `REDIS_SENTINEL_MASTER` and `REDIS_SENTINEL_MASTER_NAME` are read as `REDIS_MASTER_NAME`.
- Leaving Redis unconfigured (`REDIS_BACKEND=memory`, the default) is supported for single-replica deployments: the service uses an in-memory backend and reports `not_configured` for Redis on `/api/ready`. Multi-replica deployments (`HA_MODE=true` / `REPLICAS > 1`) require Redis: `REDIS_URL` or `REDIS_SENTINELS`.

### 1.4 S3-compatible object store

Create a dedicated user and a bucket `af-rsch` in your S3-compatible store (for example via the MinIO console, Ceph RGW, or your provider's admin API):

```bash
# Create a user with S3 access in your store's admin tooling; capture
# access_key and secret_key, then create bucket `af-rsch`.
```

- Endpoint: your S3-compatible endpoint, region as configured in your store, path-style addressing when the store requires it (`S3_FORCE_PATH_STYLE=true`).

### 1.5 OIDC provider

Register a confidential PKCE client in your OIDC provider's client configuration:

```yaml
- client_id: af-rsch
  client_name: Agent Fabric Research
  client_secret: '<PBKDF2_HASH_OF_OIDC_CLIENT_SECRET>'
  public: false
  authorization_policy: one_factor
  require_pkce: true
  pkce_challenge_method: S256
  redirect_uris:
    - https://af-rsch.example.com/api/auth/callback
  scopes:
    - openid
    - profile
    - groups
    - email
    - offline_access
  userinfo_signed_response_alg: none
  token_endpoint_auth_method: client_secret_basic
```

Reload or redeploy the provider after validating the configuration. Any OIDC provider that supports authorization code + PKCE and a groups claim works.

### 1.6 Container secrets

Create the secrets in your orchestrator's secret store (all are loaded via `*_FILE` env vars inside the container; the `*_FILE` paths resolve to the secret files mounted at `/run/secrets/...`):

```bash
# Create each secret in your orchestrator's secret store (Docker, Kubernetes, or
# a mounted file tree). Names must match the `--secret` flags and `*_FILE` paths
# used below.
printf '%s' '<PG_PASSWORD>'             | <create secret af_rsch_db_password -
printf '%s' '<REDIS_PASSWORD>'          | <create secret af_rsch_redis_password -
printf '%s' '<SENTINEL_PASSWORD>'       | <create secret af_rsch_redis_sentinel_password -
printf '%s' '<S3_ACCESS_KEY>'           | <create secret af_rsch_s3_access_key -
printf '%s' '<S3_SECRET_KEY>'           | <create secret af_rsch_s3_secret_key -
printf '%s' '<OIDC_CLIENT_SECRET>'      | <create secret af_rsch_oidc_client_secret -
printf '%s' '<OPENAI_API_KEY>'          | <create secret af_rsch_llm_api_key -
openssl rand -hex 32 | tr -d '\n'       | <create secret af_rsch_app_encryption_key -
openssl rand -hex 32 | tr -d '\n'       | <create secret af_rsch_auth_session_secret -
# Optional (if OTLP export requires auth):
printf '%s' '<OTLP_AUTH_HEADER>'        | <create secret af_rsch_otel_headers -
# Optional (if Crawl4AI API token required):
printf '%s' '<CRAWL4AI_API_TOKEN>'      | <create secret af_rsch_crawl4ai_token -
```

> **Production requirement:** When `NODE_ENV=production`, both `APP_ENCRYPTION_KEY[_FILE]` (min 16 chars / 64 hex) and `AUTH_SESSION_SECRET[_FILE]` are required.

---

## 2. Build & Push Lean App-Only Image

The primary `Dockerfile` builds a lean `node:26.14.0-slim` image with **no SearXNG and no Playwright/Chromium** (SearXNG and Crawl4AI are reached over the network when configured).

```bash
cd /path/to/af-rsch
TAG="1.12.2"
docker build -t <registry>/af-rsch:${TAG} -t <registry>/af-rsch:latest .
docker push <registry>/af-rsch:${TAG}
docker push <registry>/af-rsch:latest
```

---

## 3. Standalone Container Service Creation (`--replicas 1`)

Attach the service to whatever network your reverse proxy can reach, and route `af-rsch.example.com` to container port `3000`. TLS terminates at the reverse proxy; set `TRUST_PROXY=1` (or the hop count / CIDR expected by your proxy) so client IPs and `X-Forwarded-*` headers are respected.

```bash
sudo docker service create \
  --name af-rsch \
  --replicas 1 \
  --network <proxy-network> \
  --update-order start-first \
  --update-failure-action rollback \
  --health-cmd "wget -qO- http://127.0.0.1:3000/api/health || exit 1" \
  --health-interval 30s \
  --health-timeout 5s \
  --health-retries 3 \
  --secret af_rsch_db_password \
  --secret af_rsch_redis_password \
  --secret af_rsch_redis_sentinel_password \
  --secret af_rsch_s3_access_key \
  --secret af_rsch_s3_secret_key \
  --secret af_rsch_oidc_client_secret \
  --secret af_rsch_crawl4ai_token \
  --secret af_rsch_llm_api_key \
  --secret af_rsch_app_encryption_key \
  --secret af_rsch_auth_session_secret \
  --secret af_rsch_local_admin_password_hash \
  --env PUBLIC_URL=https://af-rsch.example.com \
  --env TRUST_PROXY=1 \
  --env UI_ENABLED=true \
  --env MCP_ENABLED=true \
  --env HA_MODE=false \
  --env REPLICAS=1 \
  --env APP_ENCRYPTION_KEY_FILE=/run/secrets/af_rsch_app_encryption_key \
  --env AUTH_SESSION_SECRET_FILE=/run/secrets/af_rsch_auth_session_secret \
  --env DB_BACKEND=postgres \
  --env DATABASE_HOST=<postgres-host> \
  --env DATABASE_PORT=<postgres-port> \
  --env DATABASE_NAME=af_rsch \
  --env DATABASE_USER=af_rsch \
  --env DATABASE_PASSWORD_FILE=/run/secrets/af_rsch_db_password \
  --env DATABASE_SSL_MODE=require \
  --env REDIS_BACKEND=sentinel \
  --env REDIS_SENTINELS=<sentinel-host-1>,<sentinel-host-2>,<sentinel-host-3> \
  --env REDIS_MASTER_NAME=<master-name> \
  --env REDIS_USERNAME=af_rsch \
  --env REDIS_PASSWORD_FILE=/run/secrets/af_rsch_redis_password \
  --env REDIS_SENTINEL_USERNAME=<sentinel-user> \
  --env REDIS_SENTINEL_PASSWORD_FILE=/run/secrets/af_rsch_redis_sentinel_password \
  --env S3_ENABLED=true \
  --env S3_ENDPOINT=<s3-endpoint> \
  --env S3_BUCKET=af-rsch \
  --env S3_REGION=<s3-region> \
  --env S3_FORCE_PATH_STYLE=true \
  --env S3_ACCESS_KEY_FILE=/run/secrets/af_rsch_s3_access_key \
  --env S3_SECRET_KEY_FILE=/run/secrets/af_rsch_s3_secret_key \
  --env OIDC_ENABLED=true \
  --env OIDC_ISSUER=<oidc-issuer-url> \
  --env OIDC_CLIENT_ID=af-rsch \
  --env OIDC_CLIENT_SECRET_FILE=/run/secrets/af_rsch_oidc_client_secret \
  --env OIDC_SCOPES="openid profile groups email offline_access" \
  --env OIDC_GROUPS_CLAIM=groups \
  --env OIDC_ROLE_MAPPING=<admin-group>:admin \
  --env OIDC_FIRST_USER_ADMIN=false \
  --env LOCAL_LOGIN_ENABLED=true \
  --env LOCAL_ADMIN_ENABLED=true \
  --env LOCAL_ADMIN_USERNAME=<break-glass-username> \
  --env LOCAL_ADMIN_PASSWORD_HASH_FILE=/run/secrets/af_rsch_local_admin_password_hash \
  --env SEARXNG_API_URL=<searxng-base-url> \
  --env SCRAPER_BACKEND=crawl4ai \
  --env CRAWL4AI_URL=<crawl4ai-base-url> \
  --env CRAWL4AI_API_TOKEN_FILE=/run/secrets/af_rsch_crawl4ai_token \
  --env OPENAI_BASE_URL=<openai-compatible-base-url>/v1 \
  --env OPENAI_API_KEY_FILE=/run/secrets/af_rsch_llm_api_key \
  --env AF_RSCH_ROLE_WRITER_QUALITY=<writer-quality-model> \
  --env AF_RSCH_ROLE_WRITER_BALANCED=<writer-balanced-model> \
  --env AF_RSCH_ROLE_WRITER_SPEED=<writer-fast-model> \
  --env AF_RSCH_ROLE_RESEARCHER=<researcher-model> \
  --env AF_RSCH_ROLE_EXTRACTOR=<extractor-model> \
  --env AF_RSCH_ROLE_CLASSIFIER=<classifier-model> \
  --env AF_RSCH_ROLE_UTILITY=<utility-model> \
  --env AF_RSCH_ROLE_DEEP_PLANNER=<deep-planner-model> \
  --env AF_RSCH_ROLE_DEEP_SUBAGENT=<deep-subagent-model> \
  --env AF_RSCH_ROLE_DEEP_VERIFIER=<deep-verifier-model> \
  --env AF_RSCH_ROLE_EMBEDDING=<embedding-model> \
  --env AF_RSCH_ROLE_RERANKER=<reranker-model> \
  --env AF_RSCH_ROLE_OCR=<ocr-model> \
  --env AF_RSCH_ROLE_STT=<stt-model> \
  --env AF_RSCH_ROLE_AUDIO=<audio-model> \
  --env AF_RSCH_ROLE_TTS=<tts-model> \
  --env AF_RSCH_ROLE_PII_GUARD=<pii-guard-model> \
  --env OTEL_ENABLED=true \
  --env OTEL_EXPORTER_OTLP_ENDPOINT=<otlp-endpoint> \
  <registry>/af-rsch:1.12.2
```

Generate the break-glass hash with `@agent-fabric/core/auth` (it must use the same scrypt params the runtime expects):

```bash
node -e "import('@agent-fabric/core/auth').then(async (m) => console.log(await m.hashPassword(process.argv[1])))" '<break-glass-password>' \
  | tr -d '\n' | <create secret af_rsch_local_admin_password_hash -
```

### Rolling Updates & Scaling

- **Rolling update:** `sudo docker service update --image <registry>/af-rsch:<NEW_TAG> af-rsch`
- **Scale out later:** Set `--env HA_MODE=true --env REPLICAS=3 --env INFRA_CONFIG_LOCKED=true` (requires `DB_BACKEND=postgres` and `REDIS_URL` or `REDIS_SENTINELS`), then `sudo docker service scale af-rsch=3`. Setting `INFRA_CONFIG_LOCKED=true` (or mounting a shared storage directory for `bootstrap.json`) prevents DB/Redis config drift across replicas.
- **API-only / headless mode:** Set `--env UI_ENABLED=false` to return `404 { error: 'ui_disabled' }` on UI routes while keeping `/api/*` and `/.well-known/*` active.

### Readiness

`/api/ready` answers `200` while the database is healthy, even when optional dependencies are degraded. Each check reports `ok`, `degraded`, `not_configured` (optional dependency not configured, e.g. in-memory Redis), or `error` (required dependency, answers `503`). Monitors should treat `degraded` and `not_configured` as healthy.

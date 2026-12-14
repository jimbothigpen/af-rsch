# Vane Operational Deployment Runbook (`af-rsch.example.com`)

> **Deployment Policy:** Standalone container service created in your container orchestrator (the commands below use Docker service syntax; adapt `--secret`, `--env`, and `--network` to your orchestrator's equivalents). Initial deployment runs with **1 replica** and is architected to scale cleanly (scale the service to N replicas).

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
CREATE ROLE vane LOGIN PASSWORD '<STRONG_PG_PASSWORD>';
CREATE DATABASE vane OWNER vane ENCODING 'UTF8';
\c vane
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
```

- Verify connectivity through the endpoint your service will use (a single address, a load-balanced address, or a failover-aware service name):
  `psql "postgresql://vane:<PASSWORD>@<postgres-host>:<postgres-port>/vane?sslmode=require" -c "SELECT extname, extversion FROM pg_extension;"`

### 1.3 Redis (optional, with optional Sentinel)

Create a dedicated Redis ACL user `vane` (scoped to key prefix `vane:*` and pub/sub channels `vane:*`) on every Redis node and reload ACLs (`ACL LOAD`):

```text
user vane on ><STRONG_REDIS_PASSWORD> ~vane:* &vane:* +@all -@dangerous
```

- Standalone mode: point `REDIS_URL` at your Redis endpoint.
- Sentinel mode: point `REDIS_SENTINEL_HOSTS` at your Sentinel endpoints and set `REDIS_SENTINEL_MASTER` to your master name. If your Sentinels require auth, set `REDIS_SENTINEL_USERNAME` + `REDIS_SENTINEL_PASSWORD_FILE`.
- Leaving Redis unconfigured is supported: the service falls back to an in-memory backend and reports `not_configured` for Redis on `/api/ready`.

### 1.4 S3-compatible object store

Create a dedicated user and a bucket `vane` in your S3-compatible store (for example via the MinIO console, or your provider's admin API):

```bash
# Create a user with S3 access in your store's admin tooling; capture
# access_key and secret_key, then create bucket `vane`.
```

- Endpoint: your S3-compatible endpoint, region as configured in your store, path-style addressing when the store requires it (`forcePathStyle: true`).

### 1.5 OIDC provider

Register a confidential PKCE client in your OIDC provider's client configuration:

```yaml
- client_id: vane
  client_name: Vane Search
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
printf '%s' '<PG_PASSWORD>'             | <create secret vane_db_password -
printf '%s' '<REDIS_PASSWORD>'          | <create secret vane_redis_password -
printf '%s' '<SENTINEL_PASSWORD>'       | <create secret vane_redis_sentinel_password -
printf '%s' '<S3_ACCESS_KEY>'           | <create secret vane_s3_access_key -
printf '%s' '<S3_SECRET_KEY>'           | <create secret vane_s3_secret_key -
printf '%s' '<OIDC_CLIENT_SECRET>'      | <create secret vane_oidc_client_secret -
printf '%s' '<LLM_GATEWAY_API_KEY>'     | <create secret af_rsch_llm_api_key -
openssl rand -hex 32 | tr -d '\n'       | <create secret vane_app_encryption_key -
# Optional (if Langfuse OTel export enabled):
printf '%s' '<LANGFUSE_OTLP_BASIC>'     | <create secret vane_otel_auth -
# Optional (if Crawl4AI API token required):
printf '%s' '<CRAWL4AI_API_TOKEN>'      | <create secret vane_crawl4ai_token -
```

---

## 2. Build & Push Lean App-Only Image

The primary `Dockerfile` builds a lean `node:26.14.0-slim` image with **no SearXNG and no Playwright/Chromium** (SearXNG and Crawl4AI are reached over the network when configured).

```bash
cd /path/to/af-rsch
TAG="0.1.0"
docker build -t <registry>/vane:${TAG} -t <registry>/vane:latest .
docker push <registry>/vane:${TAG}
docker push <registry>/vane:latest
```

---

## 3. Standalone Container Service Creation (`--replicas 1`)

Attach the service to whatever network your reverse proxy can reach, and route `af-rsch.example.com` to container port `3000`. TLS terminates at the reverse proxy; the labels/routes themselves are proxy-specific and are not prescribed here.

```bash
sudo docker service create \
  --name vane \
  --replicas 1 \
  --network <proxy-network> \
  --update-order start-first \
  --update-failure-action rollback \
  --health-cmd "wget -qO- http://localhost:3000/api/health || exit 1" \
  --health-interval 30s \
  --health-timeout 5s \
  --health-retries 3 \
  --secret vane_db_password \
  --secret vane_redis_password \
  --secret vane_redis_sentinel_password \
  --secret vane_s3_access_key \
  --secret vane_s3_secret_key \
  --secret vane_oidc_client_secret \
  --secret vane_crawl4ai_token \
  --secret af_rsch_llm_api_key \
  --secret vane_app_encryption_key \
  --env PUBLIC_URL=https://af-rsch.example.com \
  --env TRUST_PROXY=1 \
  --env APP_ENCRYPTION_KEY_FILE=/run/secrets/vane_app_encryption_key \
  --env DB_BACKEND=postgres \
  --env DATABASE_HOST=<postgres-host> \
  --env DATABASE_PORT=<postgres-port> \
  --env DATABASE_NAME=vane \
  --env DATABASE_USER=vane \
  --env DATABASE_PASSWORD_FILE=/run/secrets/vane_db_password \
  --env DATABASE_SSL_MODE=require \
  --env REDIS_BACKEND=sentinel \
  --env REDIS_SENTINEL_HOSTS=<sentinel-host-1>,<sentinel-host-2>,<sentinel-host-3> \
  --env REDIS_SENTINEL_MASTER=<master-name> \
  --env REDIS_USERNAME=vane \
  --env REDIS_PASSWORD_FILE=/run/secrets/vane_redis_password \
  --env REDIS_SENTINEL_USERNAME=<sentinel-user> \
  --env REDIS_SENTINEL_PASSWORD_FILE=/run/secrets/vane_redis_sentinel_password \
  --env S3_ENABLED=true \
  --env S3_ENDPOINT=<s3-endpoint> \
  --env S3_BUCKET=vane \
  --env S3_REGION=<s3-region> \
  --env S3_FORCE_PATH_STYLE=true \
  --env S3_ACCESS_KEY_FILE=/run/secrets/vane_s3_access_key \
  --env S3_SECRET_KEY_FILE=/run/secrets/vane_s3_secret_key \
  --env OIDC_ENABLED=true \
  --env OIDC_ISSUER=<oidc-issuer-url> \
  --env OIDC_CLIENT_ID=vane \
  --env OIDC_CLIENT_SECRET_FILE=/run/secrets/vane_oidc_client_secret \
  --env OIDC_SCOPES="openid profile groups email offline_access" \
  --env OIDC_GROUPS_CLAIM=groups \
  --env OIDC_ROLE_MAPPING=<admin-group>:admin \
  --env LOCAL_ADMIN_USERNAME=<break-glass-username> \
  --env LOCAL_ADMIN_PASSWORD_HASH_FILE=/run/secrets/vane_local_admin_password_hash \
  --env SEARXNG_API_URL=<searxng-base-url> \
  --env SCRAPER_BACKEND=crawl4ai \
  --env CRAWL4AI_URL=<crawl4ai-base-url> \
  --env CRAWL4AI_API_TOKEN_FILE=/run/secrets/vane_crawl4ai_token \
  --env OPENAI_BASE_URL=<llm-gateway-base-url>/v1 \
  --env OPENAI_API_KEY_FILE=/run/secrets/af_rsch_llm_api_key \
  --env VANE_ROLE_WRITER_QUALITY=large-local \
  --env VANE_ROLE_WRITER_BALANCED=medium-local \
  --env VANE_ROLE_WRITER_SPEED=small-local \
  --env VANE_ROLE_RESEARCHER=medium-local \
  --env VANE_ROLE_EXTRACTOR=small-local \
  --env VANE_ROLE_CLASSIFIER=decision-local \
  --env VANE_ROLE_UTILITY=tiny-local \
  --env VANE_ROLE_EMBEDDING=embedding-local \
  --env VANE_ROLE_RERANKER=reranker-local \
  --env VANE_ROLE_OCR=ocr-local \
  --env VANE_ROLE_STT=stt-local \
  --env VANE_ROLE_AUDIO=lfm3-audio-2b \
  --env VANE_ROLE_TTS=tts-local \
  --env VANE_ROLE_PII_GUARD=pii-tracer-local \
  --env OTEL_ENABLED=true \
  --env OTEL_EXPORTER_OTLP_ENDPOINT=<otlp-endpoint> \
  <registry>/vane:0.1.0
```

Generate the break-glass hash with the service itself (it must use the same scrypt params the runtime expects):

```bash
node -e "import('@agent-fabric/core/auth').then(async (m) => console.log(await m.hashPassword(process.argv[1])))" '<break-glass-password>' \
  | tr -d '\n' | <create secret vane_local_admin_password_hash -
```

### Rolling Updates & Scaling

- **Rolling update:** `sudo docker service update --image <registry>/vane:<NEW_TAG> vane`
- **Scale out later:** `sudo docker service scale vane=3` (once scaling >1, set `--env INFRA_CONFIG_LOCKED=true` or mount a shared storage directory for `bootstrap.json` to prevent DB/Redis config drift).

### Readiness

`/api/ready` answers `200` while the database is healthy, even when optional dependencies are degraded. Each check reports `ok`, `degraded`, `not_configured` (optional dependency not configured, e.g. in-memory Redis), or `error` (required dependency, answers `503`). Monitors should treat `degraded` and `not_configured` as healthy.

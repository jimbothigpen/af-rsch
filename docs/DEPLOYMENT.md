# Vane Operational Deployment Runbook (`af-rsch.example.com`)

> **Deployment Policy:** Standalone Docker Swarm services only (`docker service create` / `docker service update`). **No** Docker Compose and **no** Docker Stacks. Initial deployment runs with **`--replicas 1`** and is architected to scale cleanly via `docker service scale vane=N`.

---

## 1. One-Time Infrastructure Provisioning

### 1.1 DNS (`dns-primary` & `dns-secondary`, SSH port `2229`, user `<admin-user>`)
Create CNAME record matching existing AI Swarm services (`llm-gateway`, `crawl4ai`, `searx`):
- `af-rsch.example.com.` -> `CNAME swarm-ingress.example.com.` (`192.0.2.10`, `.11`, `.12`)
- Verify resolution from `swarm-manager`: `dig +short af-rsch.example.com`

### 1.2 PostgreSQL Patroni (`postgres-primary.example.com:22`)
On the Patroni leader (`postgres-primary` or current leader via `sudo patronictl -c /etc/patroni/config.yml list`):
```sql
CREATE ROLE vane LOGIN PASSWORD '<STRONG_PG_PASSWORD>';
CREATE DATABASE vane OWNER vane ENCODING 'UTF8';
\c vane
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
```
- Verify connectivity via HAProxy VIP:
  `psql "postgresql://vane:<PASSWORD>@postgres.example.com:5000/vane?sslmode=require" -c "SELECT extname, extversion FROM pg_extension;"`

### 1.3 Redis Sentinel ACL (`redis-0`, `redis-1`, `redis-2`, port `2229`)
Create a dedicated Redis ACL user `vane` (scoped to key prefix `vane:*` and pub/sub channels `vane:*`) in `/etc/redis/users.acl` on all three Redis nodes and reload ACLs (`ACL LOAD`):
```text
user vane on ><STRONG_REDIS_PASSWORD> ~vane:* &vane:* +@all -@dangerous
```
- Sentinel auth uses existing `sentinel-user` user (or dedicated sentinel user) + secret.

### 1.4 S3-compatible S3 (`s3-host.example.com`, SSH port `22`)
Create a dedicated RGW user and bucket `vane` via `radosgw-admin`:
```bash
sudo radosgw-admin user create --uid="vane" --display-name="Vane Search & RAG"
# Capture access_key and secret_key from output, then create bucket `vane`
```
- Endpoint: `http://s3.example.com:7480`, region `us-east-1`, path-style (`forcePathStyle: true`).

### 1.5 Authelia OIDC Client (`auth-host.example.com:22`)
Add client entry to `/path/to/authelia/configuration.yml` under `identity_providers.oidc.clients`:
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
Restart/redeploy `auth` service on main Swarm after validating YAML.

### 1.6 Docker Swarm Secrets (`swarm-manager.example.com`, AI Swarm manager)
Create secrets (all loaded via `*_FILE` env vars inside the container):
```bash
printf '%s' '<PG_PASSWORD>'            | sudo docker secret create vane_db_password -
printf '%s' '<REDIS_PASSWORD>'         | sudo docker secret create vane_redis_password -
printf '%s' '<SENTINEL_PASSWORD>'      | sudo docker secret create vane_redis_sentinel_password -
printf '%s' '<S3_ACCESS_KEY>'          | sudo docker secret create vane_s3_access_key -
printf '%s' '<S3_SECRET_KEY>'          | sudo docker secret create vane_s3_secret_key -
printf '%s' '<OIDC_CLIENT_SECRET>'     | sudo docker secret create vane_oidc_client_secret -
printf '%s' '<LLM_GATEWAY_API_KEY>'      | sudo docker secret create af_rsch_llm_api_key -
openssl rand -hex 32                   | tr -d '\n' | sudo docker secret create vane_app_encryption_key -
# Optional (if Langfuse OTel export enabled):
printf '%s' '<LANGFUSE_OTLP_BASIC>'    | sudo docker secret create vane_otel_auth -
# Optional (if Crawl4AI API token required):
printf '%s' '<CRAWL4AI_API_TOKEN>'     | sudo docker secret create vane_crawl4ai_token -
```

---

## 2. Build & Push Lean App-Only Image

The fork's primary `Dockerfile` builds a lean `node:24-slim` image with **no SearXNG and no Playwright/Chromium** (targeting `https://searx.example.com` and `https://crawl4ai.example.com`).

```bash
cd /path/to/af-rsch
TAG="0.1.0"
docker build -t 127.0.0.1:5000/vane:${TAG} -t 127.0.0.1:5000/vane:latest .
docker push 127.0.0.1:5000/vane:${TAG}
docker push 127.0.0.1:5000/vane:latest
```

---

## 3. Standalone Docker Swarm Service Creation (`--replicas 1`)

Uses your AI Swarm's exact 10 Traefik labels on `traefik-overlay` + `ai` overlay networks:

```bash
sudo docker service create \
  --name vane \
  --replicas 1 \
  --network traefik-overlay \
  --network ai \
  --update-order start-first \
  --update-failure-action rollback \
  --health-cmd "wget -qO- http://127.0.0.1:3000/api/health || exit 1" \
  --health-interval 30s \
  --health-timeout 5s \
  --health-retries 3 \
  --label "traefik.constraint-label=traefik-public" \
  --label "traefik.enable=true" \
  --label "traefik.http.routers.vane-http.entrypoints=http" \
  --label "traefik.http.routers.vane-http.middlewares=https-redirect" \
  --label 'traefik.http.routers.vane-http.rule=Host(`af-rsch.example.com`)' \
  --label "traefik.http.routers.vane-https.entrypoints=https" \
  --label 'traefik.http.routers.vane-https.rule=Host(`af-rsch.example.com`)' \
  --label "traefik.http.routers.vane-https.tls=true" \
  --label "traefik.http.services.vane.loadbalancer.server.port=3000" \
  --label "traefik.swarm.network=traefik-overlay" \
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
  --env APP_ENCRYPTION_KEY_FILE=/run/secrets/vane_app_encryption_key \
  --env DB_BACKEND=postgres \
  --env DATABASE_HOST=postgres.example.com \
  --env DATABASE_PORT=5000 \
  --env DATABASE_NAME=vane \
  --env DATABASE_USER=vane \
  --env DATABASE_PASSWORD_FILE=/run/secrets/vane_db_password \
  --env DATABASE_SSL_MODE=require \
  --env REDIS_BACKEND=sentinel \
  --env REDIS_SENTINEL_HOSTS=redis-0.example.com:26379,redis-1.example.com:26379,redis-2.example.com:26379 \
  --env REDIS_SENTINEL_MASTER=mymaster \
  --env REDIS_USERNAME=vane \
  --env REDIS_PASSWORD_FILE=/run/secrets/vane_redis_password \
  --env REDIS_SENTINEL_USERNAME=sentinel-user \
  --env REDIS_SENTINEL_PASSWORD_FILE=/run/secrets/vane_redis_sentinel_password \
  --env S3_ENABLED=true \
  --env S3_ENDPOINT=http://s3.example.com:7480 \
  --env S3_BUCKET=vane \
  --env S3_REGION=us-east-1 \
  --env S3_FORCE_PATH_STYLE=true \
  --env S3_ACCESS_KEY_FILE=/run/secrets/vane_s3_access_key \
  --env S3_SECRET_KEY_FILE=/run/secrets/vane_s3_secret_key \
  --env OIDC_ENABLED=true \
  --env OIDC_ISSUER=https://auth.example.com \
  --env OIDC_CLIENT_ID=vane \
  --env OIDC_CLIENT_SECRET_FILE=/run/secrets/vane_oidc_client_secret \
  --env OIDC_SCOPES="openid profile groups email offline_access" \
  --env OIDC_GROUPS_CLAIM=groups \
  --env OIDC_ROLE_MAPPING=ai:admin \
  --env SEARXNG_API_URL=https://searx.example.com \
  --env SCRAPER_BACKEND=crawl4ai \
  --env CRAWL4AI_URL=https://crawl4ai.example.com \
  --env CRAWL4AI_API_TOKEN_FILE=/run/secrets/vane_crawl4ai_token \
  --env OPENAI_BASE_URL=https://llm-gateway.example.com/v1 \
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
  --env OTEL_EXPORTER_OTLP_ENDPOINT=https://otel.example.com/api/public/otel \
  registry.example.com/vane:0.1.0
```

### Rolling Updates & Scaling
- **Rolling update:** `sudo docker service update --image registry.example.com/vane:<NEW_TAG> vane`
- **Scale out later:** `sudo docker service scale vane=3` (once scaling >1, set `--env INFRA_CONFIG_LOCKED=true` or mount a shared shared storage directory for `bootstrap.json` to prevent DB/Redis config drift).

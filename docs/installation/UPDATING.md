# Updating & Deployment Guide

## Lean Docker Image (Recommended)

The primary `Dockerfile` builds a lean app-only `node:26.14.0-slim` image without bundled SearXNG or Chromium.

```bash
git pull origin master
docker build -t registry.example.com/af-rsch:1.12.2 -t registry.example.com/af-rsch:latest .
docker push registry.example.com/af-rsch:1.12.2
docker push registry.example.com/af-rsch:latest
```

### Quick Start with `compose.yaml`

The repository ships a hardened root `compose.yaml` (non-root, `cap_drop: [ALL]`, `read_only: true`, `/tmp` tmpfs) and `.env.example`:

```bash
cp .env.example .env
# Populate AUTH_SESSION_SECRET, APP_ENCRYPTION_KEY (min 16 chars / 64 hex),
# LOCAL_ADMIN_USERNAME / LOCAL_ADMIN_PASSWORD_HASH (or OIDC_*), and model/search settings.
docker compose up -d --build
```

### Standalone Docker Run

```bash
docker run -d \
  --name af-rsch \
  -p 3000:3000 \
  -v af-rsch-data:/home/af-rsch/data \
  -v af-rsch-uploads:/home/af-rsch/uploads \
  -e AUTH_SESSION_SECRET=replace-with-64-char-hex-secret \
  -e APP_ENCRYPTION_KEY=replace-with-64-char-hex-key \
  -e LOCAL_ADMIN_USERNAME=admin \
  -e LOCAL_ADMIN_PASSWORD_HASH='<scrypt-hash-from-core-auth>' \
  -e SEARXNG_API_URL=https://searx.example.com \
  -e SCRAPER_BACKEND=crawl4ai \
  -e CRAWL4AI_URL=https://crawl4ai.example.com \
  -e OPENAI_BASE_URL=https://llm.example.com/v1 \
  -e OPENAI_API_KEY=your-key \
  registry.example.com/af-rsch:latest
```

> **Auth Bootstrap:** In production (`NODE_ENV=production`), `AUTH_SESSION_SECRET` and `APP_ENCRYPTION_KEY` are required, and at least one authentication source must be configured (`OIDC_ENABLED=true`, `LOCAL_ADMIN_*` / `local_users`, or an explicit loopback-only `AUTH_MODE=open-dev`). Generate a `LOCAL_ADMIN_PASSWORD_HASH` with:
> `node -e "import('@agent-fabric/core/auth').then(async (m) => console.log(await m.hashPassword(process.argv[1])))" '<password>'`

### Standalone Docker Swarm Service

Use `docker service create` (and `docker service update --image ...` for rolling upgrades) with `*_FILE` Docker secrets:

```bash
docker service create \
  --name af-rsch \
  --replicas 1 \
  --update-order start-first \
  --update-failure-action rollback \
  --health-cmd "wget -qO- http://127.0.0.1:3000/api/health || exit 1" \
  --env AUTH_SESSION_SECRET_FILE=/run/secrets/af_rsch_auth_session_secret \
  --env APP_ENCRYPTION_KEY_FILE=/run/secrets/af_rsch_app_encryption_key \
  --env DB_BACKEND=postgres \
  --env DATABASE_HOST=postgres.example.com \
  --env DATABASE_PORT=5432 \
  --env DATABASE_NAME=af_rsch \
  --env DATABASE_USER=af_rsch \
  --env DATABASE_PASSWORD_FILE=/run/secrets/af_rsch_db_password \
  --env REDIS_BACKEND=sentinel \
  --env REDIS_SENTINEL_HOSTS=redis0.example.com:26379,redis1.example.com:26379,redis2.example.com:26379 \
  --env REDIS_SENTINEL_MASTER=mymaster \
  --env S3_ENABLED=true \
  --env S3_ENDPOINT=https://s3.example.com \
  --env S3_BUCKET=af-rsch \
  --env S3_FORCE_PATH_STYLE=true \
  --env OIDC_ENABLED=true \
  --env OIDC_ISSUER=https://auth.example.com \
  --env OIDC_CLIENT_ID=af-rsch \
  --env OIDC_CLIENT_SECRET_FILE=/run/secrets/af_rsch_oidc_client_secret \
  --env SEARXNG_API_URL=https://searx.example.com \
  --env SCRAPER_BACKEND=crawl4ai \
  --env CRAWL4AI_URL=https://crawl4ai.example.com \
  registry.example.com/af-rsch:1.12.2
```

## All-In-One Image (Bundled SearXNG + Chromium)

```bash
docker build -f Dockerfile.full -t af-rsch:full .
docker run -d -p 3000:3000 -p 8080:8080 -v af-rsch-data:/home/af-rsch/data af-rsch:full
```

## Non-Docker Installation

```bash
git pull origin master
npm ci
npm run build
npm start
```

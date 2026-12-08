# Updating & Deployment Guide

## Lean Docker Image (Recommended)

The primary `Dockerfile` builds a lean app-only `node:26-slim` image without bundled SearXNG or Chromium.

```bash
git pull origin master
docker build -t registry.example.com/af_rsch:0.1.0 .
docker push registry.example.com/af_rsch:0.1.0
```

### Standalone Docker Run
```bash
docker run -d \
  --name af-rsch \
  -p 3000:3000 \
  -v af-rsch-data:/home/af-rsch/data \
  -e SEARXNG_API_URL=https://searx.example.com \
  -e SCRAPER_BACKEND=crawl4ai \
  -e CRAWL4AI_URL=https://crawl4ai.example.com \
  -e OPENAI_BASE_URL=https://llm.example.com/v1 \
  -e OPENAI_API_KEY=your-key \
  registry.example.com/af_rsch:0.1.0
```

### Standalone Docker Swarm Service
Use `docker service create` (and `docker service update --image ...` for rolling upgrades) with `*_FILE` Docker secrets:

```bash
docker service create \
  --name af-rsch \
  --replicas 1 \
  --update-order start-first \
  --update-failure-action rollback \
  --health-cmd "wget -qO- http://127.0.0.1:3000/api/health || exit 1" \
  --env DB_BACKEND=postgres \
  --env DATABASE_HOST=postgres.example.com \
  --env DATABASE_PORT=5432 \
  --env DATABASE_NAME=af-rsch \
  --env DATABASE_USER=af-rsch \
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
  registry.example.com/af_rsch:0.1.0
```

## All-In-One Image (Bundled SearXNG + Chromium)
```bash
docker build -f Dockerfile.full -t af_rsch:full .
docker run -d -p 3000:3000 -p 8080:8080 -v af-rsch-data:/home/af-rsch/data af_rsch:full
```

## Non-Docker Installation
```bash
git pull origin master
yarn install --frozen-lockfile
yarn build
yarn start
```

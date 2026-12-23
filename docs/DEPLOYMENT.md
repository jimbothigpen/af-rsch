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

Probe `GET /api/health` for liveness.

Probe `GET /api/ready` for readiness.

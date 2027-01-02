# Updating

Fetch the required repository revision.

Run `npm ci`.

Run `npm test`.

Run `npm run build`.

Build the primary image with `Dockerfile`.

Deploy the image through the approved deployment workflow.

Probe `GET /api/health`.

Probe `GET /api/ready`.

## Updating to 0.4.28

**Breaking** for high availability (`HA_MODE`, or `REPLICAS` above 1): set the shared Redis in the environment before you upgrade (`REDIS_URL`, or `REDIS_SENTINELS`, each also as `_FILE`). Redis saved only in the settings no longer counts, and the service does not start. See [deployment](../DEPLOYMENT.md).

**Breaking** for API clients: an API key needs `rsch:data:read` for `/api/v1/*`, `POST /api/ag-ui` and the A2A `assistant` skill. A key without it gets `403`, also when it has `rsch:research:run`. The `af-rsch-*` models and research need `rsch:research:run` as well. Grant the rights to existing keys when you upgrade. See [search](../API/SEARCH.md).

## Updating to 0.4.6

Back up the database before the first start. The start converts `app_config` and `audit_logs` to core's tables and keeps the old ones as `app_config_before_core` and `audit_logs_before_core` (SQLite `data/config.json` becomes `data/config.json.before-core`). This is **breaking** for rollback.

Check that every `*_FILE` secret is readable; an unreadable one stops the start.

Set `DB_SSL` and `DB_SSL_CA_FILE` if the database needs TLS settings, and replace old Redis variable names with the current ones listed in [deployment](../DEPLOYMENT.md).

`GET /api/ready` now includes a `migrations` check.

Use the core `DB_*` database variables, `AUTH_SESSION_MAX_AGE_SECONDS` for session lifetime, and `GIT_COMMIT`, `BUILD_VERSION`, and `REDIS_SENTINELS` as listed in [deployment](../DEPLOYMENT.md). Replace `LOCAL_ADMIN_PASSWORD` with `LOCAL_ADMIN_PASSWORD_HASH`; the start refuses the clear password.

Everyone signs in again: sessions are converted to core's form and the old table is kept as `user_sessions_before_core`. `users`, `api_keys` and `audit_logs` are converted the same way with `*_before_core` backups.

The image uses `/app` with no `/data` volume or `DATA_DIR`; custom bind mounts are not needed (see [deployment](../DEPLOYMENT.md)).

Central API keys need `AF_KEYS_URL` and `AF_KEYS_INTROSPECT_TOKEN`.


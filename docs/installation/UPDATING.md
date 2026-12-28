# Updating

Fetch the required repository revision.

Run `npm ci`.

Run `npm test`.

Run `npm run build`.

Build the primary image with `Dockerfile`.

Deploy the image through the approved deployment workflow.

Probe `GET /api/health`.

Probe `GET /api/ready`.

## Updating to 0.4.6

Back up the database before the first start. The start converts `app_config` and `audit_logs` to core's tables and keeps the old ones as `app_config_before_core` and `audit_logs_before_core` (SQLite `data/config.json` becomes `data/config.json.before-core`). This is **breaking** for rollback.

Check that every `*_FILE` secret is readable; an unreadable one stops the start.

Set `DB_SSL` and `DB_SSL_CA_FILE` if the database needs TLS settings, and replace old Redis variable names with the current ones listed in [deployment](../DEPLOYMENT.md).

`GET /api/ready` now includes a `migrations` check.

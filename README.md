# af-rsch

Run web, academic, and Research KB search.

Run deep research and URL scraping.

Serve MCP at `POST /api/mcp`.

Serve A2A at `POST /api/a2a`.

Serve AG-UI at `GET` and `POST /api/ag-ui`.

Serve OpenAI-compatible APIs under `/api/v1`.

## Install

Run `npm ci`.

Copy `.env.example` to `.env`.

Set production secrets through environment variables or `*_FILE` variables. An unreadable `*_FILE` stops the start.

Settings, audit rows and passwords in `data/bootstrap.json` are encrypted with `APP_ENCRYPTION_KEY`. Database TLS uses `DB_SSL` and `DB_SSL_CA_FILE`; `DATABASE_READ_URL` adds a read replica. Local admin needs `LOCAL_ADMIN_PASSWORD_HASH`; sessions last `AUTH_SESSION_MAX_AGE_SECONDS`; `AF_KEYS_URL` and `AF_KEYS_INTROSPECT_TOKEN` check central API keys; `MCP_ENABLED=false` turns MCP off. Database and Redis use core names (`DB_*`, `REDIS_*`, `S3_*`). The image uses `/app` and `/data` (`DATA_DIR`). See [deployment](docs/DEPLOYMENT.md).

Run `npm run dev`.

## Verify

Run `npm run typecheck`.

Run `npm run lint`.

Run `npm test`.

Run `npm run build`.

## Documentation

Read [architecture](docs/ARCHITECTURE.md).

Read [deployment](docs/DEPLOYMENT.md).

Read [search API](docs/API/SEARCH.md).

Read [MCP](docs/MCP.md).

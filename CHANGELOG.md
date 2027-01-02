# Changelog
- `f0cf2c0a`: Agent model roles now expose resolveReranker alongside getSlot and resolveRole for all standard model roles (agent, utility, embedding, reranker, decision, stt, tts, ocr, pii_guard), and /api/model-roles routes hydrate saved providers and role bindings from the database with reranking enabled.
- Agent model roles now expose `resolveReranker` alongside `getSlot` and `resolveRole` for all standard model roles (`agent`, `utility`, `embedding`, `reranker`, `decision`, `stt`, `tts`, `ocr`, `pii_guard`), and `/api/model-roles` routes hydrate saved providers and role bindings from the database with reranking enabled.
- `1bddd021`: Single-replica production deployments now start and pass `/api/ready` with SQLite and local blobs when PostgreSQL, Redis, S3, or models are unset (removing `assertProductionDatabase()` and `AF_TEST_ALLOW_LOCAL_STATE`), and tolerate unconfigured auth at boot by logging an `OIDC_*`/`LOCAL_ADMIN_*` error while refusing anonymous requests (401/403).
- `f91ce231`: Upgraded to @agent-fabric 0.4.28. **Breaking:** an HA deployment (HA_MODE or REPLICAS>1) must set REDIS_URL or REDIS_SENTINELS in the environment (Redis saved only in settings no longer counts); production no longer refuses to start without DATABASE_URL; provider updates keep stored keys (send null to clear; a new address needs the key again); the assistant uses the pii_guard model when one is set.
- `91407602`: Verified RschSettings.tsx own-section constraints with pinning tests and removed duplicate rate-limiter line from CHANGELOG.md.
- `bd1f8aa7`: In-memory rate limiting (when Redis is not configured) now uses @agent-fabric/core/auth RateLimiter, removing the in-memory-rate-limiter noPlace entry from af-verify.json (while secret-token stays in noPlace because the service does not sign or verify HMAC tokens).
- `5ba61ebe`: HA startup now checks topology after loading database-stored Redis settings; documentation and changelog updated.
- `84557981`: Knowledge-base embeddings are requested through core's AI client (`@agent-fabric/core/ai` `createAiClient`); role bindings and target fallback are unchanged, and a failed request is no longer retried on the same target by the SDK.
- `6760375b`: A research job's owner can download its `brief.json` (agent brief and run record) at `GET /api/jobs/{id}/run-files/brief.json`; other users, admins and tenants cannot, and jobs created earlier have none.
- `aa92df39`: Administrators can opt in (`AF_RSCH_MCP_EVENTS_ENABLED`, off by default) to subscribe to one MCP server's events, so each changed URL is ingested again into a chosen collection.
- `13e77ce7`: Failed suggestion generation logs one sanitized error while callers retain unchanged generic 500 response.
- `ceca19ca`: Adopt @agent-fabric/core/ops createRouteTable and defineRoute for declarative route dispatch and OpenAPI registration without changing published routes, shapes, or authorization.
- `12137d75`: Loading stored settings preserves the database backend and PostgreSQL connection settings selected at startup.
- `f53e8958`: API keys: the list returns 50 by default (max 200) without revoked or expired keys, with search and Load more; local keys dead for more than 7 days are permanently deleted (back up first).
- **Breaking** (API keys, as in core 0.4.27): `GET /api/keys` returns 50 keys by default (at most 200) and leaves out revoked and expired keys unless `include=inactive`, with new `q` search; local keys revoked or expired more than 7 days ago are **deleted permanently** (including ones already that old; back up first), each with an `api_key.purge` audit entry; the API keys panel gets search, "Show revoked and expired", "Load more" and core's MCP client configuration, which replaces the one under "Client setup".
- OpenAI-compatible and AG-UI routes now delegate to `@agent-fabric/core/protocol` handlers; published paths stay unchanged, and core owns protocol error bodies and stream framing.
- `ebe0bb52`: Chat uploads keep nothing on local disk: the original file is stored only when S3 is configured, a failed S3 put now fails the upload, and records in data/uploads/uploaded_files.json are no longer read.
- Chat uploads keep nothing on local disk: the original file is stored only when S3 is configured (no `data/blobs` copy), a failed S3 put now fails the upload, and records left in `data/uploads/uploaded_files.json` are no longer read.
- `4ad053c0`: `7c73c10`: Settings now exposes the real Agents panel (/api/agents), container images and compose.yaml remove VOLUME ["/data"] and DATA_DIR=/data (creating /app/data/uploads), and production startup enforces PostgreSQL via assertProductionDatabase().
- `7c73c10`: Settings now exposes the real Agents panel (`/api/agents`), container images and `compose.yaml` remove `VOLUME ["/data"]` and `DATA_DIR=/data` (creating `/app/data/uploads`), and production startup enforces PostgreSQL via `assertProductionDatabase()`.
- `1a0ca599`: Upgraded `@agent-fabric/core`, `models`, and `verify` to 0.4.27; Redis and S3 infrastructure settings now live in the database (with one-time import from `bootstrap.json`), and `/api/infra-settings` no longer saves database settings.
- `45eb356c`: Opening a saved chat hides legacy sub-agent board failure text as `Subagent failed`, and A2A streaming events mask legacy sub-agent and sub-agent board errors the same way.
- `0bc1c777`: Research job details, subagent boards and job streams mask internal failure text, including legacy errors; failed jobs and subagents store fixed messages and log safe error metadata.
- `fadee70d`: AG-UI session failures, API search errors, and research job events and snapshots return fixed error text instead of internal details; server logs retain safe error metadata.
- `389f38a4`: An AG-UI failure before the run starts returns HTTP 500 (or the error's own 4xx/5xx status) with a generic JSON body.
- `da3912e3`: Listing and opening a user's chats uses a new index (`chats_owner_idx`, SQLite and PostgreSQL), created on first start.
- `13ec7c61`: AG-UI no longer sends internal or database error text: a failure before the run starts returns HTTP 500 (or the error's own 4xx/5xx status) with a generic JSON body (code `internal_error`), and a failed sub-agent reports `Subagent failed`.
- `b21ce92c`: A failed AG-UI run now reports a generic `RUN_ERROR` message (code `internal_error` unchanged) instead of the database or internal error text; the server log records the error kind and code.
- `4c02340e`: Local sign-in users (environment administrator and database users) can now save chats. Schema change on first start: `chats` gains `owner_subject` (SQLite and PostgreSQL), filled from `user_id`; after a rollback, the previous release does not show chats of local users to their owner.
- `4bb17e4b`: The service's own API paths are renamed: `/api/rag/collections` → `/api/collections`, `/api/rag/documents` → `/api/documents` (`…/recrawl` → `…/recrawls`), `/api/rag/crawl` → `/api/crawls`, `/api/rag/search` → `/api/document-searches`, `/api/chat` → `/api/chat-messages`, `/api/search` → `/api/searches`, `/api/web-search` → `/api/web-searches`, `/api/stt` → `/api/transcriptions`, `/api/reconnect/{id}` → `/api/streams/{id}/connections`, `/api/admin/scraping` → `/api/scraping-settings` (and `/test`). The old paths keep working for installed clients; `/api/v1/*` and AG-UI are unchanged. Audit entries record the new paths. Release the server before the updated Android app. Saving an artifact to the Research KB works again.
- `2049f3b1`: The Android app source is now in `android/`. Release builds read the keystore password, key alias and key password only from `AF_RSCH_KEYSTORE_PASSWORD`, `AF_RSCH_KEY_ALIAS` and `AF_RSCH_KEY_PASSWORD`; there are no built-in defaults.
- `c09da10b`: Saved PostgreSQL settings show and can be edited again under Settings → Infrastructure → Database; `/api/infra-settings` reports them as `config.database` as well as `config.postgres`.
- `81bba6d4`: Settings use core's Preferences and Infrastructure panels (the database backend selector is gone; set `DB_BACKEND`), with media search under "Chat"; agents, assistant and model-role changes by a signed-in user record that user, and such a user can now apply or reject their assistant proposals. Without a signed-in user (open-dev) the Preferences panel cannot load.
- `9bf2f782`: Audit entries for settings and provider changes made from a signed-in browser session now record the user's id instead of `anonymous`; existing rows are unchanged.
- `f5961602`: `GET /api/auth/capabilities` adds `local`, `oidc` and `bootstrap` (the old names and `openDev` stay); a signed-out `GET /api/auth/session` includes `user: null`; OIDC callback error redirects answer 302 instead of 307; an unsupported method on `/api/audit` answers 405 without asking for sign-in.
- `78d06fa4`: Test-only: dependency and `af-verify.json` exception assertions match 0.4.26 and the approved exceptions, and synthetic database URLs pass scrub; no user-facing or deployment change.
- `0b1ef2d4-38c1-45b2-bb0a-db5d5a70fcc0`: Adopt core, models and verify 0.4.26; retain playwright-core 1.60.0 and document settings, OIDC test and infrastructure addresses.
- `22e25b93`: **Breaking:** `/api/admin/auth`, `/api/admin/auth/test`, `/api/admin/infra*` and `/api/config/setup-complete` are removed. Use `GET`/`PATCH /api/settings` (key `auth` for OIDC, `{"setupComplete":{"value":true}}` to finish setup), `POST /api/oidc-tests`, `/api/infra-settings` and `POST /api/infra-settings/test`. The sign-in form now shows only saved values, stored addresses that carry a password are masked, and some error codes and audit entries change to core's.
- `22e25b93`: Records in `af-verify.json` that the service has no route table and no OAuth consent screen; no behaviour or deployment change.
- `6630eb3b`: Settings: the MCP client configuration and Android APK download moved from API keys to a new "Client setup" section; admins now see a locked "Agents" section.
- `f4c4a7f6`: A failed database health check (`/api/admin/infra`, `/api/ready`) now reports core's fixed error text and code instead of the driver message.
- `36aebc2f`: All Next.js pages export metadata from core pageMetadata; no behaviour change.
- `e5ce6aec`: Upgrades @agent-fabric core, models and verify to 0.4.25 and adds playwright-core 1.60.0 as a devDependency; no user-facing or deployment change.
- `0030e411`: Sign-in page is core's <LoginPage>; error texts and some authError codes change.
- `074e7acc`: Removed /api/admin/audit-logs, switched Settings audit log UI to /api/audit, and added coordinator-approved rule-9 exceptions to af-verify.json.
- `955895f2`: Removed retired environment variable names from deployment/updating docs and CHANGELOG.md to satisfy af-verify env-docs.

All notable changes to `af-rsch` are documented in this file.

## [0.4.25] — 2026-12-30
- `48225a46`: `bootstrap.json` is read and written through core, so a save now leaves it readable by its owner only (mode 0600; a newly created `data` directory gets 0700). The RAG refresh scheduler runs on core's interval runner: the poll interval is now counted from the end of the previous run.
- `af0a3ae0`: `next.config.mjs` is built by core `serviceNextConfig`; the build no longer inlines `BUILD_VERSION` (the server reads it at run time), and `next dev` with an `https:` `PUBLIC_URL` now sends HSTS.
- All Next.js pages export `metadata` from core `pageMetadata`; no behaviour change.
- Upgrade `@agent-fabric/core`, `models` and `verify` to 0.4.25 and add `playwright-core` 1.60.0 as a devDependency; no source or `af-verify.json` changes, and no new settings or deployment steps.

## [0.4.23] — 2026-12-30
- `a3c54f55`: On PostgreSQL, `rsch_rag_store` with an `idempotencyKey` no longer returns `internal_error` after the legacy `rag_idempotency_keys` table has been dropped.
- `e202315e`: Upgrade `@agent-fabric/core`, `models` and `verify` to 0.4.23; no source or `af-verify.json` changes, and no new settings or deployment steps.
- `074e7acc`: Remove `/api/admin/audit-logs`, switch Settings audit log UI to `/api/audit`, and add coordinator-approved `rule-9` exceptions to `af-verify.json`.

## [0.4.22] — 2026-12-30
- The sign-in page is now core's `<LoginPage>`. Error texts are core's: a refused group or missing role has its own `authError` code (`group_not_allowed`, `no_role`, formerly `access_denied`); `not_configured`, `missing_params` and `callback_failed` show "Sign-in failed. Please try again."; a failed local sign-in shows the message the server sends.
- `d7dc3862`: **Deployment change:** core 0.4.22 no longer sends `service` when it introspects a key, so `AF_KEYS_INTROSPECT_TOKEN` (or `_FILE`) must hold the credential af-keys has bound to `af-rsch` (`AF_KEYS_INTROSPECT_CREDENTIALS`; on Swarm, mount `rsch_introspect_credential` at target `af_keys_introspect_token`). With the shared token, rights a key holds only through a `*` service grant are no longer honoured.
- `d7dc3862`: Upgrade `@agent-fabric/core`, `models` and `verify` to 0.4.22; `POST /api/a2a` reads core's event stream with `parseSse`. No new permission names, environment variable names or image defaults; `rsch:*` scopes are unchanged.
- `d7dc3862`: Core now supplies the version to `/api/health` and the service shell; `package.json` declares `private` and `engines.node >=22.18.0`.

## [0.4.17] — 2026-12-29
- `6a7c605c`: MCP `rsch_rag_store` without `idempotencyKey` now creates a new document for repeated Markdown instead of returning an existing one with the same content; pass `idempotencyKey` to make retries safe. Calls with `id` or `sourceUrl` still update the matching document.
- `1d803891`: Make rerank-queue total-timeout test deterministic under heavy CPU load
- `fcf51d0f`: Upgrade Playwright to 1.66.1, whose browser install completes under Node 26; `npm test` installs headless Chromium when none is present and the live WebSocket SSRF test no longer skips.
- `33fc7a68`: Explicitly enforce egress: 'public' on Brave search and OIDC auth test safeFetch calls regardless of outbound.allowPrivate settings.
- `88d413e8`: Local-user PATCH protects last active administrator with core refusal codes.
- `80012112`: Security: cloud metadata and link-local destinations are refused even with `SCRAPER_ALLOW_INTERNAL_URLS` or `SCRAPER_ALLOWED_INTERNAL_HOSTS` (allowed hostnames must now resolve); API keys are listed, revoked, deleted and authenticated only within their tenant.
- `6226c5c7`: Upgrade `@agent-fabric/core` to 0.4.17: Montserrat is served by the service, page titles read `<Page> - af-rsch`, and admins get the outbound address settings under Settings. The installed app is now named `af-rsch`.

## [0.4.13] — 2026-12-29
- `07b569be`: PostgreSQL configured with `DB_HOST`/`DB_PORT`/`DB_NAME`/`DB_USER`/`DB_PASSWORD_FILE` starts again instead of failing with "Cannot set both DATABASE_URL/databaseUrl and connection parts"; `DB_HOST` takes precedence over an address saved in `bootstrap.json`.
- `7e7069bb`: `POST /api/a2a` supports A2A `SubscribeToTask`: callers can reattach to a research job's event stream; a completed job returns its snapshot and closes.
- `24c591a6`: Upgrade `@agent-fabric/core`, `models` and `verify` to 0.4.13 and record the coordinator-approved `ai-client` noPlace answer in `af-verify.json`; no change for users or operators.
- `d2871f2c`: The database client takes its Drizzle instances from `@agent-fabric/core` `createDbClient`, clearing the `db-client` alignment error; no change for users or operators.
- `7bd87251`: Upgrade `@agent-fabric/core`, `models` and `verify` to 0.4.12; `LOG_LEVEL`, `MCP_MAX_OUTPUT_CHARS` and `PGHOST` are now declared by core, so strict contract checks no longer flag them.
- `1adc143e`: Build version, deep concurrency/subagent timeout, and Chromium executable path support *_FILE overrides while retaining defaults.
- `cd3be105`: af-verify.json: record coordinator-approved noPlace answers for in-memory-rate-limiter and reranking; no change for users or operators.
- `2813641c`: New SQLite databases get no drizzle_migrations table; existing ones upgrade without re-running files; DATA_DIR_FILE applies to the drizzle/ lookup.
- `5df4610f`: Storage, upload manager, and file utility helpers now use `getEnvOrFile('DATA_DIR')` (supporting `DATA_DIR_FILE` overrides) instead of direct `process.env.DATA_DIR` reads.
- `292cbd71`: Auth logout (`PUBLIC_URL`) and Android APK download (`AF_RSCH_ANDROID_APK_PATH`) routes now use `getEnvOrFile` (supporting `*_FILE` overrides) instead of direct `process.env` reads.
- `1ec960e1`: Remove redundant clear `LOCAL_ADMIN_PASSWORD` strength validation; boot still rejects clear passwords of any strength, including `LOCAL_ADMIN_PASSWORD_FILE`, and requires `LOCAL_ADMIN_PASSWORD_HASH` instead.
- `d6dcaefd`: `DATA_DIR_FILE` now sets where `config.json` and `bootstrap.json` are read and written, and `PUBLIC_URL_FILE` sets the MCP protected resource address (with `/api/mcp`); the `_FILE` value wins over the plain variable.
- `1abc08b6`: `GET /api/capabilities` adds `coreCapabilities` (id, area and title of every capability in the installed `@agent-fabric/core` catalogue, used by af-rsch or not). The server logs a warning at start for an MCP tool that breaks core's tool contract.
- Build version, deep-agent concurrency and subagent timeout, and Playwright Chromium path now use typed env helpers with `*_FILE` override support; existing defaults remain unchanged.
- `bf1ba02f`: Adopt `@agent-fabric/core/ops` `installDrain()` in `src/instrumentation.ts` for SIGTERM HTTP keep-alive connection draining.
- `72f4f16d`: `extractApiKeyFromRequest` now delegates `Authorization: Bearer` parsing to `@agent-fabric/core/auth` `parseBearer` (rejecting multi-token Bearer headers while accepting tab/whitespace variations).
- `cd319e9e`: Log records from the service logger now include a `version` field.
- `2a606ba6`: Adopt @agent-fabric/core getEnvInt in capabilities.ts and roles.ts (supporting *_FILE overrides) and core assertSecrets placeholder checks in session.ts.
- `2778a98a`: Removed unused server-action placeholder; added contract regression guard.
- `af-verify.json`: records six coordinator-approved `noPlace` answers for the alignment check (`db-text-filter`, `mcp-events-emit`, `mcp-events-subscribe`, `webhook-delivery`, `agent-run-files`, `ui-activity-list`); no change for users or operators.
- `76e8d377`: rsch-603 README and the example settings name what exists
- `rsch-603`: `.env.example` and `README.md` list every setting the code reads and drop unused/legacy names (`OIDC_SESSION_TTL_SECONDS` -> `AUTH_SESSION_MAX_AGE_SECONDS`, `OLLAMA_API_URL` -> `OLLAMA_BASE_URL`, `AF_RSCH_LOCAL_LOGIN_UNKNOWN_IP_RPM` removed).
- `dc198dc3`: Pass af:rsch: keyPrefix to in-memory rate limiter and lock stores in src/lib/cache/index.ts to satisfy redis-names contract.
- `3454f1de`: Adopt core `ui-theme` (single theme storage without legacy copy) in `Preferences.tsx` and core `createNavIconSvg` for the chart title icon in `ChartBlock.tsx`.
- `7a51a4b7`: Fix `runSteps` in `src/lib/db/migrate.ts` to unwrap `StepUnavailable` from `MigrationError.cause` so startup no longer fails on databases whose role cannot create optional extensions (such as `vector`).
- `694d4eef`: package.json next ^16.5.1 -> ^16.5.0, eslint ^9 -> ^9.39.5, zod ^4.1.12 -> ^4.6.7 as in the core template; no change for users or operators.
- `39acd38c`: Tests: use `process.env.TMPDIR || os.tmpdir()` instead of hardcoded `/var/tmp/` in `chats-h4*`, `mcp-outbound-guard`, and `route-refusals` test suites (no runtime changes).
- `58071650`: Upgrade `@agent-fabric/core`, `models` and `verify` to `0.4.11`. Sign-in settings need the admin right; `rsch:config:write` keys can change other settings. `/api/mcp-servers*` answers 403 to API keys without `rsch:search:read`, `rsch:config:write` or `rsch:admin`. `/api/stt` answers 409 `no_model_for_role` unless the `stt` role has a model (`audioUnderstanding` alone is not used).
- `d33cc027`: Breaking: `/api/a2a` is A2A v1.0.0, with no v0.3.0 aliases. `message/send` -> `SendMessage` (result `{ task }`), `message/stream` -> `SendStreamingMessage`, `tasks/get` -> `GetTask`, `tasks/cancel` -> none (`CancelTask` is refused), `tasks/resubscribe` -> none (use `GET /api/jobs/{id}/stream`). Messages need `messageId` and `role: "ROLE_USER"`; states are `TASK_STATE_*`; parts have no `kind`. Plan approval and cancel, including the A2UI `userAction` buttons, are REST job control only (`POST /api/jobs/{id}/control`). The Agent Card is the v1.0 shape and no longer advertises the A2UI `capabilities.extensions`.
- `6e2c5531`: Upgrade `@agent-fabric/core` and `@agent-fabric/models` to `0.4.10`, pass `service: 'rsch'` to core routes (providers, model roles, MCP servers, local users, audit, settings agent/assistant; settings routes left unchanged for `core-1010`), and accept `rsch:admin` API keys on `/api/audit`.
- `19530c20`: `npm run lint` now applies the af-core v0.4.9 template ESLint rules (including the TypeScript preset) with 0 errors and 0 warnings; no change for users or operators.
- `18887044`: API keys with rsch:admin can now manage sign-in settings, audit logs, API keys and user preferences; other keys are rejected with 403.
- `88fd89a5`: GET /api/keys returns {items,nextCursor}; POST answers 400 to wrong types; new /api/audit; unknown /api/* answers JSON 404.
- `17ee345a`: API keys with rsch:admin can now manage local users via /api/auth/local-users*, while non-admin and other service scopes are rejected with 403.
- `rsch-906b`: GET /api/keys returns { items, nextCursor } with optional limit and cursor (was { keys, availableScopes, isAdmin }); POST /api/keys answers 400 to wrongly typed fields; new /api/audit (PUT answers 405); unknown /api/* addresses answer a JSON 404.
- `60cae23b`: MCP tool rsch_rag_store now advertises idempotentHint: false.
- `b41e1c57`: Adds a public /login page; after sign-in users return to a same-origin return_to path.
- `46ce20bd`: API keys with rsch:config:write or rsch:admin can now access /api/config/setup-complete, /api/admin/infra*, and /api/admin/scraping*, while browser sessions remain restricted to admin and /api/admin/auth* rejects rsch:config:write.
- `d5f03e70`: Align MCP and API tests with canonical `rsch:*` scopes, structured MCP error assertions, and non-`.internal` test domains.
- `8a51ba32`: Tests: align auth, admin, settings, and migration test suites with canonical rsch:* API key scopes (no runtime changes).
- `40290b77`: `src/app` and `src/components`: `90` `no-explicit-any` errors under the af-core v0.4.9 template ESLint config -> `0`; types only, no change for users or operators.
- `71dc69ab`: Pages are gated by core AuthGate (open-dev unaffected); /share redirects client-side after the gate; chart title icon changed.
- `4bb2365e`: Fix all 248 ESLint errors (`@typescript-eslint/no-explicit-any` and `@typescript-eslint/no-require-imports`) in `src/lib/` under the af-core v0.4.9 template `eslint.config.mjs` rules without modifying `eslint.config.mjs`.
- `bac5ea4e`: Use @agent-fabric/core withTransaction for DB, migration, and RAG chunk transactions across SQLite and PostgreSQL.
- `08dbe5de`: Align MCP tool annotations, refusal error format ({ error, message }), and service-scoped matching with core mcp-contract.
- `81aa40f7`: All touched modules now read environment variables via @agent-fabric/core env readers (supporting *_FILE overrides) and .env.example documents LOG_LEVEL, MCP_MAX_OUTPUT_CHARS, and PGHOST.
- `rsch-906`: Every page renders inside `PageGate` (core `AuthGate`; open-dev passes through); `/share` now redirects in the browser after the gate, not with a server redirect; the chart title icon is core's `graph` nav icon.
- `rsch-945`: Sign-in addresses -> core's. Single sign-on `GET /api/auth/login` -> `GET /api/auth/oidc/login`; `GET /api/auth/callback` (now 404) -> `GET /api/auth/oidc/callback`; new `POST /api/auth/oidc/logout` (`/api/auth/logout` stays). Local sign-in `POST /api/auth/local` and `POST /api/auth/session` -> `POST /api/auth/login` with core's reply (`{ ok, authenticated, user, actor }` -> `{ authenticated, user: { id, label, role, authMethod, tenantId } }`); an empty username or password: `400 missing_credentials` -> `401 invalid_credentials`.
- `8534add2`: Align setup files with the template (.mjs configs, docs/CHARTER.md, remove Prettier/.assets/.claude-plugin).
- `rsch-942`: Align setup files with the template: rename `postcss.config.js`, `tailwind.config.ts`, `drizzle.config.ts`, and `vitest.config.ts` to `.mjs` (and update `Dockerfile*` and `test/app-shell.test.ts`); add `docs/CHARTER.md`; remove `.prettierrc.js`, `.prettierignore`, `prettier`/`format:write`, `.assets/`, `.claude-plugin/`, and the `.claude-plugin/plugin.json` test in `test/mcp-refinements.test.ts`.
- `rsch-944`: Breaking: API key rights (`search`, `scrape`, `rag:read`, `rag:write`, `openai`, `a2a`, `agui`, `admin`) -> `rsch:search:read`, `rsch:research:run`, `rsch:rag:read`, `rsch:rag:write`, `rsch:config:write`, `rsch:admin`; stored keys migrate on startup (exact-fit or `admin` -> `rsch:admin`; active unmappable keys stop startup before writing, revoked/expired keys drop unmappable remainders).
- `086996d5`: Chat textarea now shrinks back after sending and grows when voice dictation adds text.
- `rsch-961`: test folder `tests/` -> `test/` (`vitest.config.ts` runs `test/**/*.test.ts`), as in all services.
- `fa1015af` (`rsch-963`): Audit actions: bare verbs (`create`, `update`, `delete`, `revoke`, `cancel`, `crawl`, `recrawl`, `call`, `error`, `approve_plan`, `cancel_subagent`, `retry_subagent`, `steer`) -> `<thing>.<verb>` conforming to `@agent-fabric/core/contract` `auditContract`, guarded by `tests/audit-names.test.ts`.
- Chat input: textarea stayed tall after sending and did not grow on voice dictation -> height (and follow-up input layout) now follows the message text, however it changes.
- `rsch-943`: Redis name verification: unchecked mixed-name risk -> isolated redis-server regression coverage for `af_rsch:` keys/channels after search and research jobs, plus configured-prefix coverage; existing canonical prefix retained, no data migration.
- `fb63a277` (`rsch-941`): Remaining tests (`phase0`–end, `answer-blocks`, `app-shell`): `node:test` -> `vitest`; `npm test`: `vitest run && tsx --test` -> `vitest run` only (no `node:test` imports remain).
- `858d4c0b` (`rsch-905`): Vitest setup (`vitest.config.ts`) and tests `audit-*` to `openapi-routes`: `node:test` -> `vitest`; `npm test`: `tsx --test` -> `vitest run` then `tsx --test` for remaining files.
- `91722c5b` (`rsch-940`): `tsconfig.json` `noUncheckedIndexedAccess`: off -> on; all tests pass typecheck (`205` reports -> `0`).
- `69cee5e3` (`rsch-939`): `src/components`: `31` `noUncheckedIndexedAccess` reports -> `0`, guarded by `tests/strict-index-rule.test.ts`.
- `ea9dbd1b` (`rsch-992`): `.github/workflows/ci.yml`: custom workflow -> standard `@agent-fabric/verify` CI workflow; `Attach`/`AttachSmall` file inputs: `af-verify.json` exceptions -> core `Input` sibling + `useId`.
- `6d6421ef` (`rsch-938`): `src/lib` and `src/app`: `100` `noUncheckedIndexedAccess` reports -> `0`; saved chat/embedding provider without models: browser `TypeError` -> "No chat models found" / "No embedding models found" message.
- `4a0bcdb7` (`rsch-988`): Chat input and controls: raw HTML elements -> `@agent-fabric/core/ui` `Button`, `Input`, and `Select` parts.
- `dc16e2bf` (`rsch-984`): `/api/mcp-servers`, `/api/mcp-servers/[id]`, and `/api/mcp-servers/test` on `connectDb()` failure: uncaught throw -> logs `errorFields` via `src/lib/logger.ts` and returns HTTP 503 `service_unavailable`.
- `b68865eb`: Empty, truncated, or unreadable data/config.json: logged and retired/overwritten during migration -> logs error and aborts migration without retiring to .before-core or overwriting
- `aff1f7f1`: tests: replace internal `.local` domain and literal URL credentials in test fixtures -> af-verify scrub reports 0 findings
- `25627c65`: Answer blocks (ArtifactCard, ComparisonTableBlock, MermaidBlock, CodeBlock): raw HTML buttons/inputs/tables -> @agent-fabric/core/ui Button, Input, and DataTable parts
- `2afee5ed`: Answer action buttons (Copy, CopyAgenticDigest, PipelineTrace, ReadAloud, Rewrite), ThinkBox toggle, and Related suggestion buttons now use @agent-fabric/core/ui Button with accessible labels and core styling instead of raw <button> elements.
- `25909608`: Settings, setup, and PII toggle controls now use core UI parts (Button, Input, Switch, Textarea) instead of raw HTML elements, Headless UI Switch, and the local Select wrapper.
- `5f521e7d`: Search page, media search triggers, sources, navbar export menu, chat delete button, and assistant steps now use @agent-fabric/core/ui controls instead of raw HTML buttons, inputs, and selects.
- `8bb35c4d`: Research page, Save to Research KB modal, ResearchPlanCard, and SubagentBoard now use core @agent-fabric/core/ui Button, Input, Select, Textarea, and Dialog components instead of raw HTML controls and custom modals.
- `baaab238`: Custom root HTML/SuiteShell/Tailwind/CSS framing -> @agent-fabric/core ServiceDocument, ServiceShell, serviceMetadata, serviceViewport, serviceTailwindConfig, and core icon generator
- `179eb5f6` (`rsch-937`): Lint: 64 reports of the template's TypeScript rules in `src/` -> fixed and guarded by `tests/lint-template-rules.test.ts` (`eslint.config.mjs` does not enable the preset yet).
- `14d1157a` (`rsch-602`): Verify: old verify script -> `af-verify.json` and `npm run verify` (`af-verify --strict-adapters --strict-ui`). `.github/workflows/docker-build.yaml` (images to Docker Hub) -> removed.
- `3c6a69cd` (`rsch-936`): Server logs in `src/app/api/` routes: `console.*` -> `src/lib/logger.ts` structured JSON logger (`errorKind`/`errorCode` only, no driver text or request content), guarded by `tests/no-console.test.ts`.
- `05f4a667` (`rsch-934`): Server logs in `src/lib/` (audit, auth, cache, config, db, session, uploads): `console.*` -> `src/lib/logger.ts` structured JSON logger (`errorKind`/`errorCode` only, no driver text or request content).
- `760f00a2` (`rsch-924`): Settings assistant: none -> core's admin-only assistant at `/assistant` (`/api/assistant/*`, `/api/agents`, `agent` model role, `agent.builtin.settings`, `agent.decisions.retentionDays`, saved only on Apply) and masked secret fields preserved on `PATCH /api/settings`.
- `49c9e808` (`rsch-920`): Settings API: `/api/config` GET/POST -> core `/api/settings` GET/PATCH with API key and session auth (`UI_ENABLED=false` supported); `/api/config` removed (404), `/api/config/setup-complete` kept.
- `ac2c166c` (`rsch-918`): Settings and setup UI: app-owned `Models` and `Model Roles` sections -> core `Providers` (`?section=providers`) and `Models` (`?section=models`) panels; per-browser chat/embedding model selects removed.
- `623c1bea` (`rsch-981`): Providers: app-owned handlers and `modelProviders` storage -> core provider routes and encrypted `models.providers` store (API keys work with `UI_ENABLED=false`; existing providers migrate once).
- `cda3f8e3` (`rsch-922`): Settings MCP UI: `?section=external-mcp` (`External MCP`) -> `?section=mcp-servers` (`MCP servers`, core's `McpServersPanel`) listed after API keys.
- `35b6fe36` (`rsch-921`): Breaking: MCP servers API: `/api/admin/mcp-servers*` removed and own `/api/mcp-servers*` -> core's `/api/mcp-servers`, `/{id}`, `/{id}/test` (`{items,nextCursor}`, `authHeader` -> `authHeaderValue`, non-admin shared scope 403, `defaultEnabled` defaults to `true`, tool list may be stale up to 5 minutes after a change).
- `rsch-982`: MCP servers: own `mcp_client_servers` table -> core's `mcp_client_servers` and `mcp_client_server_choices` (old table kept as `mcp_client_servers_before_core`). Non-UUID server ids -> UUIDs, rewritten in saved chats and choices; the old ids stop resolving. Per-user defaults `preferences.mcpDefaultServerIds` -> the choices table. Timeouts that an old SQLite database had stored as dates are restored.
- `rsch-903`: Library and research pages use core's `SearchField` with URL `q` parameter (custom search bar on `/research` and unsearchable chat list on `/library` -> `@agent-fabric/core/ui` `SearchField`).
- `rsch-933`: Page headers on `/research`, `/search`, and `/library` moved from `src/components/PageHeader.tsx` -> `@agent-fabric/core/ui` `PageHeader` (title, description, and actions preserved; per-page header icon and mobile theme/settings links removed).
- `rsch-947`: Cancelling a deep research now stops the planner at once (no further tool calls), and the time a person takes to approve the plan no longer counts for the research time limit.
- `rsch-931`: Own spinners and plain loading, empty and error texts on the chat, search, library, research and settings pages -> core RequestState and EmptyState; a failed search, library or research load now shows an error on the page (search: instead of a notice; library, research: instead of nothing).
- `rsch-502`: Custom chat dialog, native collection confirmation, and immediate document deletion -> core ConfirmDialog naming each chat, collection, or document before deletion.
- `rsch-916`: Settings open as the page `/settings`; the settings dialog over other pages and its buttons are gone.
- `rsch-915`: Settings Infrastructure uses core's form parts with tied labels, and a password or key left untouched is no longer sent on save or connection test; setting names and addresses are unchanged.
- `54311921`: Guard NDJSON stream send() against closed-controller throws and A2A terminal snapshot lookups against DB errors.
- `rsch-914`: Settings Search, Scraping, Preferences and Personalization use core's form parts; every field has a tied label, descriptions now sit below their fields, and the secret reveal button reads Show/Hide. Setting names and addresses are unchanged.
- Breaking: `AF_RSCH_ROLE_WRITER_FAST` -> `AF_RSCH_ROLE_WRITER_SPEED`, `AF_RSCH_ROLE_AUDIO` -> `AF_RSCH_ROLE_AUDIO_UNDERSTANDING`. Core's standard roles take core's default when their model cannot be reached: `agent`, `utility`, `embedding`, `ocr`, `stt`, `tts` and `pii_guard` refuse (before: carried on without it); `reranker` and `decision` carry on. Saved choices keep their value.
- `rsch-935`: Server startup (`src/instrumentation.ts`) and `src/lib/` modules (`mcp/*`, `models/*`, `rag/*`, `scraper*`, `search/webLookup`) now log structured JSON lines via `src/lib/logger.ts` with error kind and code only (`console.*` -> `logger.*`).
- `rsch-932`: Web app manifest unified in `src/app/manifest.ts` via `@agent-fabric/core/icons` `createManifest`: `/manifest.json` (`public/manifest.json`) -> `/manifest.webmanifest`, and service worker cache `af-rsch-pwa-v1` -> `af-rsch-pwa-v2` in `public/sw.js`.
- `rsch-913`: `/settings` is a page with sections (`?section=`) built on core: sign-in with local users, API keys and the audit log. API keys lose hard delete, the rate-limit field (60/min) and the "show all users" switch (admins see all keys); audit filters cover the newest 500 entries. The settings dialog shows the same sign-in and API key parts; its Local Users entry is gone.
- `rsch-923`: `/api/user/preferences` is core's handler: `POST` -> `PATCH` (`null` removes a key), reply `{preferences, personalization}` -> `{preferences}` with `personalization` inside, any key -> core's keys plus `personalization` and `mcpDefaultServerIds` (other saved keys stay stored but are not returned), no user (open-dev) 200 -> 403, failed save 500 `failed_to_save_preferences` -> 503 `service_unavailable`, local users' saves dropped -> stored.
- `rsch-503`: Theme provider and toggle moved from `src/components/theme/*` (`theme` storage key) -> `@agent-fabric/core/ui` `ThemeProvider` and `ThemeToggleButton` (`af-theme` storage key, with one-time migration of saved `light`/`dark`/`system` values).
- `rsch-601`: Research agents and actions now log structured JSON lines through `src/lib/logger.ts` (`@agent-fabric/core` `createLogger`) with error kind and code only (`console.*` -> `logger.*`).
- `15b55c9e`: Deep research subagents now execute on @agent-fabric/core's createAgentRunner with signal-aware tool cancellation and wall-clock timeout handling while preserving live board progress.
- `rsch-919`: `/api/tts` and `/api/stt` without a model in their role: 503 `tts_unavailable` / `stt_unavailable` -> 409 `no_model_for_role`. A chosen model that fails still answers 503.
- `270ed523`: Model roles API moved from /api/admin/roles (GET, POST) and /api/admin/roles/test to /api/model-roles (GET, PUT) and /api/model-roles/test on core handlers.
- `419a4fb7`: Deep research orchestrator now runs on @agent-fabric/core's createAgentRunner with enforced wall-clock timeouts and beforeStep steering/cancellation.
- `a2bdf6fe` (`rsch-904`): No change for users or operators: the tools of a research subagent moved from the coordinator into `src/lib/agents/deep/subagentTools.ts`.
- `f74fa26c`: Extracted the research orchestrator's tool definitions and handlers into src/lib/agents/deep/orchestratorTools.ts with no behaviour change.
- `ad0df5e9`: No change for users or operators: core's agent runner can now use af-rsch models through toCoreChatModel, which nothing calls yet.
- `6b0d188d`: Route PostgreSQL library lexical search through core searchFullText and fullTextMigrations while preserving pg_trgm similar-spelling fallback.
- `rsch-111`: Breaking: declared all `af-rsch` service settings via `defineServiceEnv` in `src/lib/env.ts` and removed old unprefixed names (`SEARCH_PROVIDER` -> `AF_RSCH_SEARCH_PROVIDER`, `SEARCH_MAX_RESPONSE_BYTES` -> `AF_RSCH_SEARCH_MAX_RESPONSE_BYTES`, `SEARXNG_API_URL` -> `AF_RSCH_SEARXNG_API_URL`, `BRAVE_SEARCH_API_KEY` -> `AF_RSCH_BRAVE_SEARCH_API_KEY`, `BRAVE_SEARCH_API_URL` -> `AF_RSCH_BRAVE_SEARCH_API_URL`, `PII_GUARD_DEFAULT_ON` -> `AF_RSCH_PII_GUARD_DEFAULT_ON`, `SCRAPER_BACKEND` -> `AF_RSCH_SCRAPER_BACKEND`, `SCRAPER_CACHE_TTL_SECONDS` -> `AF_RSCH_SCRAPER_CACHE_TTL_SECONDS`, `SCRAPER_FAIL_OPEN` -> `AF_RSCH_SCRAPER_FAIL_OPEN`, `SCRAPER_MAX_BYTES` -> `AF_RSCH_SCRAPER_MAX_BYTES`, `SCRAPER_MAX_PDF_BYTES` -> `AF_RSCH_SCRAPER_MAX_PDF_BYTES`, `SCRAPER_MAX_RESPONSE_BYTES` -> `AF_RSCH_SCRAPER_MAX_RESPONSE_BYTES`, `CRAWL4AI_URL` -> `AF_RSCH_CRAWL4AI_URL`, `CRAWL4AI_API_TOKEN` -> `AF_RSCH_CRAWL4AI_API_TOKEN`, `CRAWL4AI_MARKDOWN_MODE` -> `AF_RSCH_CRAWL4AI_MARKDOWN_MODE`, `CRAWL4AI_TIMEOUT_MS` -> `AF_RSCH_CRAWL4AI_TIMEOUT_MS`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` -> `AF_RSCH_PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, `RAG_INDEX_TIMEOUT_MS` -> `AF_RSCH_RAG_INDEX_TIMEOUT_MS`, `RAG_IDEMPOTENCY_TTL_SECONDS` -> `AF_RSCH_RAG_IDEMPOTENCY_TTL_SECONDS`, `RAG_REFRESH_BATCH_SIZE` -> `AF_RSCH_RAG_REFRESH_BATCH_SIZE`, `RAG_REFRESH_SCHEDULER_ENABLED` -> `AF_RSCH_RAG_REFRESH_SCHEDULER_ENABLED`, `RAG_REFRESH_POLL_SECONDS` -> `AF_RSCH_RAG_REFRESH_POLL_SECONDS`, `RERANK_BUDGET_MS` -> `AF_RSCH_RERANK_BUDGET_MS`, `RERANK_TOTAL_MS` -> `AF_RSCH_RERANK_TOTAL_MS`, `RERANK_MAX_DOCS` -> `AF_RSCH_RERANK_MAX_DOCS`, `RERANK_MAX_DOC_CHARS` -> `AF_RSCH_RERANK_MAX_DOC_CHARS`, `MAX_UPLOAD_BYTES` -> `AF_RSCH_MAX_UPLOAD_BYTES`, `LOCAL_LOGIN_UNKNOWN_IP_RPM` -> `AF_RSCH_LOCAL_LOGIN_UNKNOWN_IP_RPM`, `AF_CENTRAL_KEY_DEFAULT_RPM` -> `AF_RSCH_CENTRAL_KEY_DEFAULT_RPM`, `AF_RSCH_PUBLIC_URL` -> `PUBLIC_URL`).
- `e2d99889` (`rsch-902`): Reranking and keyed note writes use core's RerankerClient and idempotentInTransaction; no setting renamed; reranker answer field data -> results; a failed keyed note write leaves nothing behind.
- `76e40198` (`rsch-908`): Align Dockerfiles and entrypoint.sh with af-core v0.4.6 template (non-root /app and /data, OCI labels, Node HEALTHCHECK) and fix .env.example SQLite path.
- `0bf4269e`: Unified chat, A2A, search, reconnect, job, and completions streaming routes on shared core/app stream helpers with keepalive and error-handling parity.
- `71e89b8f`: Sanitize SearchAgent error event payload to emit a generic message and internal_error code instead of raw error messages.
- `fd02f7da`: Config, providers, MCP servers, admin, user preferences, and A2A routes now return core apiError ({ error, message }, Cache-Control: no-store) on HTTP refusals (e.g. { ok: false, error } / { message } -> { error, message }), with no internal/driver error messages exposed.
- `86397410` (rsch-404): Breaking: without a model in the role `embedding`, nothing is embedded any more; the first embedding model of any provider is no longer taken silently.
- `18f04f74` (rsch-310b): Research plan and subagent cards show the server's refusal message instead of the error code when a job control action is refused.
- `a47faf0a`: jobs, chats, downloads/android refusals: text in error -> {error:code,message}; control payload issues removed; failed control action no longer returns ok/delivery/deliveredLocally/subagentId; chats add error beside message
- `cb9d8f8f`: Breaking: API refusals on /api/chat, /api/web-search, /api/v1/chat/completions, /api/suggestions, /api/images, /api/videos, /api/stt, /api/tts, /api/reconnect/[id], and /api/ag-ui* now return core { error, message } with Cache-Control: no-store instead of ad-hoc { message } / { error: { message, type } } / { error } bodies.
- `c097ffc3` (rsch-952): Breaking: `*_at` text date columns in `chats`, `mcp_client_servers`, `messages`, `research_*`, and `upload_*` are normalized to `timestamptz` (PostgreSQL) and `timestamp_ms` integers (SQLite); API/MCP responses still return ISO strings.
- `07bdb750` (rsch-953): Breaking: `chats`, `messages`, `mcp_client_servers` aligned with core database rules (UUID keys with `external_id`, foreign keys, `tenant_id`, `CHECK`s, standard indexes); API and MCP responses unchanged.
- `fe8db5ca` (rsch-955): Breaking: `research_jobs`, `research_job_subagents`, `research_job_artifacts` aligned with core database rules (UUID keys with `external_id`, `tenant_id`, `status` `CHECK`s, `job_id` foreign keys, jsonb columns without `_json`); API and MCP responses unchanged.
- `df5eb618` (rsch-956): Breaking: `upload_files`, `research_collections`, `research_documents`, `rag_idempotency_keys` aligned with core database rules (UUID keys, `tenant_id`, `CHECK`s, `collection_id`/`document_id` foreign keys); API and MCP responses unchanged.
- `f24fc2c8` (rsch-305): Non-breaking (for browser UI): job and ag-ui streams use core's SSE framing and keepalive; `/api/chat` uses `application/x-ndjson`.
- `482a5fca` (rsch-407): Non-breaking: decision model calls (classifier/URL picker) go through the shared model client.
- `128d17dc`: Non-breaking: web search keeps the overview and the summaries that arrived whole when the model's JSON is cut off or has unescaped quotes, and a failing summarizer no longer fails the search.
- `b9aea534`: Non-breaking: Replaced custom ChatModel adapter and fallback chain with @agent-fabric/models toChatModel and @agent-fabric/core/ai createFallbackLLM, preserving abort signals, toolChoice/responseFormat, incremental tool-call streaming, and unknown usage.
- `acd63892`: Breaking: rsch-402 core 0.4.6 and its nine model roles; removed `/api/admin/config-assistant` and `ConfigAssistantSection`.
- `0d4b99c8`: research_jobs now uses nullable chat_id, message_id, and user_id foreign keys (ON DELETE SET NULL) with a created_by owner subject column for access checks, and async jobs store NULL instead of synthetic async_/msg_ IDs.

The version number is still 1.12.2; everything in this section is in image `0.3.2-ee6d744`.

### Fixed
- **Health revision:** all three Dockerfiles pass `GIT_COMMIT` as a build argument so `/api/health` `revision` reports the git SHA of the built source.
- **Rerank under load:** each reranker target takes one request at a time per process and further calls wait in line; a call asks every free target at once and takes the first answer. A timeout now cools a target for 5 s, doubling per timeout in a row up to 180 s, instead of 180 s at once. `RERANK_BUDGET_MS` (default 20000) is now the limit for one request to one target, not the total; the new `RERANK_TOTAL_MS` (default 45000) bounds the caller including the wait, and running out reports `reason: "busy"` with no cooldown. The HTTP transport's own 15000 ms default no longer cuts a rerank request short.
- **Rerank time:** rerank requests are time-limited, targets with an open circuit breaker are skipped, and web and research search answers carry `reranked: false` with a `reason` when no rerank happened. New `RERANK_MAX_DOCS` (default 16) and `RERANK_MAX_DOC_CHARS` (default 450) settings size the request; the document limit decides what is scored, not what is returned. A failure that is not a timeout reports `failed`; `circuit_open` means every breaker was open and nothing was tried.
- **Duplicate web text:** `rsch_web_search` and REST `/api/web-search` omit `summary` unless the summarizer returned one (`snippet` is always kept). `rsch_web_fetch` with a `query` returns `excerpts` and an empty `markdown`; without a `query`, `markdown` is unchanged.
- **Search timeout message:** a timed-out search now says `no search engine answered, try again`.

### Changed
- **MCP tool names:** all 14 tools are now prefixed `rsch_` (for example `web_search` is `rsch_web_search`). `tools/list` shows only the new names; calls using the former names still work. Audit records use the new names.
- **Dependencies:** `@agent-fabric/core` and `@agent-fabric/verify` 0.3.2.

### Changed (batch 0.4.6)
- **Core 0.4.1 (BREAKING):** `@agent-fabric/core`, `models` and `verify` 0.4.1, app version 0.4.0; the login throttle has no ceiling for requests without a trusted IP, MCP refusals are public errors and other tool errors answer `Internal error`, and `@modelcontextprotocol/sdk` is dropped.
- **Secret files (BREAKING):** an unreadable `*_FILE` secret stops the start (the entrypoint exits 1 naming the variable) and `getEnvOrFile` no longer falls back to the inline value.
- **Private egress:** operator-configured services and the scraper use core's `egress: 'private'` mode, and the scraper forwards its configured timeouts.
- **Core 0.4.5:** `@agent-fabric/core`, `models` and `verify` 0.4.5; the former (unprefixed) MCP tool names are no longer accepted.
- **Text helpers:** `splitText`, `getTokenCount` and `computeSimilarity` come from `@agent-fabric/core/ai`.
- **Infrastructure file (BREAKING):** passwords in `data/bootstrap.json` are encrypted (old clear-text files are rewritten on read); Redis is resolved by core's `resolveRedisConfig`, old Redis variable names are dropped, and `REDIS_SENTINELS` with no hosts counts as not configured.
- **Limiter, lock, cache:** rate limiter, fenced lock, Redis client and publish result come from core.
- **Settings store (BREAKING):** runtime settings are encrypted documents, one per top-level key, in the `app_config` table on both databases; writes are awaited and a failed write is an error. The old table stays as `app_config_before_core` and SQLite `data/config.json` as `data/config.json.before-core`.
- **Database client (BREAKING):** one client from core's `createDbClient` through `connectDb()` (a failed connect is not cached); new `DB_SSL` (`disable`, `require`, `verify-full`) and `DB_SSL_CA_FILE`; `DATABASE_READ_URL` (`readUrl`) serves reads only.
- **Migrations:** schema steps run through core's `runAdvisoryMigrations`.
- **Health and ready:** `/api/health` and `/api/ready` use core's `createHealthHandler` and `createReadyHandler`; `/api/ready` adds a critical `migrations` check, and version comes from `resolveVersion` (also in capabilities).
- **Audit rows (BREAKING):** audit rows are stored and listed by core (`createDbAuditStore`, `listAudit`); `audit_logs` is converted to core's table on both backends, the old one stays as `audit_logs_before_core`, and `writeAuditLog` throws inside a transaction.
- **Shared tables (BREAKING):** `users`, `api_keys`, `audit_logs`, and `user_sessions` are converted to core's exact form on both backends (with `<table>_before_core` backups, `personalization` folded into `preferences`, non-UUID `api_keys.id` replaced by new UUIDs, and microsecond precision preserved on PostgreSQL); `rag_idempotency_keys` is dropped once its keys have expired.
- **Timestamp columns:** all `*_at` / `*At` text date columns in `chats`, `mcp_client_servers`, `messages`, `research_*`, and `upload_*` are normalized via core's `normalizeColumns` to `timestamptz` on PostgreSQL and `INTEGER` millisecond timestamps on SQLite, while repository/API/MCP responses continue returning ISO strings.
- **Database rules (`chats`, `mcp_client_servers`, `messages`):** converted `chats`, `mcp_client_servers`, and `messages` to core's database rules via `normalizeColumns` (one migration per table): UUID primary keys (`external_id` preserving non-UUID external IDs), foreign keys to `users(id)` and `chats(id)`, `is_enabled` / `is_default_enabled` booleans, `messages.tenant_id`, `messages.status` `CHECK`, snake_case columns on SQLite, and standard `<table>_<cols>_idx` indexes, while keeping API and MCP responses unchanged.
- **Database rules (`research_jobs`, `research_job_subagents`, `research_job_artifacts`):** converted `research_jobs`, `research_job_subagents`, and `research_job_artifacts` to core's database rules via `normalizeColumns` (one migration per table): UUID primary keys with `external_id`, `timestamptz` / integer-ms dates, `tenant_id`, `status` `CHECK` constraints, `config` / `plan` / `source_registry` jsonb columns without `_json`, `job_id` foreign keys on subagents/artifacts, snake_case columns on SQLite, and standard `<table>_<cols>_idx` / `_key` indexes, while keeping API and MCP responses unchanged.
- **Database rules (`upload_files`, `research_collections`, `research_documents`, `rag_idempotency_keys`):** converted `upload_files`, `research_collections`, `research_documents`, and `rag_idempotency_keys` to core's database rules via `normalizeColumns` (one migration per table): UUID primary keys (`external_id` on `upload_files`, `research_collections`, `research_documents`), `timestamptz` / integer-ms dates, `tenant_id`, `visibility` / `kind` / `crawl_status` `CHECK` constraints, `collection_id` and `document_id` foreign keys, snake_case columns on SQLite, and standard `<table>_<cols>_idx` / `_key` indexes, while keeping API and MCP responses unchanged.
- **Research jobs Option 2 (`research_jobs`):** `chat_id`, `message_id`, and `user_id` are now nullable foreign keys (`ON DELETE SET NULL`) to `chats(id)`, `messages(id)`, and `users(id)`, paired with a `created_by` owner subject column used for all owner access checks; async jobs without a chat store `NULL` instead of synthetic `async_<jobId>` / `msg_<jobId>` IDs.
- **Container paths:** Docker images now use `/app` (`WORKDIR /app`) for the program and `/data` (`DATA_DIR=/data`) for data instead of the previous `af-rsch` home directory, and `compose.yaml` mounts `af_rsch_data` at `/data/data` and `af_rsch_uploads` at `/data/data/uploads` instead of the `data` and `uploads` subdirectories there. Existing named volumes in `compose.yaml` keep their contents when remounted at the new paths, and anyone using custom bind mounts should update the container target paths to `/data/data` and `/data/data/uploads`.
- **Core env names (BREAKING):** switched database, Redis Sentinel, build metadata, and session lifetime environment variables to core names (`DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DB_POOL_MAX`, `DB_SSL`, `REDIS_SENTINELS`, `GIT_COMMIT`, `BUILD_VERSION`, `AUTH_SESSION_MAX_AGE_SECONDS`).
- **Error replies:** API errors use one `{ error, message }` shape with `Cache-Control: no-store`, and request bodies are read with core's `readBodyWithLimit` (rsch-301).
- **Sessions (BREAKING):** local and OIDC users share one server-side session system (core's session manager on the SQL store) replacing the signed local cookie and the own OIDC session table; the old `user_sessions` becomes `user_sessions_before_core`, so everyone signs in once more. Session lifetime is `AUTH_SESSION_MAX_AGE_SECONDS` (default 3600) and the secret is checked by core's `assertSecrets` (rsch-201).
- **MCP scopes:** `POST /api/mcp` runs through core's MCP handler, which enforces tool scopes and answers a refusal when `MCP_ENABLED=false` (rsch-302).
- **OIDC (BREAKING):** sign-in and token checks go through core's `createOidcHandlers`; group names match exactly, a user with no mapped group gets no role unless `OIDC_DEFAULT_ROLE` is set, `offline_access` is no longer requested, and the public address comes from `PUBLIC_URL` only (rsch-202).
- **RAG note writes:** idempotent writes use core's `idempotent` with `createSqlIdempotencyStore`; a reused key with different content answers 409 (rsch-308).
- **Local admin (BREAKING):** the break-glass admin needs `LOCAL_ADMIN_USERNAME` with `LOCAL_ADMIN_PASSWORD_HASH`; a set `LOCAL_ADMIN_PASSWORD` (or `_FILE`) stops the start with a message naming the hash variable. Users in the database count as a local user source for the start check (rsch-203).
- **Document paging:** `rsch_rag_get_document` sizes each page to fit core's MCP output budget (`MCP_MAX_OUTPUT_CHARS`) (rsch-303).
- **API keys (BREAKING):** local and `af_live_*` keys are checked with core's `authenticateApiKey` (central keys via `AF_KEYS_URL` and `AF_KEYS_INTROSPECT_TOKEN`); expiry of a stored row now applies to central keys too, and the service's own key cache is gone (rsch-204).
- **Refusals:** JSON refusals of the auth, keys and MCP routes use core's `apiError` (rsch-312).
- **OpenAPI:** core's routes come from core and every route file is listed once in `/api/openapi.json` (rsch-307).
- **MCP client:** external MCP servers are reached through core's guarded MCP client (`createMcpClient`, private egress, URLs checked first) and core's shared schema converter (rsch-304).

## Releases

Image tags of app version 1.12.2. Entries below cover their content.

| Image tag | Source | Notes |
|---|---|---|
| `0.3.2-ee6d744` (2026-12-24) | `ee6d744a703ee6579c5e473c9da3a60bef3afcef` | Health `revision` fix. CI run `51589788793` succeeded. Digest `sha256:53758fadbb4819f6541875090eec12a074b49b4cb2124b7750759202bade04d0`, job `job-82473ee2c36baffee26e12bbaa9164f8`, rollback target `0.3.2-412abbb`. |
| `0.3.2-412abbb` (2026-12-24) | `412abbb2843e6e96758b4a85d37039c2196e9bfe` | Merge of `2b07fcc` (rerank under load). CI run `51532973613` succeeded. Digest `sha256:bcd59d63788e87c6a910e147c2059643bd41fcd932790fba5408e167633302f5`, job `job-af5f78c08c6309af7254dd0e835fb4d3`, rollback target `0.3.2-e47bc6f`. |
| `0.3.2-e47bc6f` | `e47bc6f2260023df1d3739e1e3e9e208bbf626a4` | CI run `51516566183` succeeded. Digest `sha256:25281dacac1a9d8c04bf33a7ae93a81af3c6b9cfa459573978d95bc94078af8d`. |

Rerank latency of the `0.3.2-412abbb` code, measured live 2026-12-24 with `/api/web-search?limit=10&summarize=false`, one round per step:

| Requests at once | Median | Slowest | Result |
|---|---|---|---|
| 1 | 8.7 s | 8.7 s (single sample) | |
| 2 | 12.5 s | 15.9 s | |
| 4 | 17.9 s | 27.7 s | |
| 8 | 29.7 s | 47.1 s | 7 of 8 reranked. The eighth returned `busy` at 47.1 s. |

## [1.12.2] — Suite Alignment (`@agent-fabric/core@0.2.0` & `@agent-fabric/models@0.1.0`)

### Added
- **SuiteShell & Core UI Alignment:** Migrated root layout and navigation chrome to `<SuiteShell>` and `<ThemeProvider darkMode="class">` from `@agent-fabric/core/ui` with `/settings` route support.
- **Local User Management:** Wired `<LocalUsersPanel />` into `SettingsDialogue` for admin management of local accounts when local login is enabled.
- **Hardened Packaging & CI:** Added hardened `compose.yaml` (`cap_drop: [ALL]`, `no-new-privileges:true`, `read_only: true`, `tmpfs: [/tmp]`, required `AUTH_SESSION_SECRET` / `APP_ENCRYPTION_KEY`), `.env.example`, and `.github/workflows/ci.yml` (Node 26, typecheck, lint, test, build, `af-verify --checks ui --strict-ui-tokens --skip http`, and Docker build).

### Changed
- **Shared Suite Dependencies:** Aligned with `@agent-fabric/core@^0.2.0`, `@agent-fabric/models@^0.1.0`, and `@agent-fabric/verify@^0.2.0`.
- **UI Token Compliance:** Normalized all Tailwind color and size utilities across `src/app/` and `src/components/` to `@agent-fabric/core` design tokens (`af-light-*`, `af-dark-*`, `af-accent-*`, `af-status-*`).
- **Session Handling:** Updated `SuiteShell` user hydration to support both OIDC and local-auth sessions.

### Fixed
- **React 19 TypeScript Compatibility:** Resolved `useRef<HTMLInputElement | null>(null)` and symbol-to-string template literal errors in `MessageBox.tsx`, `Attach.tsx`, and `AttachSmall.tsx`.

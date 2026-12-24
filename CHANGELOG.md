# Changelog

All notable changes to `af-rsch` are documented in this file.

## [Unreleased]

### Fixed
- **Rerank under load:** each reranker target takes one request at a time per process and further calls wait in line; a call asks every free target at once and takes the first answer. A timeout now cools a target for 5 s, doubling per timeout in a row up to 180 s, instead of 180 s at once. `RERANK_BUDGET_MS` (default 20000) is now the limit for one request to one target, not the total; the new `RERANK_TOTAL_MS` (default 45000) bounds the caller including the wait, and running out reports `reason: "busy"` with no cooldown. The HTTP transport's own 15000 ms default no longer cuts a rerank request short.
- **Rerank time:** rerank requests are time-limited, targets with an open circuit breaker are skipped, and web and research search answers carry `reranked: false` with a `reason` when no rerank happened. New `RERANK_MAX_DOCS` (default 16) and `RERANK_MAX_DOC_CHARS` (default 450) settings size the request; the document limit decides what is scored, not what is returned. A failure that is not a timeout reports `failed`; `circuit_open` means every breaker was open and nothing was tried.
- **Duplicate web text:** `rsch_web_search` and REST `/api/web-search` omit `summary` unless the summarizer returned one (`snippet` is always kept). `rsch_web_fetch` with a `query` returns `excerpts` and an empty `markdown`; without a `query`, `markdown` is unchanged.
- **Search timeout message:** a timed-out search now says `no search engine answered, try again`.

### Changed
- **MCP tool names:** all 14 tools are now prefixed `rsch_` (for example `web_search` is `rsch_web_search`). `tools/list` shows only the new names; calls using the former names still work. Audit records use the new names.
- **Dependencies:** `@agent-fabric/core` and `@agent-fabric/verify` 0.3.2.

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

# Changelog

All notable changes to `af-rsch` are documented in this file.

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

## [Unreleased]

The version number is still 1.12.2; everything in this section is in image `0.3.2-ee6d744`.

### Fixed
- **Health revision:** all three Dockerfiles pass the build argument `GIT_COMMIT` into `APP_REVISION`, so `/api/health` `revision` reports the git SHA of the built source.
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

# Search API

Authenticate with a session, `af_rsch_live_*` key, or configured `af_live_*` key.

Call `POST /api/searches` with `rsch:search:read` scope.

Send `query` in every search request.

Set `optimizationMode` to `fast`, `speed`, `balanced`, `quality`, or `deep`.

Set `format` to `brief` or `full`.

Call `GET` or `POST /api/web-searches` for direct provider search.

Call `GET /api/v1/models` for model discovery: `rsch-assistant`, the search models below and one `af-rsch-rag:<collection slug>` for each collection the caller can read.

Call `POST /api/v1/chat/completions` for OpenAI-compatible completions. `model` picks what runs; without it, `af-rsch-balanced` runs.

| `model` | What runs |
| --- | --- |
| `af-rsch-fast`, `af-rsch-balanced`, `af-rsch-quality` | Search in that mode |
| `af-rsch-deep` | Deep research |
| `af-rsch-rag` | Search of the caller's Research KB |
| `af-rsch-rag:<collection slug>` | Search of one collection |
| `rsch-assistant` | The Assistant |

Every `/api/v1/*` call with an API key needs `rsch:data:read`. A chat completion with an `af-rsch-*` model, or with no model, also needs `rsch:research:run`; without both it answers `403`. `rsch-assistant` needs `rsch:data:read`. Its research tools also need `rsch:research:run` (see below).

Through the Assistant (`/api/assistant/*`), `rsch-assistant`, `/api/ag-ui` and the A2A `assistant` skill, an API key needs `rsch:research:run` in addition to the tool's data right for `rsch_research_search` (`rsch:data:read`) and `rsch_research_start` (`rsch:data:write`). Without it the tool call fails and no research starts. Signed-in users need no extra grant.

Call `GET /api/openapi.json` for the API specification.

Call `GET /.well-known/agent.json` for the A2A Agent Card.

Call `POST /api/a2a` for A2A v1.0.0 JSON-RPC ([A2A](A2A.md)).

Call `GET` or `POST /api/ag-ui` for AG-UI.

The OpenAI-compatible and AG-UI routes use `@agent-fabric/core` handlers, which own protocol error bodies and stream framing. The Assistant is served by `createServiceAgents`; for the `af-rsch-*` models af-rsch supplies authentication and research execution. The `af-rsch-*` models are temporary own code until core supports own model ids (af-core task `8b841eee-b2c7-4f83-9c60-e7a944ed14ce`).

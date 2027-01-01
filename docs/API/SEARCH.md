# Search API

Authenticate with a session, `af_rsch_live_*` key, or configured `af_live_*` key.

Call `POST /api/searches` with `rsch:search:read` scope.

Send `query` in every search request.

Set `optimizationMode` to `fast`, `speed`, `balanced`, `quality`, or `deep`.

Set `format` to `brief` or `full`.

Call `GET` or `POST /api/web-searches` for direct provider search.

Call `GET /api/v1/models` for virtual model discovery.

Call `POST /api/v1/chat/completions` for OpenAI-compatible completions.

Call `GET /api/openapi.json` for the API specification.

Call `GET /.well-known/agent.json` for the A2A Agent Card.

Call `POST /api/a2a` for A2A v1.0.0 JSON-RPC ([A2A](A2A.md)).

Call `GET` or `POST /api/ag-ui` for AG-UI.

The OpenAI-compatible and AG-UI routes delegate to `@agent-fabric/core/protocol` handlers. Core owns protocol error bodies and stream framing; af-rsch supplies authentication and research execution.

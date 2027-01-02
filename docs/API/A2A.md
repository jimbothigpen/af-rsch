# A2A API

`POST /api/a2a` speaks A2A v1.0.0 over JSON-RPC 2.0. The v0.3.0 method names are not accepted.

Authenticate with a session or an API key. The research skills and `GetTask` need `rsch:research:run`; the `assistant` skill needs `rsch:data:read`, and starts research or runs a research search for an API key only if the key also has `rsch:research:run`.

`GET /.well-known/agent-card.json` (also `/.well-known/agent.json`) returns the v1.0 Agent Card.

## Methods

| Method | What it does |
| --- | --- |
| `SendMessage` | With a research skill, starts a research job and returns `{ task }`; set `configuration.blocking` to wait for the result. |
| `SendStreamingMessage` | With a research skill or none, starts a research job and streams `task`, `statusUpdate` and `artifactUpdate` events. |
| `GetTask` | Returns the task for `params.id`. |

`message` needs `messageId`, `role: "ROLE_USER"` and `parts`, for example `[{ "text": "Compare Raft and Paxos" }]`.

Pick a skill with `metadata.skillId`: `assistant`, `web_research`, `deep_research`, `knowledge_synthesis` or `url_scrape`. Without one, `SendMessage` goes to the Assistant and `SendStreamingMessage` runs `deep_research`.

Research streaming is temporary own code until core supports streaming service skills (af-core task `8f325079-c53b-4c26-8fa8-813afc2d2cb0`).

A message with a `taskId` is rejected: tasks cannot be continued.

`CancelTask` and `ListTasks` answer `-32004`. `SubscribeToTask` answers `-32601`; follow a running job with `GET /api/jobs/{id}/stream`.

## Plan approval and cancel

Use the REST job control, `POST /api/jobs/{id}/control`, with `{ "action": "approve_plan" }` or `{ "action": "cancel" }`. The task id is the job id.

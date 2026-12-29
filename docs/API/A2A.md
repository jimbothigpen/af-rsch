# A2A API

`POST /api/a2a` speaks A2A v1.0.0 over JSON-RPC 2.0. The v0.3.0 method names are not accepted.

Authenticate with a session or an API key that has `rsch:research:run`.

`GET /.well-known/agent-card.json` (also `/.well-known/agent.json`) returns the v1.0 Agent Card.

## Methods

| Method | What it does |
| --- | --- |
| `SendMessage` | Starts a research job and returns `{ task }`. Set `configuration.blocking` to wait for the result. |
| `SendStreamingMessage` | Starts a research job and streams `task`, `statusUpdate` and `artifactUpdate` events. |
| `GetTask` | Returns the task for `params.id`. |

`message` needs `messageId`, `role: "ROLE_USER"` and `parts`, for example `[{ "text": "Compare Raft and Paxos" }]`.

Pick a skill with `metadata.skillId`; the default is `deep_research`.

A message with a `taskId` is rejected: tasks cannot be continued.

`CancelTask` and `ListTasks` answer `-32004`. `SubscribeToTask` answers `-32601`; follow a running job with `GET /api/jobs/{id}/stream`.

## Plan approval and cancel

Use the REST job control, `POST /api/jobs/{id}/control`, with `{ "action": "approve_plan" }` or `{ "action": "cancel" }`. The task id is the job id.

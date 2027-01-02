# Research job run files

Each deep-research job keeps one `brief.json` in core's run-folder file format
(`BriefFileSchema` of `@agent-fabric/core/agent`).

- `brief`: the research query and the caller's system instructions. Chat history is not included.
- `run`: the run record: job id, status, effort, times, settings, plan, subagents and source addresses.
  It is rewritten each time the job's status changes. It holds no report, notes or error text.

## Download

`GET /api/jobs/{id}/run-files/brief.json`, with a session or an API key with `rsch:search:read`.

- Only the job's owner gets the file. Other users, admins and other tenants get `403`.
- Without sign-in (open dev), jobs have no owner and the operator can download them.
- `404`: the job does not exist, or it was created before run files.

The file is stored in the database with the job's other artifacts. It needs no S3 and no Redis,
and it is deleted with the job.

## Secrets

The service writes no token or credential of its own into the file. In the caller's text and in
addresses, recognised keys and tokens are redacted, and address passwords and secret query
parameters are removed. Redaction is pattern based: a secret in plain prose can remain.

The service writes no `token`, `proxy.json` or `rpc.in` run file.

# Issue #33: durable failure state and structured error codes

Wire `claude_state` stays `idle | working | waiting`. Existing Android clients drop a session row when they see an unknown state, so failures travel as an optional `sessions[].last_failure` object rather than a new Claude state.

`last_failure` contains only `error_code`, optional bounded `retry_after_sec`, `occurred_at`, `sequence`, and optional `task_id`. Relay persists it in session snapshots so reconnect and resume can restore a missed failure. It clears when a new task starts, the session restarts or ends, or the 30-minute TTL expires.

`tool_failed` keeps the session `working` with a transient ERROR overlay and does not write `last_failure`. `task_failed` ends the task as `idle` and writes `last_failure`.

Allowlisted `error_code` values:

- `rate_limit`
- `quota_exceeded`
- `context_limit`
- `auth_error`
- `server_overloaded`
- `request_error`
- `unknown`

Claude `StopFailure` is normalized twice (`hook-adapter` then collector). The first pass maps the upstream enum and discards raw error text. The second pass keeps only a previously verified code. Codex `task_complete` errors emit `task_failed` with the mapped code. `turn_aborted` remains a neutral abort and does not write `last_failure`.

Android UI for these fields is a later change; this document covers the protocol, collector, and Relay contract only.

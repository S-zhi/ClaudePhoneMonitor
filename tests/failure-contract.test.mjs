import assert from "node:assert/strict";
import test from "node:test";
import { validateEventEnvelope, validateSnapshot } from "../packages/protocol/src/index.ts";
import { normalizeHookEvent } from "../services/collector/src/normalize.ts";
import { parseCodexLifecycleLine } from "../services/collector/src/codex-normalizer.ts";
import { Relay } from "../services/relay/src/relay.ts";

test("two-pass Claude StopFailure stays wire-safe through protocol validation and Relay snapshots", () => {
  const first = normalizeHookEvent({
    hook_event_name: "StopFailure",
    session_id: "session-1",
    task_id: "task-1",
    error: "rate_limit",
    error_details: "429 /Users/alice/private",
    last_assistant_message: "API Error: Rate limit reached",
    retry_after_sec: 12,
  }, { now: new Date("2026-10-02T00:00:00.000Z") });
  const second = normalizeHookEvent(first, { now: new Date("2026-10-02T00:00:00.000Z") });
  assert.deepEqual(second?.payload, { error_code: "rate_limit", retry_after_sec: 12 });
  const envelope = {
    type: "event",
    schema_version: 1,
    event_id: "evt-fail",
    installation_id: "install-1",
    session_id: "session-1",
    task_id: "task-1",
    sequence: 2,
    occurred_at: "2026-10-02T00:00:00.000Z",
    event_type: "task_failed",
    payload: second.payload,
  };
  assert.equal(validateEventEnvelope(envelope).success, true);
  assert.equal(JSON.stringify(envelope).includes("API Error"), false);
  assert.equal(JSON.stringify(envelope).includes("/Users/alice"), false);

  const relay = new Relay({
    autoStart: false,
    now: () => new Date("2026-10-02T00:00:01.000Z"),
    config: { authMode: "development" },
  });
  const collector = relay.connect({ gateway: "collector", installation_id: "install-1", transport: { send() {} } });
  try {
    relay.receive(collector.connection_id, JSON.stringify({
      ...envelope, event_id: "evt-start", sequence: 1, event_type: "task_started", payload: {},
    }));
    relay.receive(collector.connection_id, JSON.stringify(envelope));
    const snapshot = {
      type: "snapshot",
      schema_version: 1,
      ...relay.snapshot("install-1"),
    };
    assert.equal(validateSnapshot(snapshot).success, true);
    assert.equal(snapshot.sessions[0].claude_state, "idle");
    assert.equal(snapshot.sessions[0].last_failure.error_code, "rate_limit");
    assert.equal(JSON.stringify(snapshot).includes("API Error"), false);
  } finally {
    relay.stop();
  }
});

test("Codex typed errors become task_failed codes while turn_aborted stays a neutral abort", () => {
  const overloaded = parseCodexLifecycleLine(JSON.stringify({
    type: "event_msg",
    payload: { type: "task_complete", turn_id: "018f1f5e-7b2c-7abc-8def-0123456789ac", error: { codex_error_info: "server_overloaded", message: "PRIVATE" } },
  }), Date.now(), "a".repeat(64));
  assert.equal(overloaded?.kind, "task_complete");
  assert.equal(overloaded && overloaded.kind === "task_complete" ? overloaded.errorKind : undefined, "server_overloaded");

  const quota = parseCodexLifecycleLine(JSON.stringify({
    type: "event_msg",
    payload: { type: "task_complete", turn_id: "018f1f5e-7b2c-7abc-8def-0123456789ac", error: { codex_error_info: "usage_limit_exceeded", message: "PRIVATE" } },
  }), Date.now(), "a".repeat(64));
  assert.equal(quota && quota.kind === "task_complete" ? quota.errorKind : undefined, "quota_exceeded");

  const aborted = parseCodexLifecycleLine(JSON.stringify({
    type: "event_msg",
    payload: { type: "turn_aborted", turn_id: "018f1f5e-7b2c-7abc-8def-0123456789ac", reason: "PRIVATE" },
  }), Date.now(), "a".repeat(64));
  assert.equal(aborted?.kind, "turn_aborted");
});

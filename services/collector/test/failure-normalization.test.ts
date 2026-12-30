import assert from "node:assert/strict";
import test from "node:test";
import { normalizeHookEvent } from "../src/normalize.ts";
import { isSafeEventPayload } from "../src/types.ts";
import { Collector } from "../src/collector.ts";

const now = new Date("2026-10-02T11:00:00.000Z");

const CLAUDE_CASES: Array<[string, string]> = [
  ["rate_limit", "rate_limit"],
  ["billing_error", "quota_exceeded"],
  ["account_on_hold", "quota_exceeded"],
  ["max_output_tokens", "context_limit"],
  ["authentication_failed", "auth_error"],
  ["oauth_org_not_allowed", "auth_error"],
  ["cloud_credential_error", "auth_error"],
  ["server_error", "server_overloaded"],
  ["overloaded", "server_overloaded"],
  ["invalid_request", "request_error"],
  ["model_not_found", "request_error"],
  ["unknown", "unknown"],
  ["not-a-real-enum", "unknown"],
];

test("StopFailure maps upstream enums in the first pass and drops raw error text", () => {
  for (const [upstream, error_code] of CLAUDE_CASES) {
    const first = normalizeHookEvent({
      hook_event_name: "StopFailure",
      session_id: "s1",
      task_id: "task-1",
      error: upstream,
      error_details: "429 Too Many Requests /Users/alice/secret",
      last_assistant_message: "API Error: Rate limit reached sk-secret-value",
      retry_after_sec: 45,
      prompt: "PRIVATE_PROMPT",
    }, { now });
    assert.ok(first, upstream);
    assert.equal(first.event_type, "task_failed");
    assert.deepEqual(first.payload, { error_code, retry_after_sec: 45 });
    assert.equal(isSafeEventPayload(first.payload), true);
    const serialized = JSON.stringify(first);
    for (const secret of ["PRIVATE_PROMPT", "API Error", "sk-secret-value", "/Users/alice/secret", "error_details", "last_assistant_message"]) {
      assert.equal(serialized.includes(secret), false, secret);
    }
    const second = normalizeHookEvent(first, { now });
    assert.deepEqual(second, first, "collector second pass preserves the verified error_code");
  }
});

test("second-pass normalization rejects unverified error_code values and raw error objects", () => {
  const forged = normalizeHookEvent({
    event_type: "task_failed",
    session_id: "s1",
    payload: { error_code: "API Error: Rate limit reached", retry_after_sec: 12, error: "secret" },
  }, { now });
  assert.equal(forged?.payload.error_code, "unknown");
  assert.equal(forged?.payload.retry_after_sec, 12);
  assert.equal(JSON.stringify(forged).includes("API Error"), false);

  const unbounded = normalizeHookEvent({
    hook_event_name: "StopFailure",
    session_id: "s1",
    error: "rate_limit",
    retry_after_sec: 9_999_999,
  }, { now });
  assert.deepEqual(unbounded?.payload, { error_code: "rate_limit" });
});

test("tool_failed does not invent a durable failure code from tool output", () => {
  const failed = normalizeHookEvent({
    hook_event_name: "PostToolUseFailure",
    session_id: "s1",
    tool_name: "Bash",
    error: "rate_limit",
    stderr: "PRIVATE_STDERR",
    tool_response: { error: "PRIVATE_ERROR" },
  }, { now });
  assert.equal(failed?.event_type, "tool_failed");
  assert.deepEqual(failed?.payload, { tool_name: "Bash" });
  assert.equal(JSON.stringify(failed).includes("PRIVATE"), false);
});

test("collector wire envelopes keep only allowlisted failure metadata", async () => {
  let sequence = 0;
  const queued: unknown[] = [];
  const collector = new Collector({
    installationId: "installation-1",
    sequence: { next: async () => ++sequence, current: () => sequence },
    outbox: {
      enqueue: async (input) => { queued.push(input.payload); return input as never; },
      peek: async () => [], ack: async () => true, retry: async () => true,
      size: async () => 0, clear: async () => undefined,
    },
    now: () => now,
  });
  const envelope = await collector.ingestHook({
    hook_event_name: "StopFailure",
    session_id: "s1",
    error: "billing_error",
    last_assistant_message: "quota exhausted for /Users/alice",
  });
  assert.equal(envelope?.event_type, "task_failed");
  assert.deepEqual(envelope?.payload, { error_code: "quota_exceeded" });
  assert.equal(JSON.stringify(queued).includes("/Users/alice"), false);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Relay } from "../src/relay.js";
import { InMemoryRelayRepository, SqliteRelayRepository, type RelayRepository } from "../src/repository.js";
import { LAST_FAILURE_TTL_MS } from "../src/types.js";
import type { EventEnvelope, ServerMessage } from "../src/types.js";

function event(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    type: "event",
    schema_version: 1,
    event_id: "event-1",
    installation_id: "install-1",
    session_id: "session-1",
    sequence: 1,
    occurred_at: "2026-10-02T00:00:00.000Z",
    event_type: "session_started",
    payload: {},
    ...overrides,
  };
}

function messages(): ServerMessage[] {
  return [];
}

for (const storage of ["memory", "sqlite"] as const) {
  test(`${storage}: tool_failed keeps working and does not write last_failure`, () => {
    const directory = mkdtempSync(join(tmpdir(), "relay-tool-failed-"));
    const repository: RelayRepository = storage === "sqlite"
      ? new SqliteRelayRepository(join(directory, "relay.sqlite"))
      : new InMemoryRelayRepository();
    try {
      repository.recordEvent(event({ event_type: "task_started", task_id: "task-1" }), "2026-10-02T00:00:00.000Z");
      repository.recordEvent(event({
        event_id: "tool-fail", sequence: 2, event_type: "tool_failed", task_id: "task-1",
        occurred_at: "2026-10-02T00:00:01.000Z", payload: { tool_name: "Bash", error_code: "unknown" },
      }), "2026-10-02T00:00:01.000Z");
      const row = repository.getInstallationState("install-1", "2026-10-02T00:00:01.000Z")?.sessions?.[0];
      assert.equal(row?.claude_state, "working");
      assert.equal(row?.last_failure, undefined);
      assert.equal(repository.getInstallationState("install-1", "2026-10-02T00:00:01.000Z")?.claude_state, "working");
    } finally {
      repository.close?.();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test(`${storage}: last_failure survives snapshot reads and clears on a new task, session end, or TTL`, () => {
    const directory = mkdtempSync(join(tmpdir(), "relay-last-failure-"));
    const path = join(directory, "relay.sqlite");
    let repository: RelayRepository = storage === "sqlite" ? new SqliteRelayRepository(path) : new InMemoryRelayRepository();
    try {
      repository.recordEvent(event({ event_type: "task_started", task_id: "task-1" }), "2026-10-02T00:00:00.000Z");
      repository.recordEvent(event({
        event_id: "fail-1", sequence: 2, event_type: "task_failed", task_id: "task-1",
        occurred_at: "2026-10-02T00:00:05.000Z",
        payload: { error_code: "rate_limit", retry_after_sec: 30 },
      }), "2026-10-02T00:00:05.000Z");
      const failed = repository.getInstallationState("install-1", "2026-10-02T00:00:05.000Z")?.sessions?.[0];
      assert.equal(failed?.claude_state, "idle");
      assert.deepEqual(failed?.last_failure, {
        error_code: "rate_limit",
        retry_after_sec: 30,
        occurred_at: "2026-10-02T00:00:05.000Z",
        sequence: 2,
        task_id: "task-1",
      });

      if (storage === "sqlite") {
        repository.close?.();
        repository = new SqliteRelayRepository(path);
        assert.equal(repository.getInstallationState("install-1", "2026-10-02T00:00:06.000Z")?.sessions?.[0]?.last_failure?.error_code, "rate_limit");
      }

      const expiredAt = new Date(Date.parse("2026-10-02T00:00:05.000Z") + LAST_FAILURE_TTL_MS + 1).toISOString();
      assert.equal(repository.getInstallationState("install-1", expiredAt)?.sessions?.[0]?.last_failure, undefined);

      repository.recordEvent(event({
        event_id: "restart", sequence: 3, event_type: "task_started", task_id: "task-2",
        occurred_at: "2026-10-02T00:00:10.000Z",
      }), "2026-10-02T00:00:10.000Z");
      assert.equal(repository.getInstallationState("install-1", "2026-10-02T00:00:10.000Z")?.sessions?.[0]?.last_failure, undefined);

      repository.recordEvent(event({
        event_id: "fail-2", sequence: 4, event_type: "task_failed", task_id: "task-2",
        occurred_at: "2026-10-02T00:00:11.000Z", payload: { error_code: "quota_exceeded" },
      }), "2026-10-02T00:00:11.000Z");
      repository.recordEvent(event({
        event_id: "ended", sequence: 5, event_type: "session_ended",
        occurred_at: "2026-10-02T00:00:12.000Z",
      }), "2026-10-02T00:00:12.000Z");
      assert.equal(repository.getInstallationState("install-1", "2026-10-02T00:00:12.000Z")?.sessions?.length ?? 0, 0);
    } finally {
      repository.close?.();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("relay ingress rejects invalid error_code values and reconnect snapshots replay last_failure", () => {
  const relay = new Relay({
    autoStart: false,
    now: () => new Date("2026-10-02T00:00:05.000Z"),
    config: { authMode: "development" },
  });
  const collectorMessages = messages();
  const phoneMessages = messages();
  const collector = relay.connect({
    gateway: "collector", installation_id: "install-1",
    transport: { send: (message) => collectorMessages.push(message) },
  });
  const phone = relay.connect({
    gateway: "android", installation_id: "install-1",
    transport: { send: (message) => phoneMessages.push(message) },
  });
  try {
    relay.receive(collector.connection_id, JSON.stringify(event({
      event_type: "task_started", task_id: "task-1", payload: {},
    })));
    relay.receive(collector.connection_id, JSON.stringify(event({
      event_id: "bad-code", sequence: 2, event_type: "task_failed", task_id: "task-1",
      occurred_at: "2026-10-02T00:00:04.000Z",
      payload: { error_code: "API Error: Rate limit reached", retry_after_sec: 10 },
    })));
    const rejected = collectorMessages.filter((message) => message.type === "event_ack").at(-1);
    assert.ok(rejected && rejected.type === "event_ack");
    assert.equal(rejected.accepted, false);
    assert.equal(relay.repository.findEvent("bad-code"), undefined);

    relay.receive(collector.connection_id, JSON.stringify(event({
      event_id: "fail-ok", sequence: 2, event_type: "task_failed", task_id: "task-1",
      occurred_at: "2026-10-02T00:00:05.000Z",
      payload: { error_code: "server_overloaded", retry_after_sec: 20 },
    })));
    const snapshot = relay.snapshot("install-1");
    assert.equal(snapshot.sessions?.[0]?.claude_state, "idle");
    assert.deepEqual(snapshot.sessions?.[0]?.last_failure, {
      error_code: "server_overloaded",
      retry_after_sec: 20,
      occurred_at: "2026-10-02T00:00:05.000Z",
      sequence: 2,
      task_id: "task-1",
    });

    phoneMessages.length = 0;
    relay.receive(phone.connection_id, JSON.stringify({
      type: "resume", schema_version: 1, installation_id: "install-1", last_sequence: 0,
    }));
    const replayed = phoneMessages.find((message) => message.type === "snapshot");
    assert.ok(replayed && replayed.type === "snapshot");
    assert.equal(replayed.sessions?.[0]?.last_failure?.error_code, "server_overloaded");

    relay.receive(collector.connection_id, JSON.stringify(event({
      event_id: "tool-fail", sequence: 3, event_type: "tool_failed",
      occurred_at: "2026-10-02T00:00:06.000Z",
      payload: { error_code: "not-allowed" },
    })));
    const toolRejected = collectorMessages.filter((message) => message.type === "event_ack").at(-1);
    assert.ok(toolRejected && toolRejected.type === "event_ack");
    assert.equal(toolRejected.accepted, false);
  } finally {
    relay.stop();
  }
});

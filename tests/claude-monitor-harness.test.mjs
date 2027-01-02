import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCollectorRuntime } from "../services/collector/src/cli.ts";
import { createRelayServer } from "../services/relay/src/server.ts";
import { loadConfig } from "../services/relay/src/config.ts";
import { JsonLogger } from "../services/relay/src/logger.ts";
import { Relay } from "../services/relay/src/relay.ts";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PRIVATE = "PRIVATE_CLAUDE_TRANSCRIPT_BODY_/Users/alice/secret";

async function waitFor(predicate, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(50);
  }
  throw new Error("claude_monitor_harness_timeout");
}

function userPrompt(sessionId, promptId) {
  return JSON.stringify({
    type: "user", sessionId, promptId, timestamp: new Date().toISOString(),
    cwd: "/Users/alice/secret", message: { role: "user", content: PRIVATE },
  });
}
function assistantWorking(sessionId, promptId) {
  return JSON.stringify({
    type: "assistant", sessionId, promptId, timestamp: new Date().toISOString(),
    message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", name: "Read", input: { file_path: "/Users/alice/secret" } }] },
  });
}
function assistantDone(sessionId, promptId) {
  return JSON.stringify({
    type: "assistant", sessionId, promptId, timestamp: new Date().toISOString(),
    message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: PRIVATE }] },
  });
}

test("collector startup adopts an already-working Claude session into the relay snapshot", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "claude-monitor-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const projectsRoot = join(root, "projects", "demo");
  await mkdir(projectsRoot, { recursive: true });
  const sessionId = randomUUID();
  const promptId = randomUUID();
  const transcript = join(projectsRoot, `${sessionId}.jsonl`);
  await writeFile(transcript, `${userPrompt(sessionId, promptId)}\n${assistantWorking(sessionId, promptId)}\n`);

  const config = loadConfig({}, {
    host: "127.0.0.1", port: 0, authMode: "development",
    staleAfterMs: 60_000, offlineAfterMs: 120_000, bookkeepingIntervalMs: 60_000, heartbeatIntervalMs: 60_000,
  });
  const relayLogger = new JsonLogger({ sink: () => undefined });
  const relay = new Relay({ config, logger: relayLogger });
  const server = createRelayServer({ relay, logger: relayLogger });
  await server.app.listen({ host: config.host, port: config.port });
  const address = server.app.server.address();
  assert.ok(address && typeof address === "object");
  const installationId = `claude-adopt-${randomUUID()}`;
  const snapshots = [];
  const phone = new WebSocket(`ws://127.0.0.1:${address.port}/ws/android`);
  phone.addEventListener("message", (message) => {
    try {
      const value = JSON.parse(String(message.data));
      const snapshot = value.type === "hello_ack" ? value.snapshot : value;
      if (snapshot?.type === "snapshot") snapshots.push(snapshot);
    } catch { /* ignore malformed observer frames */ }
  });
  await waitFor(() => phone.readyState === WebSocket.OPEN);
  phone.send(JSON.stringify({ type: "hello", schema_version: 1, role: "phone", installation_id: installationId, client_id: "claude-adopt-phone" }));
  phone.send(JSON.stringify({ type: "subscribe", schema_version: 1, installation_id: installationId }));

  const runtime = await createCollectorRuntime({
    dataDir: join(root, "collector"),
    socketPath: join(root, "collector.sock"),
    relayUrl: `ws://127.0.0.1:${address.port}/ws/collector`,
    installationId,
    watchClaude: true,
    watchCodex: false,
    watchUsage: false,
    claudeProjectsRoot: join(root, "projects"),
    claudeCheckpointFile: join(root, "collector", "claude-checkpoint.json"),
  });

  try {
    const working = await waitFor(() => {
      const snapshot = relay.snapshot(installationId);
      return snapshot.sessions?.some((session) => session.session_id === sessionId && session.claude_state === "working")
        ? snapshot : undefined;
    });
    assert.equal(working.claude_state, "working");
    const unauthenticated = await fetch(`http://127.0.0.1:${address.port}/v1/snapshot?installation_id=${encodeURIComponent(installationId)}`);
    assert.equal(unauthenticated.status, 401);
    const pairingResponse = await fetch(`http://127.0.0.1:${address.port}/v1/pairing`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ installation_id: installationId, relay_url: `http://127.0.0.1:${address.port}` }),
    });
    assert.equal(pairingResponse.status, 201);
    const pairing = await pairingResponse.json();
    const claimedResponse = await fetch(`http://127.0.0.1:${address.port}/v1/pairing/${pairing.pairing_id}/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: pairing.code, device_name: "claude-adopt-http" }),
    });
    assert.equal(claimedResponse.status, 200);
    const claimed = await claimedResponse.json();
    const authorized = await fetch(`http://127.0.0.1:${address.port}/v1/snapshot?installation_id=${encodeURIComponent(installationId)}`, {
      headers: { authorization: `Bearer ${claimed.android_token}` },
    });
    assert.equal(authorized.status, 200);
    const authorizedBody = await authorized.json();
    assert.equal(authorizedBody.snapshots?.[0]?.sessions?.some((session) => session.session_id === sessionId && session.claude_state === "working"), true);
    const wire = JSON.stringify({ snapshots, authorizedBody, events: relay.repository.listEventsAfter(installationId, -1) });
    assert.equal(wire.includes(PRIVATE), false);
    assert.equal(wire.includes("/Users/alice/secret"), false);
    assert.equal(wire.includes(claimed.android_token), false);

    phone.close();
    const resumed = [];
    const phone2 = new WebSocket(`ws://127.0.0.1:${address.port}/ws/android`);
    phone2.addEventListener("message", (message) => {
      try {
        const value = JSON.parse(String(message.data));
        if (value?.type === "snapshot") resumed.push(value);
      } catch { /* ignore */ }
    });
    await waitFor(() => phone2.readyState === WebSocket.OPEN);
    phone2.send(JSON.stringify({ type: "hello", schema_version: 1, role: "phone", installation_id: installationId, client_id: "claude-adopt-phone-2" }));
    phone2.send(JSON.stringify({ type: "subscribe", schema_version: 1, installation_id: installationId, last_sequence: working.last_sequence }));
    const restored = await waitFor(() => resumed.find((snapshot) =>
      snapshot.sessions?.some((session) => session.session_id === sessionId && session.claude_state === "working")));
    assert.equal(restored.sessions.filter((session) => session.session_id === sessionId).length, 1);

    await appendFile(transcript, `${assistantDone(sessionId, promptId)}\n`);
    await waitFor(async () => {
      await runtime.claudeWatcher?.pollOnce();
      return relay.snapshot(installationId).sessions?.some((session) =>
        session.session_id === sessionId && session.claude_state === "idle");
    });
    phone2.close();
  } finally {
    await runtime.stop();
    await server.app.close();
  }
});

test("finished Claude transcripts are not revived when the collector starts later", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "claude-monitor-done-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const projectsRoot = join(root, "projects", "demo");
  await mkdir(projectsRoot, { recursive: true });
  const sessionId = randomUUID();
  const promptId = randomUUID();
  await writeFile(join(projectsRoot, `${sessionId}.jsonl`), `${userPrompt(sessionId, promptId)}\n${assistantDone(sessionId, promptId)}\n`);

  const runtime = await createCollectorRuntime({
    dataDir: join(root, "collector"),
    socketPath: join(root, "collector.sock"),
    installationId: "claude-finished-fixture",
    watchClaude: true,
    watchCodex: false,
    watchUsage: false,
    claudeProjectsRoot: join(root, "projects"),
  });
  try {
    const events = (await runtime.outbox.snapshot()).map((record) => record.payload).filter((payload) => payload.type === "event");
    assert.deepEqual(events, []);
  } finally {
    await runtime.stop();
  }
});

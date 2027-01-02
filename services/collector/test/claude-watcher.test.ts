import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { claudeEvent, parseClaudeLifecycleLine, reduceClaudeLifecycle } from "../src/claude-normalizer.ts";
import { normalizeHookEvent } from "../src/normalize.ts";
import { ClaudeSessionWatcher, type ClaudeWatcherOptions } from "../src/claude-watcher.ts";
import { SessionActivityIndex } from "../src/session-sync.ts";
import type { NormalizedHookEvent } from "../src/types.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const SESSION_DONE = "22222222-2222-4222-8222-222222222222";
const SESSION_STALE = "33333333-3333-4333-8333-333333333333";
const PROMPT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PRIVATE = "PRIVATE_PROMPT_DO_NOT_EXPORT /Users/alice/secret-project sk-ant-secret";

function userPrompt(sessionId = SESSION, promptId = PROMPT, text = PRIVATE): string {
  return JSON.stringify({
    type: "user",
    sessionId,
    promptId,
    timestamp: new Date().toISOString(),
    cwd: "/Users/alice/secret-project",
    message: { role: "user", content: text },
  });
}

function assistantTool(sessionId = SESSION, promptId = PROMPT): string {
  return JSON.stringify({
    type: "assistant",
    sessionId,
    promptId,
    timestamp: new Date().toISOString(),
    cwd: "/Users/alice/secret-project",
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "cat /Users/alice/secret-project/file" } }],
    },
  });
}

function assistantDone(sessionId = SESSION, promptId = PROMPT): string {
  return JSON.stringify({
    type: "assistant",
    sessionId,
    promptId,
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: PRIVATE }],
    },
  });
}

function assistantAsk(sessionId = SESSION, promptId = PROMPT): string {
  return JSON.stringify({
    type: "assistant",
    sessionId,
    promptId,
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: { questions: [PRIVATE] } }],
    },
  });
}

async function fixture(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-watcher-test-"));
  const projectsRoot = path.join(root, "projects");
  await fs.mkdir(path.join(projectsRoot, "demo"), { recursive: true });
  const checkpointFile = path.join(root, "state", "checkpoint.json");
  const events: NormalizedHookEvent[] = [];
  const options: ClaudeWatcherOptions = {
    projectsRoot,
    checkpointFile,
    emit: async (event) => { events.push(event); },
    pollIntervalMs: 60_000,
  };
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  return { root, projectsRoot, checkpointFile, events, options };
}

test("Claude transcript parser keeps only allowlisted lifecycle metadata", () => {
  const started = parseClaudeLifecycleLine(userPrompt());
  assert.equal(started?.kind, "task_started");
  assert.equal(started?.sessionId, SESSION);
  assert.equal(started?.taskId, PROMPT);
  const working = parseClaudeLifecycleLine(assistantTool());
  assert.equal(working?.kind, "working");
  assert.equal(working?.toolName, "Bash");
  const waiting = parseClaudeLifecycleLine(assistantAsk());
  assert.equal(waiting?.kind, "waiting");
  assert.equal(waiting?.waitingReason, "question");
  const finished = parseClaudeLifecycleLine(assistantDone());
  assert.equal(finished?.kind, "task_finished");
  const projection = [userPrompt(), assistantTool(), assistantDone()]
    .map((line) => parseClaudeLifecycleLine(line)!)
    .reduce((state, record) => reduceClaudeLifecycle(state, record), undefined as ReturnType<typeof reduceClaudeLifecycle>);
  assert.equal(projection?.state, "idle");
  const wire = JSON.stringify([started, working, waiting, finished, projection]);
  for (const secret of [PRIVATE, "/Users/alice/secret-project", "cat /Users/alice", "sk-ant-secret"]) {
    assert.equal(wire.includes(secret), false, secret);
  }
});

test("MCP tool names collapse to mcp and never appear on the wire", () => {
  const raw = "mcp__secret_server__secret_tool";
  const parsed = parseClaudeLifecycleLine(JSON.stringify({
    type: "assistant",
    sessionId: SESSION,
    promptId: PROMPT,
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_mcp", name: raw, input: { token: PRIVATE } }],
    },
  }));
  assert.equal(parsed?.kind, "working");
  assert.equal(parsed?.toolName, "mcp");
  const projection = reduceClaudeLifecycle(undefined, parsed!);
  const event = claudeEvent("waiting", { ...projection!, waitingReason: "permission", toolName: parsed?.toolName }, parsed!.occurredAt);
  const wire = JSON.stringify([parsed, projection, event]);
  assert.equal(wire.includes(raw), false);
  assert.equal(wire.includes("secret_server"), false);
  assert.equal(wire.includes("secret_tool"), false);
  assert.equal(event.payload.tool_name, "mcp");
});

test("Claude transcript IDs escape the reserved codex namespace like hook normalization", () => {
  const collidingSession = "codex:sess:source-value";
  const collidingTask = "codex:turn:task-value";
  const parsed = parseClaudeLifecycleLine(JSON.stringify({
    type: "user",
    sessionId: collidingSession,
    promptId: collidingTask,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: PRIVATE },
  }));
  const hook = normalizeHookEvent({
    hook_event_name: "UserPromptSubmit",
    session_id: collidingSession,
    task_id: collidingTask,
  });
  const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
  assert.equal(parsed?.sessionId, `claude:session:${hash(collidingSession)}`);
  assert.equal(parsed?.taskId, `claude:task:${hash(collidingTask)}`);
  assert.equal(parsed?.sessionId, hook?.session_id);
  assert.equal(parsed?.taskId, hook?.task_id);
});

test("startup adopts a previously started working session from a tail snapshot", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.projectsRoot, "demo", `${SESSION}.jsonl`);
  await fs.writeFile(file, `${userPrompt()}\n${assistantTool()}\n`);
  const watcher = new ClaudeSessionWatcher(f.options);
  await watcher.start();
  assert.deepEqual(f.events.map((event) => event.event_type), ["session_started", "task_started"]);
  assert.equal(f.events[0]?.session_id, SESSION);
  assert.equal(f.events[1]?.task_id, PROMPT);
  const serialized = JSON.stringify(f.events);
  for (const secret of [PRIVATE, "/Users/alice/secret-project", "command"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  await watcher.stop();
});

test("finished, stale, and idle transcripts are not adopted as working", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.projectsRoot, "demo", `${SESSION_DONE}.jsonl`), `${userPrompt(SESSION_DONE)}\n${assistantDone(SESSION_DONE)}\n`);
  const staleFile = path.join(f.projectsRoot, "demo", `${SESSION_STALE}.jsonl`);
  await fs.writeFile(staleFile, `${userPrompt(SESSION_STALE)}\n${assistantTool(SESSION_STALE)}\n`);
  const staleTime = new Date(Date.now() - 31 * 60 * 1000);
  await fs.utimes(staleFile, staleTime, staleTime);
  const watcher = new ClaudeSessionWatcher({ ...f.options, staleAfterMs: 30 * 60 * 1000 });
  await watcher.start();
  assert.deepEqual(f.events, []);
  await watcher.stop();
});

test("adopted sessions continue to emit later finish events without duplicating adoption", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.projectsRoot, "demo", `${SESSION}.jsonl`);
  await fs.writeFile(file, `${userPrompt()}\n${assistantTool()}\n`);
  const watcher = new ClaudeSessionWatcher(f.options);
  await watcher.start();
  assert.equal(f.events.filter((event) => event.event_type === "task_started").length, 1);
  await fs.appendFile(file, `${assistantDone()}\n`);
  await watcher.pollOnce();
  assert.deepEqual(f.events.map((event) => event.event_type), ["session_started", "task_started", "task_finished"]);
  await watcher.pollOnce();
  assert.equal(f.events.filter((event) => event.event_type === "task_finished").length, 1);
  await watcher.stop();
});

test("restart rehydrate and repeated polls stay idempotent", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.projectsRoot, "demo", `${SESSION}.jsonl`);
  await fs.writeFile(file, `${userPrompt()}\n${assistantTool()}\n`);
  const first = new ClaudeSessionWatcher(f.options);
  await first.start();
  await first.stop();
  const checkpoint = await fs.readFile(f.checkpointFile, "utf8");
  assert.equal(checkpoint.includes(PRIVATE), false);
  assert.equal(checkpoint.includes("/Users/alice"), false);
  assert.equal(checkpoint.includes(SESSION), false);
  f.events.length = 0;
  const restarted = new ClaudeSessionWatcher(f.options);
  await restarted.start();
  assert.deepEqual(f.events.map((event) => event.event_type), ["task_started"]);
  await restarted.pollOnce();
  assert.equal(f.events.filter((event) => event.event_type === "session_started").length, 0);
  assert.equal(f.events.filter((event) => event.event_type === "task_started").length, 1);
  await restarted.stop();
});

test("waiting sessions are adopted as waiting rather than finished", async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.projectsRoot, "demo", `${SESSION}.jsonl`), `${userPrompt()}\n${assistantAsk()}\n`);
  const watcher = new ClaudeSessionWatcher(f.options);
  await watcher.start();
  assert.deepEqual(f.events.map((event) => event.event_type), ["session_started", "task_started", "waiting"]);
  assert.equal(f.events[2]?.payload.reason, "question");
  await watcher.stop();
});

test("hook activity suppresses duplicate watcher adoption for the same live task", () => {
  const index = new SessionActivityIndex();
  index.note({ event_type: "session_started", session_id: SESSION, occurred_at: new Date().toISOString(), payload: {} });
  index.note({ event_type: "task_started", session_id: SESSION, task_id: PROMPT, occurred_at: new Date().toISOString(), payload: {} });
  assert.equal(index.shouldEmitFromWatcher({ event_type: "session_started", session_id: SESSION, occurred_at: new Date().toISOString(), payload: {} }), false);
  assert.equal(index.shouldEmitFromWatcher({ event_type: "task_started", session_id: SESSION, task_id: PROMPT, occurred_at: new Date().toISOString(), payload: {} }), false);
  assert.equal(index.shouldEmitFromWatcher({ event_type: "task_finished", session_id: SESSION, task_id: PROMPT, occurred_at: new Date().toISOString(), payload: {} }), true);
  index.note({ event_type: "tool_failed", session_id: SESSION, task_id: PROMPT, occurred_at: new Date().toISOString(), payload: {} });
  assert.equal(index.shouldEmitFromWatcher({ event_type: "task_started", session_id: SESSION, task_id: PROMPT, occurred_at: new Date().toISOString(), payload: {} }), false);
  assert.equal(index.shouldEmitFromWatcher({ event_type: "task_finished", session_id: SESSION, task_id: PROMPT, occurred_at: new Date().toISOString(), payload: {} }), true);
});

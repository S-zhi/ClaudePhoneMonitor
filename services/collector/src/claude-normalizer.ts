import { escapeClaudeIdentifier, isSafeIdentifier, nativeInteractionReason, normalizeToolName } from "./normalize.js";
import type { EventType, NormalizedHookEvent, SessionKind, WaitingReason } from "./types.js";

const MAX_TIMESTAMP_SKEW_MS = 366 * 24 * 60 * 60 * 1000;
const MIN_TIMESTAMP_MS = Date.UTC(2000, 0, 1);

export type ClaudeLifecycleKind =
  | "ignored"
  | "task_started"
  | "working"
  | "waiting"
  | "task_finished"
  | "task_failed";

export interface ClaudeLifecycleRecord {
  kind: ClaudeLifecycleKind;
  sessionId?: string;
  taskId?: string;
  sessionKind?: SessionKind;
  occurredAt: string;
  waitingReason?: WaitingReason;
  toolName?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function timestamp(value: unknown, nowMs: number): string {
  if (typeof value !== "string" || value.length > 64) return new Date(nowMs).toISOString();
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < MIN_TIMESTAMP_MS || parsed > nowMs + MAX_TIMESTAMP_SKEW_MS) {
    return new Date(nowMs).toISOString();
  }
  return new Date(parsed).toISOString();
}

function contentBlocks(message: Record<string, unknown> | undefined): Array<Record<string, unknown>> {
  if (!message) return [];
  const content = message.content;
  if (!Array.isArray(content)) return [];
  return content.filter(isRecord);
}

function blockTypes(blocks: Array<Record<string, unknown>>): Set<string> {
  return new Set(blocks.flatMap((block) => typeof block.type === "string" ? [block.type] : []));
}

function firstToolName(blocks: Array<Record<string, unknown>>): string | undefined {
  for (const block of blocks) {
    if (block.type !== "tool_use" && block.type !== "server_tool_use") continue;
    const toolName = normalizeToolName(block.name);
    if (toolName) return toolName;
  }
  return undefined;
}

function isHumanPrompt(record: Record<string, unknown>, message: Record<string, unknown> | undefined): boolean {
  if (record.isMeta === true || record.isCompactSummary === true) return false;
  if (record.toolUseResult !== undefined) return false;
  if (!message) return false;
  if (typeof message.content === "string") return message.content.length > 0;
  const types = blockTypes(contentBlocks(message));
  if (types.has("tool_result")) return false;
  return types.has("text") || types.has("image");
}

/**
 * Allowlisted Claude transcript projection. Prompt text, tool input/output,
 * commands, paths, and secrets are inspected only as type discriminators and
 * never copied into the returned record.
 */
export function parseClaudeLifecycleLine(line: string, nowMs = Date.now()): ClaudeLifecycleRecord | null {
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return null; }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return null;

  const occurredAt = timestamp(parsed.timestamp, nowMs);
  const sessionId = escapeClaudeIdentifier(
    isSafeIdentifier(parsed.sessionId) ? parsed.sessionId : undefined,
    "session",
  );
  const taskId = escapeClaudeIdentifier(
    isSafeIdentifier(parsed.promptId) ? parsed.promptId
      : isSafeIdentifier(parsed.prompt_id) ? parsed.prompt_id : undefined,
    "task",
  );
  const sessionKind: SessionKind | undefined = parsed.isSidechain === true ? "subagent" : undefined;
  const message = isRecord(parsed.message) ? parsed.message : undefined;
  const blocks = contentBlocks(message);
  const types = blockTypes(blocks);

  if (parsed.type === "user") {
    if (!sessionId) return { kind: "ignored", occurredAt };
    if (isHumanPrompt(parsed, message)) {
      return { kind: "task_started", sessionId, occurredAt, ...(taskId ? { taskId } : {}), ...(sessionKind ? { sessionKind } : {}) };
    }
    if (parsed.toolUseResult !== undefined || types.has("tool_result")) {
      return { kind: "working", sessionId, occurredAt, ...(taskId ? { taskId } : {}), ...(sessionKind ? { sessionKind } : {}) };
    }
    return { kind: "ignored", sessionId, occurredAt, ...(sessionKind ? { sessionKind } : {}) };
  }

  if (parsed.type === "assistant") {
    if (!sessionId) return { kind: "ignored", occurredAt };
    const model = message && typeof message.model === "string" ? message.model : undefined;
    const stopReason = message && typeof message.stop_reason === "string" ? message.stop_reason : undefined;
    const toolName = firstToolName(blocks);
    const interaction = nativeInteractionReason(toolName);
    if (model === "<synthetic>" && (stopReason === "stop_sequence" || parsed.apiError !== undefined || parsed.error !== undefined)) {
      return { kind: "task_failed", sessionId, occurredAt, ...(taskId ? { taskId } : {}), ...(sessionKind ? { sessionKind } : {}) };
    }
    if (interaction && (types.has("tool_use") || stopReason === "tool_use" || stopReason === undefined)) {
      return {
        kind: "waiting", sessionId, occurredAt, waitingReason: interaction,
        ...(taskId ? { taskId } : {}), ...(sessionKind ? { sessionKind } : {}),
        ...(toolName ? { toolName } : {}),
      };
    }
    if (types.has("tool_use") || types.has("server_tool_use") || stopReason === "tool_use" || stopReason === null || stopReason === undefined) {
      if (stopReason === "end_turn" || stopReason === "stop_sequence") {
        return { kind: "task_finished", sessionId, occurredAt, ...(taskId ? { taskId } : {}), ...(sessionKind ? { sessionKind } : {}) };
      }
      return {
        kind: "working", sessionId, occurredAt,
        ...(taskId ? { taskId } : {}), ...(sessionKind ? { sessionKind } : {}),
        ...(toolName ? { toolName } : {}),
      };
    }
    if (stopReason === "end_turn" || stopReason === "stop_sequence") {
      return { kind: "task_finished", sessionId, occurredAt, ...(taskId ? { taskId } : {}), ...(sessionKind ? { sessionKind } : {}) };
    }
    return { kind: "working", sessionId, occurredAt, ...(taskId ? { taskId } : {}), ...(sessionKind ? { sessionKind } : {}) };
  }

  if (parsed.type === "system" && parsed.subtype === "api_error" && sessionId) {
    return { kind: "ignored", sessionId, occurredAt, ...(sessionKind ? { sessionKind } : {}) };
  }

  return { kind: "ignored", occurredAt, ...(sessionId ? { sessionId } : {}), ...(sessionKind ? { sessionKind } : {}) };
}

export type ClaudeObservedState = "unknown" | "working" | "waiting" | "idle" | "failed";

export interface ClaudeSessionProjection {
  sessionId: string;
  taskId?: string;
  sessionKind: SessionKind;
  state: ClaudeObservedState;
  occurredAt: string;
  waitingReason?: WaitingReason;
  toolName?: string;
}

export function reduceClaudeLifecycle(
  previous: ClaudeSessionProjection | undefined,
  record: ClaudeLifecycleRecord,
): ClaudeSessionProjection | undefined {
  const sessionId = record.sessionId ?? previous?.sessionId;
  if (!sessionId) return previous;
  const sessionKind: SessionKind = record.sessionKind === "subagent" || previous?.sessionKind === "subagent"
    ? "subagent" : previous?.sessionKind ?? "main";
  const base: ClaudeSessionProjection = previous ?? {
    sessionId, sessionKind, state: "unknown", occurredAt: record.occurredAt,
  };
  const next: ClaudeSessionProjection = {
    ...base,
    sessionId,
    sessionKind,
    occurredAt: record.occurredAt,
    ...(record.taskId ? { taskId: record.taskId } : {}),
  };
  switch (record.kind) {
    case "task_started":
      next.state = "working";
      next.waitingReason = undefined;
      next.toolName = undefined;
      return next;
    case "working":
      if (next.state !== "waiting") next.state = "working";
      if (record.toolName) next.toolName = record.toolName;
      return next;
    case "waiting":
      next.state = "waiting";
      next.waitingReason = record.waitingReason;
      next.toolName = record.toolName;
      return next;
    case "task_finished":
      next.state = "idle";
      next.waitingReason = undefined;
      next.toolName = undefined;
      return next;
    case "task_failed":
      next.state = "failed";
      next.waitingReason = undefined;
      next.toolName = undefined;
      return next;
    default:
      return { ...base, sessionKind, ...(record.sessionId ? { sessionId } : {}) };
  }
}

export function claudeEvent(
  eventType: EventType,
  projection: ClaudeSessionProjection,
  occurredAt: string,
): NormalizedHookEvent {
  const payload: NormalizedHookEvent["payload"] = {};
  if (eventType === "waiting" && projection.waitingReason) payload.reason = projection.waitingReason;
  if ((eventType === "tool_started" || eventType === "waiting") && projection.toolName) payload.tool_name = projection.toolName;
  return {
    event_type: eventType,
    session_id: projection.sessionId,
    ...(projection.taskId ? { task_id: projection.taskId } : {}),
    ...(projection.sessionKind ? { session_kind: projection.sessionKind } : {}),
    occurred_at: occurredAt,
    payload,
  };
}

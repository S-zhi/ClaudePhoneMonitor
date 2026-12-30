import type { NormalizedHookEvent } from "./types.js";

type ObservedState = "idle" | "working" | "waiting" | "ended";

interface ObservedSession {
  state: ObservedState;
  taskId?: string;
}

/**
 * Tracks the latest allowlisted lifecycle per session so hook delivery and
 * transcript adoption cannot create a second live session or replay a task.
 */
export class SessionActivityIndex {
  private readonly sessions = new Map<string, ObservedSession>();

  public note(event: NormalizedHookEvent): void {
    if (!event.session_id || event.session_id === "unknown") return;
    const previous = this.sessions.get(event.session_id);
    switch (event.event_type) {
      case "session_started":
        this.sessions.set(event.session_id, { state: previous?.state === "working" || previous?.state === "waiting" ? previous.state : "idle", taskId: previous?.taskId });
        return;
      case "task_started":
      case "tool_started":
      case "tool_finished":
        this.sessions.set(event.session_id, { state: previous?.state === "waiting" && event.event_type !== "task_started" ? "waiting" : "working", taskId: event.task_id ?? previous?.taskId });
        return;
      case "waiting":
        this.sessions.set(event.session_id, { state: "waiting", taskId: event.task_id ?? previous?.taskId });
        return;
      case "task_finished":
      case "task_failed":
      case "tool_failed":
        this.sessions.set(event.session_id, { state: "idle", taskId: event.task_id ?? previous?.taskId });
        return;
      case "session_ended":
        this.sessions.set(event.session_id, { state: "ended", taskId: previous?.taskId });
        return;
      default:
        return;
    }
  }

  public shouldEmitFromWatcher(event: NormalizedHookEvent): boolean {
    const current = this.sessions.get(event.session_id);
    if (!current) return true;
    if (event.event_type === "session_started") return current.state === "ended";
    if (event.event_type === "task_started") {
      if (current.state === "working" || current.state === "waiting") {
        return Boolean(event.task_id && current.taskId && event.task_id !== current.taskId);
      }
      return true;
    }
    if (event.event_type === "waiting") return current.state !== "waiting";
    if (event.event_type === "task_finished" || event.event_type === "task_failed") {
      return current.state === "working" || current.state === "waiting";
    }
    if (event.event_type === "session_ended") return current.state !== "ended";
    return true;
  }
}

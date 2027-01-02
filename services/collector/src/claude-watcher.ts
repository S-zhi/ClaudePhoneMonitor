import { constants, promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {
  claudeEvent,
  parseClaudeLifecycleLine,
  reduceClaudeLifecycle,
  type ClaudeSessionProjection,
} from "./claude-normalizer.js";
import type { NormalizedHookEvent, SessionKind } from "./types.js";

const CHECKPOINT_VERSION = 1;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_STALE_AFTER_MS = 30 * 60 * 1_000;
const DEFAULT_MAX_FILES = 2_048;
const DEFAULT_MAX_BYTES_PER_POLL = 8 * 1024 * 1024;
const DEFAULT_MAX_TAIL_BYTES = 256 * 1024;
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;

export interface ClaudeWatcherOptions {
  projectsRoot: string;
  checkpointFile: string;
  emit: (event: NormalizedHookEvent) => Promise<void>;
  now?: () => number;
  pollIntervalMs?: number;
  staleAfterMs?: number;
  maxFiles?: number;
  maxBytesPerPoll?: number;
  maxTailBytes?: number;
  maxLineBytes?: number;
}

export interface ClaudeWatcherHandle {
  stop(): Promise<void>;
  pollOnce(): Promise<void>;
  getDiagnostics(): Readonly<{ codes: string[]; counters: Readonly<ClaudeWatcherCounters> }>;
}

export class ClaudeWatcherStartError extends Error {
  public readonly code = "claude_watch_start_failed";
  public constructor() { super("Claude watcher could not access its configured projects root."); }
}

export interface ClaudeWatcherCounters {
  files_seen: number;
  records_parsed: number;
  malformed_rows: number;
  oversized_rows: number;
  adopted_sessions: number;
  stale_sessions_ended: number;
  source_errors: number;
  emit_errors: number;
}

interface PersistedFile {
  pathHash: string;
  dev: number;
  ino: number;
  offset: number;
  sessionHash?: string;
  sessionKind?: SessionKind;
  reported: boolean;
  active: boolean;
  lastState: "unknown" | "working" | "waiting" | "idle" | "failed";
  lastActivityAt: number;
  observedSize: number;
  observedMtime: number;
}

interface Checkpoint {
  version: typeof CHECKPOINT_VERSION;
  files: PersistedFile[];
}

interface FileState extends PersistedFile {
  filePath: string;
  pending: Buffer;
  seenThisScan: boolean;
  projection?: ClaudeSessionProjection;
  sessionId?: string;
  restartReconcile: boolean;
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }

function checkpointFileState(value: unknown): value is PersistedFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Partial<PersistedFile>;
  return typeof v.pathHash === "string" && /^[0-9a-f]{64}$/.test(v.pathHash) &&
    Number.isSafeInteger(v.dev) && Number.isSafeInteger(v.ino) && Number.isSafeInteger(v.offset) && (v.offset ?? -1) >= 0 &&
    typeof v.reported === "boolean" && typeof v.active === "boolean" &&
    ["unknown", "working", "waiting", "idle", "failed"].includes(String(v.lastState)) &&
    Number.isFinite(v.lastActivityAt) && Number.isFinite(v.observedSize) && Number.isFinite(v.observedMtime) &&
    (v.sessionHash === undefined || /^[0-9a-f]{64}$/.test(v.sessionHash)) &&
    (v.sessionKind === undefined || v.sessionKind === "main" || v.sessionKind === "subagent");
}

class ClaudeEmitError extends Error {}

/**
 * Read-only Claude transcript watcher. Startup classifies each session from a
 * bounded tail snapshot, adopts only fresh working/waiting sessions, and then
 * follows later lifecycle rows. Checkpoint data is hashed metadata only.
 */
export class ClaudeSessionWatcher {
  private readonly states = new Map<string, FileState>();
  private readonly now: () => number;
  private readonly counters: ClaudeWatcherCounters = {
    files_seen: 0, records_parsed: 0, malformed_rows: 0, oversized_rows: 0,
    adopted_sessions: 0, stale_sessions_ended: 0, source_errors: 0, emit_errors: 0,
  };
  private running = false;
  private pollTimer?: NodeJS.Timeout;
  private operation: Promise<void> = Promise.resolve();
  private initialized = false;
  private readonly diagnosticCodes = new Set<string>();

  public constructor(private readonly options: ClaudeWatcherOptions) {
    this.now = options.now ?? Date.now;
  }

  public getDiagnostics(): Readonly<{ codes: string[]; counters: Readonly<ClaudeWatcherCounters> }> {
    return { codes: [...this.diagnosticCodes], counters: { ...this.counters } };
  }

  public async start(): Promise<ClaudeWatcherHandle> {
    if (this.running) return this.handle();
    try {
      const rootStat = await fs.lstat(this.options.projectsRoot);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error();
    } catch { throw new ClaudeWatcherStartError(); }
    this.running = true;
    await this.loadCheckpoint();
    await this.pollOnce();
    this.schedulePoll();
    return this.handle();
  }

  public pollOnce(): Promise<void> {
    const next = this.operation.then(() => this.pollUnlocked());
    this.operation = next.catch(() => undefined);
    return next;
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    await this.operation;
    await this.saveCheckpoint();
  }

  private handle(): ClaudeWatcherHandle {
    return {
      stop: () => this.stop(),
      pollOnce: () => this.pollOnce(),
      getDiagnostics: () => this.getDiagnostics(),
    };
  }

  private schedulePoll(): void {
    if (!this.running) return;
    this.pollTimer = setTimeout(() => {
      void this.pollOnce().catch(() => undefined).finally(() => this.schedulePoll());
    }, Math.max(50, this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS));
    this.pollTimer.unref?.();
  }

  private fileKey(pathHash: string, dev: number, ino: number): string { return `${pathHash}:${dev}:${ino}`; }

  private async loadCheckpoint(): Promise<void> {
    try {
      const stat = await fs.lstat(this.options.checkpointFile);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CHECKPOINT_BYTES) return;
      await fs.chmod(this.options.checkpointFile, 0o600).catch(() => undefined);
      const raw = await fs.readFile(this.options.checkpointFile, { encoding: "utf8", flag: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) });
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") { this.diagnosticCodes.add("claude_checkpoint_invalid"); return; }
      const checkpoint = parsed as Partial<Checkpoint>;
      if (checkpoint.version !== CHECKPOINT_VERSION || !Array.isArray(checkpoint.files)) {
        this.diagnosticCodes.add("claude_checkpoint_invalid");
        return;
      }
      for (const item of checkpoint.files.slice(-DEFAULT_MAX_FILES)) {
        if (!checkpointFileState(item)) continue;
        this.states.set(this.fileKey(item.pathHash, item.dev, item.ino), {
          ...item,
          filePath: "",
          pending: Buffer.alloc(0),
          seenThisScan: false,
          restartReconcile: true,
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.diagnosticCodes.add("claude_checkpoint_unavailable");
    }
  }

  private async saveCheckpoint(): Promise<void> {
    const checkpoint: Checkpoint = {
      version: CHECKPOINT_VERSION,
      files: [...this.states.values()].slice(-DEFAULT_MAX_FILES).map((state) => ({
        pathHash: state.pathHash, dev: state.dev, ino: state.ino, offset: state.offset,
        sessionHash: state.sessionHash, sessionKind: state.sessionKind, reported: state.reported,
        active: state.active, lastState: state.lastState, lastActivityAt: state.lastActivityAt,
        observedSize: state.observedSize, observedMtime: state.observedMtime,
      })),
    };
    const directory = path.dirname(this.options.checkpointFile);
    try {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const existing = await fs.lstat(this.options.checkpointFile).catch(() => undefined);
      if (existing?.isSymbolicLink()) return;
      const temp = `${this.options.checkpointFile}.tmp-${randomUUID()}`;
      const handle = await fs.open(temp, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(checkpoint), { encoding: "utf8" });
        await handle.sync();
      } finally { await handle.close(); }
      await fs.rename(temp, this.options.checkpointFile);
      await fs.chmod(this.options.checkpointFile, 0o600).catch(() => undefined);
    } catch {
      this.counters.source_errors += 1;
    }
  }

  private async listFiles(): Promise<Array<{ filePath: string; pathHash: string; dev: number; ino: number; size: number; mtimeMs: number; subagent: boolean }> | null> {
    const root = this.options.projectsRoot;
    try {
      const rootStat = await fs.lstat(root);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    } catch { this.counters.source_errors += 1; this.diagnosticCodes.add("claude_source_root_unavailable"); return null; }
    const result: Array<{ filePath: string; pathHash: string; dev: number; ino: number; size: number; mtimeMs: number; subagent: boolean }> = [];
    let failed = false;
    const visit = async (directory: string, depth: number): Promise<void> => {
      if (depth > 8 || result.length >= (this.options.maxFiles ?? DEFAULT_MAX_FILES)) return;
      try {
        const directoryStat = await fs.lstat(directory);
        if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) return;
      } catch { failed = true; this.counters.source_errors += 1; return; }
      let entries;
      try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch {
        failed = true;
        this.counters.source_errors += 1;
        this.diagnosticCodes.add("claude_source_read_failed");
        return;
      }
      for (const entry of entries) {
        if (result.length >= (this.options.maxFiles ?? DEFAULT_MAX_FILES)) return;
        const candidate = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) { await visit(candidate, depth + 1); continue; }
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        try {
          const stat = await fs.lstat(candidate);
          if (!stat.isFile() || stat.isSymbolicLink()) continue;
          const relative = path.relative(root, candidate).split(path.sep).join("/");
          result.push({
            filePath: candidate, pathHash: digest(relative), dev: stat.dev, ino: stat.ino,
            size: stat.size, mtimeMs: stat.mtimeMs, subagent: relative.includes("/subagents/"),
          });
        } catch {
          failed = true;
          this.counters.source_errors += 1;
          this.diagnosticCodes.add("claude_source_read_failed");
        }
      }
    };
    await visit(root, 0);
    return failed ? null : result;
  }

  private async pollUnlocked(): Promise<void> {
    const files = await this.listFiles();
    if (files === null) {
      await this.expireStaleStates();
      await this.saveCheckpoint();
      return;
    }
    this.counters.files_seen = files.length;
    for (const state of this.states.values()) state.seenThisScan = false;
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let byteBudget = this.options.maxBytesPerPoll ?? DEFAULT_MAX_BYTES_PER_POLL;
    for (const file of files) {
      const key = this.fileKey(file.pathHash, file.dev, file.ino);
      let state = this.states.get(key);
      const firstSight = !state;
      if (!state) {
        state = {
          pathHash: file.pathHash, dev: file.dev, ino: file.ino, offset: 0, reported: false, active: false,
          lastState: "unknown", lastActivityAt: file.mtimeMs, observedSize: 0, observedMtime: 0,
          filePath: file.filePath, pending: Buffer.alloc(0), seenThisScan: true, restartReconcile: false,
          sessionKind: file.subagent ? "subagent" : "main",
        };
        this.states.set(key, state);
      }
      state.filePath = file.filePath;
      state.seenThisScan = true;
      if (file.subagent) state.sessionKind = "subagent";
      if (file.size < state.offset) {
        await this.neutralClose(state, new Date(this.now()).toISOString());
        state.offset = 0;
        state.pending = Buffer.alloc(0);
        state.reported = false;
        state.active = false;
        state.lastState = "unknown";
        state.projection = undefined;
        state.restartReconcile = false;
      }
      if (file.size > state.observedSize || file.mtimeMs > state.observedMtime) {
        state.lastActivityAt = Math.max(state.lastActivityAt, file.mtimeMs);
      }
      state.observedSize = file.size;
      state.observedMtime = file.mtimeMs;

      const adoptFromTail = firstSight || state.restartReconcile || !this.initialized;
      if (adoptFromTail) {
        await this.adoptFromTail(state, file.mtimeMs);
        state.restartReconcile = false;
        continue;
      }
      if (byteBudget > 0 && file.size > state.offset) {
        const consumed = await this.readNewBytes(state, Math.min(byteBudget, DEFAULT_MAX_TAIL_BYTES));
        byteBudget -= consumed;
      }
    }

    for (const [key, state] of this.states) {
      if (state.seenThisScan) continue;
      await this.neutralClose(state, new Date(this.now()).toISOString());
      this.states.delete(key);
    }
    await this.expireStaleStates();
    this.initialized = true;
    await this.saveCheckpoint();
  }

  private isFresh(mtimeMs: number, lastActivityAt: number): boolean {
    return this.now() - Math.max(mtimeMs, lastActivityAt) < (this.options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS);
  }

  private async adoptFromTail(state: FileState, mtimeMs: number): Promise<void> {
    const projection = await this.readTailProjection(state);
    state.offset = state.observedSize;
    state.pending = Buffer.alloc(0);
    if (!projection) {
      if (state.reported && state.active) await this.neutralClose(state, new Date(this.now()).toISOString());
      state.active = false;
      state.lastState = "unknown";
      return;
    }
    state.projection = projection;
    state.sessionId = projection.sessionId;
    state.sessionHash = digest(projection.sessionId);
    state.sessionKind = projection.sessionKind === "subagent" || state.sessionKind === "subagent" ? "subagent" : "main";
    state.lastState = projection.state;
    const live = (projection.state === "working" || projection.state === "waiting") && this.isFresh(mtimeMs, state.lastActivityAt);
    if (!live) {
      if (state.reported && state.active) await this.neutralClose(state, new Date(this.now()).toISOString());
      state.active = false;
      if (projection.state === "working" || projection.state === "waiting") {
        this.diagnosticCodes.add("claude_active_session_stale");
      }
      return;
    }
    const alreadyLive = state.reported && state.active && (state.lastState === "working" || state.lastState === "waiting");
    state.active = true;
    if (alreadyLive && !state.restartReconcile) return;
    await this.emitAdoption(state, projection);
  }

  private async emitAdoption(state: FileState, projection: ClaudeSessionProjection): Promise<void> {
    const nowIso = new Date(this.now()).toISOString();
    if (!state.reported) {
      await this.emitEvent(claudeEvent("session_started", projection, nowIso));
      state.reported = true;
    }
    if (projection.state === "waiting") {
      await this.emitEvent(claudeEvent("task_started", projection, nowIso));
      await this.emitEvent(claudeEvent("waiting", projection, nowIso));
    } else {
      await this.emitEvent(claudeEvent("task_started", projection, nowIso));
    }
    state.reported = true;
    state.active = true;
    state.lastState = projection.state;
    this.counters.adopted_sessions += 1;
  }

  private async readTailProjection(state: FileState): Promise<ClaudeSessionProjection | undefined> {
    const maxTail = this.options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES;
    const maxLine = this.options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(state.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.dev !== state.dev || stat.ino !== state.ino) return undefined;
      const start = Math.max(0, stat.size - maxTail);
      const length = stat.size - start;
      if (length <= 0) return undefined;
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await handle.read(bytes, 0, length, start);
      let text = bytes.subarray(0, bytesRead).toString("utf8");
      if (start > 0) {
        const firstBreak = text.indexOf("\n");
        text = firstBreak >= 0 ? text.slice(firstBreak + 1) : "";
      }
      const lines = text.split("\n");
      if (!text.endsWith("\n")) lines.pop();
      let projection: ClaudeSessionProjection | undefined;
      for (const line of lines) {
        if (!line) continue;
        if (Buffer.byteLength(line) > maxLine) { this.counters.oversized_rows += 1; continue; }
        const parsed = parseClaudeLifecycleLine(line, this.now());
        if (!parsed) { this.counters.malformed_rows += 1; this.diagnosticCodes.add("claude_jsonl_malformed_row"); continue; }
        this.counters.records_parsed += 1;
        projection = reduceClaudeLifecycle(projection, parsed);
      }
      if (projection && state.sessionKind === "subagent") projection = { ...projection, sessionKind: "subagent" };
      return projection;
    } catch {
      this.counters.source_errors += 1;
      this.diagnosticCodes.add("claude_source_read_failed");
      return undefined;
    } finally { await handle?.close().catch(() => undefined); }
  }

  private async readNewBytes(state: FileState, maxBytes: number): Promise<number> {
    if (maxBytes <= 0) return 0;
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(state.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.dev !== state.dev || stat.ino !== state.ino) return 0;
      const readAt = state.offset + state.pending.length;
      if (stat.size <= readAt) return 0;
      const length = Math.min(maxBytes, stat.size - readAt);
      const bytes = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(bytes, 0, length, readAt);
      if (bytesRead === 0) return 0;
      await this.consumeLiveBytes(state, bytes.subarray(0, bytesRead));
      return bytesRead;
    } catch {
      this.counters.source_errors += 1;
      this.diagnosticCodes.add("claude_source_read_failed");
      return 0;
    } finally { await handle?.close().catch(() => undefined); }
  }

  private async consumeLiveBytes(state: FileState, bytes: Buffer): Promise<void> {
    const combined = Buffer.concat([state.pending, bytes]);
    state.pending = Buffer.alloc(0);
    let rowStart = 0;
    const maxLine = this.options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    for (let i = 0; i < combined.length; i += 1) {
      if (combined[i] !== 0x0a) continue;
      const row = combined.subarray(rowStart, i);
      const lineStart = state.offset;
      state.offset += (i - rowStart) + 1;
      rowStart = i + 1;
      if (row.length > maxLine) { this.counters.oversized_rows += 1; continue; }
      const before = state.projection;
      try {
        await this.processLiveLine(state, row.toString("utf8").replace(/\r$/, ""));
      } catch (error) {
        if (!(error instanceof ClaudeEmitError)) throw error;
        state.projection = before;
        state.offset = lineStart;
        state.pending = Buffer.alloc(0);
        return;
      }
    }
    const tail = combined.subarray(rowStart);
    if (tail.length > maxLine) {
      this.counters.oversized_rows += 1;
      state.offset += tail.length;
    } else {
      state.pending = Buffer.from(tail);
    }
  }

  private async processLiveLine(state: FileState, line: string): Promise<void> {
    if (!line) return;
    const parsed = parseClaudeLifecycleLine(line, this.now());
    if (!parsed) { this.counters.malformed_rows += 1; this.diagnosticCodes.add("claude_jsonl_malformed_row"); return; }
    this.counters.records_parsed += 1;
    const previous = state.projection;
    const next = reduceClaudeLifecycle(previous, parsed);
    if (!next) return;
    if (state.sessionKind === "subagent") next.sessionKind = "subagent";
    state.projection = next;
    state.sessionId = next.sessionId;
    state.sessionHash = digest(next.sessionId);
    state.sessionKind = next.sessionKind;
    state.lastActivityAt = this.now();
    const previousState = previous?.state ?? "unknown";
    if (next.state === previousState && next.taskId === previous?.taskId) {
      state.lastState = next.state;
      return;
    }
    if ((next.state === "working" || next.state === "waiting") && previousState !== "working" && previousState !== "waiting") {
      if (!state.reported) {
        await this.emitEvent(claudeEvent("session_started", next, next.occurredAt));
        state.reported = true;
      }
      await this.emitEvent(claudeEvent("task_started", next, next.occurredAt));
      if (next.state === "waiting") await this.emitEvent(claudeEvent("waiting", next, next.occurredAt));
      state.active = true;
    } else if (next.state === "waiting" && previousState !== "waiting") {
      await this.emitEvent(claudeEvent("waiting", next, next.occurredAt));
      state.active = true;
      state.reported = true;
    } else if (next.state === "idle" && (previousState === "working" || previousState === "waiting")) {
      if (state.reported) await this.emitEvent(claudeEvent("task_finished", next, next.occurredAt));
      state.active = false;
    } else if (next.state === "failed" && (previousState === "working" || previousState === "waiting" || previousState === "unknown")) {
      if (!state.reported) {
        await this.emitEvent(claudeEvent("session_started", next, next.occurredAt));
        state.reported = true;
      }
      await this.emitEvent(claudeEvent("task_failed", next, next.occurredAt));
      state.active = false;
    }
    state.lastState = next.state;
  }

  private async expireStaleStates(): Promise<void> {
    const staleAfter = this.options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    const now = this.now();
    for (const state of this.states.values()) {
      if (!state.active || now - state.lastActivityAt < staleAfter) continue;
      await this.neutralClose(state, new Date(now).toISOString());
      state.active = false;
      state.lastState = "idle";
      this.counters.stale_sessions_ended += 1;
      this.diagnosticCodes.add("claude_active_session_stale");
    }
  }

  private async neutralClose(state: FileState, occurredAt: string): Promise<void> {
    if (!state.reported || !state.projection) {
      state.reported = false;
      return;
    }
    await this.emitEvent(claudeEvent("session_ended", state.projection, occurredAt));
    state.reported = false;
  }

  private async emitEvent(event: NormalizedHookEvent): Promise<void> {
    try { await this.options.emit(event); } catch {
      this.counters.emit_errors += 1;
      this.diagnosticCodes.add("claude_event_emit_failed");
      throw new ClaudeEmitError();
    }
  }
}

export async function startClaudeWatcher(options: ClaudeWatcherOptions): Promise<ClaudeWatcherHandle> {
  const watcher = new ClaudeSessionWatcher(options);
  return watcher.start();
}

// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Local process and log file offset monitoring.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type { ThreadId, TurnId } from "@t3tools/contracts";
import type { SharedLocalObservation, SharedReceiptKind } from "./sharedConversationRegistry.ts";

export interface SharedWakeEvent {
  readonly kind:
    | "process_completed"
    | "process_failed"
    | "receipt_recorded"
    | "decision_needed"
    | "user_input_needed"
    | "tool_failed"
    | "unverified_claim"
    | "stall_probe";
  readonly key: string;
  readonly summary: string;
  readonly at: number;
  readonly processId?: string | undefined;
  readonly exitCode?: number | null | undefined;
  readonly signal?: string | null | undefined;
  readonly toolName?: string | undefined;
  readonly receiptId?: string | undefined;
  readonly receiptKind?: SharedReceiptKind | undefined;
  readonly silentMs?: number | undefined;
  readonly probeAttempt?: number | undefined;
  /** Not worth a prompt of its own before this time. */
  readonly dueAt?: number | undefined;
}

export interface SharedCoalescedWakeEntry {
  readonly chatId: ThreadId;
  readonly requestId: TurnId;
  readonly events: ReadonlyArray<SharedWakeEvent>;
}

export interface SharedLocalActivityUpdate {
  readonly chatId: ThreadId;
  readonly requestId: TurnId;
  readonly state: "working" | "waiting" | "checking";
  readonly summary: string;
  readonly refreshWatchdog: boolean;
  readonly emitVisibleActivity: boolean;
}

export interface SharedDurableReceiptRecord {
  readonly toolName: string;
  readonly receiptKind: SharedReceiptKind;
  readonly receiptId: string;
  readonly summary: string;
  readonly recordedAt: number;
}

interface TrackedProcess {
  readonly processId: string;
  label: string;
  pid?: number | undefined;
  readonly startedAt: number;
  lastAliveAt: number;
  exited: boolean;
  exitCode: number | null;
  signal: string | null;
}

interface TrackedLogSource {
  readonly sourceId: string;
  offset: number;
  lastAdvanceAt: number;
  lastMeaningfulAt: number;
  lastFingerprint: string | null;
  noisyRepeatCount: number;
  rotatedCount: number;
}

interface AttachedLogFileWatcher {
  readonly sourceId: string;
  readonly filePath: string;
  dev: number | null;
  ino: number | null;
  offset: number;
  lastNormalizedLine: string | null;
  fsWatcher: NodeFS.FSWatcher | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  closed: boolean;
}

interface TrackedRequestState {
  readonly chatId: ThreadId;
  readonly requestId: TurnId;
  readonly startedAt: number;
  lastModelSignalAt: number;
  lastMeaningfulLocalAt: number | null;
  lastLocalActivityEmitAt: number;
  lastVisibleSummary: string | null;
  probeCount: number;
  probeAt?: number | undefined;
  statusOnly: boolean;
  hasLocalEvents: boolean;
  noisyOnlySince: number | null;
  reconnectedAt: number | null;
  readonly activeProcesses: Map<string, TrackedProcess>;
  readonly exitedProcessIds: Set<string>;
  readonly logSources: Map<string, TrackedLogSource>;
  readonly durableReceipts: Map<string, SharedDurableReceiptRecord>;
  readonly pendingWakeEvents: Map<string, SharedWakeEvent>;
  readonly fileWatchers: Map<string, AttachedLogFileWatcher>;
}

export interface SharedMonitorPolicy {
  /** Base silence before the first stall check when no local progress is active. */
  readonly initialSilenceMs: number;
  /** Silence before the first check after an answered status-only reply. */
  readonly statusOnlySilenceMs: number;
  /** Subsequent probe gap when using bounded backoff (scaled by 2^(attempt-1) when exponential). */
  readonly retryBaseGapMs: number;
  /** When one chat is checked, chats due within this time are checked with it. */
  readonly probeAlignMs: number;
  /** Maximum stall probes before hard timeout. */
  readonly maxProbes: number;
  /** Delay after a probe before surfacing visible `checking` state. */
  readonly checkingGraceMs: number;
  /** Hard silence timeout when no meaningful progress or healthy process exists. */
  readonly hardTimeoutMs: number;
  /** Maximum time a quiet healthy build (live verified process) may defer idle probes. */
  readonly quietBuildMaxMs: number;
  /** Minimum interval between visible local activity emissions for the same request. */
  readonly localActivityThrottleMs: number;
  /** Whether to exponentially back off stall probes when local observations are active. */
  readonly exponentialBackoffOnLocal: boolean;
}

export const DEFAULT_SHARED_MONITOR_POLICY: SharedMonitorPolicy = {
  initialSilenceMs: 90_000,
  statusOnlySilenceMs: 300_000,
  retryBaseGapMs: 210_000,
  probeAlignMs: 60_000,
  maxProbes: 2,
  checkingGraceMs: 30_000,
  hardTimeoutMs: 600_000,
  quietBuildMaxMs: 30 * 60_000,
  localActivityThrottleMs: 15_000,
  exponentialBackoffOnLocal: true,
};

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const TIMESTAMP_PREFIX_RE =
  /^(?:\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\]?|\[\d{2}:\d{2}:\d{2}\]|\d{2}:\d{2}:\d{2})\s*/;
const NOISE_LINE_RE =
  /^(?:\.+|[-\\|/⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]+|still\s+(?:working|waiting|running)\.{0,3}|heartbeat(?:\s+\d+)?|ping|pong|ok|alive|waiting\.{0,3}|\d{1,3}%)$/i;

/**
 * Strips timestamps, ANSI sequences, carriage-return spinner overwrites, and
 * whitespace to decide whether newly appended log output represents meaningful
 * state progression versus repetitive heartbeat/spinner noise.
 */
export function normalizeLogChunkForLiveness(chunk: string): {
  readonly meaningful: boolean;
  readonly fingerprint: string | null;
  readonly preview: string | null;
} {
  const cleaned = chunk.replaceAll(ANSI_ESCAPE_RE, "");
  const rawLines = cleaned.split(/\r?\n|\r/g);
  const meaningfulLines: string[] = [];
  for (const raw of rawLines) {
    const trimmed = raw.trim().replace(TIMESTAMP_PREFIX_RE, "").trim();
    if (!trimmed) continue;
    if (NOISE_LINE_RE.test(trimmed)) continue;
    // Normalize bare numeric counters on repeating progress lines (e.g. "tick 42", "elapsed 12s").
    const normalized = trimmed
      .replace(/\b\d+(?:\.\d+)?(?:ms|s|m|%|\/s)\b/gi, "<n>")
      .replace(/\b(?:tick|beat|poll|attempt|step|frame|iter|count)[=:\s#]*\d+\b/gi, "<ctr>")
      .replace(/\s+/g, " ");
    meaningfulLines.push(normalized);
  }
  if (meaningfulLines.length === 0) {
    return { meaningful: false, fingerprint: null, preview: null };
  }
  const unique = [...new Set(meaningfulLines)];
  const joined = unique.join("\n");
  const fingerprint = NodeCrypto.createHash("sha1").update(joined).digest("hex").slice(0, 16);
  let lastLine: string | undefined;
  for (let i = rawLines.length - 1; i >= 0; i -= 1) {
    const candidate = rawLines[i]!.trim().replace(TIMESTAMP_PREFIX_RE, "").trim();
    if (candidate.length > 0 && !NOISE_LINE_RE.test(candidate)) {
      lastLine = candidate;
      break;
    }
  }
  return {
    meaningful: true,
    fingerprint,
    preview: lastLine ? lastLine.slice(0, 120) : null,
  };
}

export interface WatchLogFileOptions {
  readonly sourceId?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly startFromBeginning?: boolean | undefined;
  readonly onObservation?: (observation: SharedLocalObservation) => void;
}

/**
 * Per-host local monitor tracking liveness, process lifecycles, log-offset
 * progression (with inode/truncation rotation handling), durable MCP receipts,
 * coalesced wakeup queues, and deterministic watcher disposal.
 */
export class SharedRequestMonitor {
  readonly policy: SharedMonitorPolicy;
  private readonly requests = new Map<ThreadId, TrackedRequestState>();

  constructor(policy?: Partial<SharedMonitorPolicy>) {
    this.policy = { ...DEFAULT_SHARED_MONITOR_POLICY, ...policy };
  }

  registerRequest(chatId: ThreadId, requestId: TurnId, nowMs: number): void {
    const existing = this.requests.get(chatId);
    if (existing && existing.requestId === requestId) {
      existing.lastModelSignalAt = nowMs;
      return;
    }
    if (existing) {
      this.disposeRequestWatchers(existing);
    }
    this.requests.set(chatId, {
      chatId,
      requestId,
      startedAt: nowMs,
      lastModelSignalAt: nowMs,
      lastMeaningfulLocalAt: null,
      lastLocalActivityEmitAt: 0,
      lastVisibleSummary: null,
      probeCount: 0,
      probeAt: undefined,
      statusOnly: false,
      hasLocalEvents: false,
      noisyOnlySince: null,
      reconnectedAt: null,
      activeProcesses: new Map(),
      exitedProcessIds: new Set(),
      logSources: new Map(),
      durableReceipts: new Map(),
      pendingWakeEvents: new Map(),
      fileWatchers: new Map(),
    });
  }

  unregisterRequest(chatId: ThreadId, requestId?: TurnId): void {
    const state = this.requests.get(chatId);
    if (!state) return;
    if (requestId !== undefined && state.requestId !== requestId) return;
    this.disposeRequestWatchers(state);
    this.requests.delete(chatId);
  }

  disposeAll(): void {
    for (const state of this.requests.values()) {
      this.disposeRequestWatchers(state);
    }
    this.requests.clear();
  }

  activeWatcherCount(): number {
    let count = 0;
    for (const state of this.requests.values()) {
      count += state.fileWatchers.size;
    }
    return count;
  }

  hasPendingWakeups(nowMs: number): boolean {
    for (const state of this.requests.values()) {
      for (const event of state.pendingWakeEvents.values()) {
        if ((event.dueAt ?? 0) <= nowMs) return true;
      }
    }
    return false;
  }

  getDurableReceipts(chatId: ThreadId): ReadonlyArray<SharedDurableReceiptRecord> {
    const state = this.requests.get(chatId);
    return state ? [...state.durableReceipts.values()] : [];
  }

  hasActiveHealthyProcess(chatId: ThreadId, nowMs: number): boolean {
    const state = this.requests.get(chatId);
    if (!state) return false;
    return this.isQuietHealthyBuildActive(state, nowMs);
  }

  recordModelSignal(
    chatId: ThreadId,
    nowMs: number,
    options: { readonly substantive: boolean; readonly answeredProbe: boolean },
  ): void {
    const state = this.requests.get(chatId);
    if (!state) return;
    if (options.answeredProbe) {
      state.statusOnly = true;
      state.probeAt = undefined;
    }
    if (options.substantive) {
      state.statusOnly = false;
      state.noisyOnlySince = null;
    }
    state.lastModelSignalAt = nowMs;
    state.probeCount = 0;
    this.dropSeenFailures(state);
  }

  /** The agent is working on this chat, so it has read the failures its own calls returned. */
  private dropSeenFailures(state: TrackedRequestState): void {
    for (const [key, event] of state.pendingWakeEvents) {
      if (event.kind === "tool_failed" && event.dueAt !== undefined) {
        state.pendingWakeEvents.delete(key);
      }
    }
  }

  /** Starts the silence clock over after a wait that was not the chat's own doing. */
  restartClock(chatId: ThreadId, nowMs: number): void {
    const state = this.requests.get(chatId);
    if (!state) return;
    state.lastModelSignalAt = nowMs;
    state.probeCount = 0;
    state.probeAt = undefined;
    for (const [key, event] of state.pendingWakeEvents) {
      if (event.kind === "stall_probe") state.pendingWakeEvents.delete(key);
    }
  }

  /**
   * Refreshes local liveness for an attributable host-side signal (e.g. native tool
   * execution in this chat's directory, or any activity when only one chat is pending)
   * without emitting UI churn or waking the model.
   */
  recordHostActivity(chatId: ThreadId, nowMs: number): void {
    const state = this.requests.get(chatId);
    if (!state) return;
    state.hasLocalEvents = true;
    state.lastMeaningfulLocalAt =
      state.lastMeaningfulLocalAt === null ? nowMs : Math.max(state.lastMeaningfulLocalAt, nowMs);
    state.noisyOnlySince = null;
    this.dropSeenFailures(state);
  }

  /**
   * Attaches a real filesystem watcher + bounded poll fallback to a log file
   * for a specific request. Tracks `(dev, ino, offset)` so log rotation and
   * truncation reset cleanly without stalling, and disposes deterministically
   * when the request finishes, cancels, or detaches.
   */
  attachLogFileWatcher(
    chatId: ThreadId,
    filePath: string,
    options?: WatchLogFileOptions,
  ): () => void {
    const state = this.requests.get(chatId);
    if (!state) return () => {};
    const sourceId = options?.sourceId ?? filePath;
    const existing = state.fileWatchers.get(sourceId);
    if (existing) {
      this.closeFileWatcher(existing);
      state.fileWatchers.delete(sourceId);
    }

    const watcher: AttachedLogFileWatcher = {
      sourceId,
      filePath,
      dev: null,
      ino: null,
      offset: 0,
      lastNormalizedLine: null,
      fsWatcher: null,
      pollTimer: null,
      closed: false,
    };

    const readDelta = (initial: boolean) => {
      if (watcher.closed) return;
      let stat: NodeFS.Stats;
      try {
        stat = NodeFS.statSync(watcher.filePath);
      } catch {
        return;
      }
      if (!stat.isFile()) return;
      const dev = Number(stat.dev);
      const ino = Number(stat.ino);
      const size = Number(stat.size);

      if (initial && !options?.startFromBeginning) {
        watcher.dev = dev;
        watcher.ino = ino;
        watcher.offset = size;
        return;
      }

      const rotated =
        (watcher.ino !== null && (watcher.ino !== ino || watcher.dev !== dev)) ||
        size < watcher.offset;
      if (rotated) {
        watcher.dev = dev;
        watcher.ino = ino;
        watcher.offset = 0;
        watcher.lastNormalizedLine = null;
      } else if (watcher.ino === null) {
        watcher.dev = dev;
        watcher.ino = ino;
      }

      if (size <= watcher.offset) {
        if (rotated) {
          const obs: SharedLocalObservation = {
            kind: "log.advanced",
            sourceId: watcher.sourceId,
            bytesAdded: 0,
            offset: 0,
            rotated: true,
            meaningful: false,
          };
          options?.onObservation?.(obs);
        }
        return;
      }

      const bytesToRead = Math.min(size - watcher.offset, 64 * 1024);
      let chunk = "";
      let fd: number | null = null;
      try {
        fd = NodeFS.openSync(watcher.filePath, "r");
        const buf = Buffer.allocUnsafe(bytesToRead);
        const bytesRead = NodeFS.readSync(fd, buf, 0, bytesToRead, watcher.offset);
        watcher.offset += bytesRead;
        chunk = buf.subarray(0, bytesRead).toString("utf8");
      } catch {
        return;
      } finally {
        if (fd !== null) {
          try {
            NodeFS.closeSync(fd);
          } catch {
            // ignore
          }
        }
      }

      const analysis = normalizeLogChunkForLiveness(chunk);
      const changed =
        analysis.meaningful &&
        analysis.fingerprint !== null &&
        analysis.fingerprint !== watcher.lastNormalizedLine;
      if (analysis.fingerprint !== null) {
        watcher.lastNormalizedLine = analysis.fingerprint;
      }
      const obs: SharedLocalObservation = {
        kind: "log.advanced",
        sourceId: watcher.sourceId,
        bytesAdded: bytesToRead,
        offset: watcher.offset,
        rotated,
        meaningful: changed,
        summary: analysis.preview ?? undefined,
      };
      options?.onObservation?.(obs);
    };

    // Initial check so already-written data (when startFromBeginning is true) or initial offset is captured.
    readDelta(true);

    try {
      const dir = filePath.includes("/")
        ? filePath.slice(0, filePath.lastIndexOf("/")) || "/"
        : ".";
      const base = filePath.slice(filePath.lastIndexOf("/") + 1);
      watcher.fsWatcher = NodeFS.watch(dir, (_eventType, filename) => {
        if (watcher.closed) return;
        if (!filename || filename === base) {
          readDelta(false);
        }
      });
      watcher.fsWatcher.on("error", () => {
        // Poll timer remains active as a safe fallback.
      });
    } catch {
      watcher.fsWatcher = null;
    }

    const pollMs = Math.max(50, options?.pollIntervalMs ?? 1_000);
    watcher.pollTimer = setInterval(() => readDelta(false), pollMs);
    watcher.pollTimer.unref?.();

    state.fileWatchers.set(sourceId, watcher);
    return () => {
      this.closeFileWatcher(watcher);
      state.fileWatchers.delete(sourceId);
    };
  }

  /**
   * Forces an immediate read on all attached log watchers for `chatId` (used on
   * process exit so final log lines flushed right before/after exit are never lost).
   */
  drainLogWatchers(chatId: ThreadId, onObservation?: (obs: SharedLocalObservation) => void): void {
    const state = this.requests.get(chatId);
    if (!state) return;
    for (const watcher of state.fileWatchers.values()) {
      if (watcher.closed) continue;
      let stat: NodeFS.Stats;
      try {
        stat = NodeFS.statSync(watcher.filePath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const dev = Number(stat.dev);
      const ino = Number(stat.ino);
      const size = Number(stat.size);
      const rotated =
        (watcher.ino !== null && (watcher.ino !== ino || watcher.dev !== dev)) ||
        size < watcher.offset;
      if (rotated) {
        watcher.dev = dev;
        watcher.ino = ino;
        watcher.offset = 0;
        watcher.lastNormalizedLine = null;
      }
      if (size <= watcher.offset) continue;
      const bytesToRead = Math.min(size - watcher.offset, 64 * 1024);
      let fd: number | null = null;
      try {
        fd = NodeFS.openSync(watcher.filePath, "r");
        const buf = Buffer.allocUnsafe(bytesToRead);
        const bytesRead = NodeFS.readSync(fd, buf, 0, bytesToRead, watcher.offset);
        watcher.offset += bytesRead;
        const chunk = buf.subarray(0, bytesRead).toString("utf8");
        const analysis = normalizeLogChunkForLiveness(chunk);
        const changed =
          analysis.meaningful &&
          analysis.fingerprint !== null &&
          analysis.fingerprint !== watcher.lastNormalizedLine;
        if (analysis.fingerprint !== null) {
          watcher.lastNormalizedLine = analysis.fingerprint;
        }
        const obs: SharedLocalObservation = {
          kind: "log.advanced",
          sourceId: watcher.sourceId,
          bytesAdded: bytesToRead,
          offset: watcher.offset,
          rotated,
          meaningful: changed,
          summary: analysis.preview ?? undefined,
        };
        onObservation?.(obs);
      } catch {
        // ignore read error during exit drain
      } finally {
        if (fd !== null) {
          try {
            NodeFS.closeSync(fd);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  /**
   * Processes one attributable local observation for `chatId`. Returns optional
   * local UI activity to emit for that chat and whether an urgent coalesced
   * model wakeup should be scheduled. `wakeAfterMs` is for results the agent already
   * has: they wait that long for it to act on them before they are worth a prompt.
   */
  observe(
    chatId: ThreadId,
    observation: SharedLocalObservation,
    nowMs: number,
    wakeAfterMs = 0,
  ): {
    readonly localActivity?: SharedLocalActivityUpdate | undefined;
    readonly wakeRequested: boolean;
  } {
    const state = this.requests.get(chatId);
    if (!state) return { wakeRequested: false };
    const at = observation.at ?? nowMs;
    const deferred = wakeAfterMs > 0 ? { dueAt: nowMs + wakeAfterMs } : undefined;
    state.hasLocalEvents = true;

    switch (observation.kind) {
      case "process.started": {
        // Handle reordered exit: if we already observed exit for this processId, ignore late start.
        if (state.exitedProcessIds.has(observation.processId)) {
          return { wakeRequested: false };
        }
        state.activeProcesses.set(observation.processId, {
          processId: observation.processId,
          label: observation.label,
          pid: observation.pid,
          startedAt: at,
          lastAliveAt: at,
          exited: false,
          exitCode: null,
          signal: null,
        });
        state.lastMeaningfulLocalAt = at;
        state.noisyOnlySince = null;
        return {
          localActivity: this.buildLocalActivity(
            state,
            "working",
            `Running ${observation.label}`,
            at,
          ),
          wakeRequested: false,
        };
      }

      case "process.alive": {
        if (state.exitedProcessIds.has(observation.processId)) {
          return { wakeRequested: false };
        }
        const existing = state.activeProcesses.get(observation.processId);
        if (existing) {
          existing.lastAliveAt = at;
          if (observation.label) existing.label = observation.label;
          if (observation.pid !== undefined) existing.pid = observation.pid;
        } else {
          state.activeProcesses.set(observation.processId, {
            processId: observation.processId,
            label: observation.label ?? observation.processId,
            pid: observation.pid,
            startedAt: at,
            lastAliveAt: at,
            exited: false,
            exitCode: null,
            signal: null,
          });
        }
        const label = observation.label ?? existing?.label ?? "command";
        return {
          localActivity: this.buildLocalActivity(state, "working", `Still running ${label}`, at),
          wakeRequested: false,
        };
      }

      case "process.exited": {
        // Deduplicate repeated exit observations for the same processId while
        // still handling out-of-order exits (exit arriving before start).
        if (state.exitedProcessIds.has(observation.processId)) {
          return { wakeRequested: false };
        }
        state.exitedProcessIds.add(observation.processId);
        const existing = state.activeProcesses.get(observation.processId);
        state.activeProcesses.delete(observation.processId);
        const label = observation.label ?? existing?.label ?? observation.processId;
        const ok = observation.exitCode === 0 && !observation.signal;
        state.lastMeaningfulLocalAt = at;
        state.noisyOnlySince = null;
        const wakeEvent: SharedWakeEvent = {
          kind: ok ? "process_completed" : "process_failed",
          key: `process:${observation.processId}`,
          summary: ok
            ? `${label} finished (exit 0)`
            : `${label} failed (${observation.signal ? `signal ${observation.signal}` : `exit ${observation.exitCode ?? "unknown"}`})`,
          at,
          processId: observation.processId,
          exitCode: observation.exitCode,
          signal: observation.signal ?? null,
        };
        state.pendingWakeEvents.set(wakeEvent.key, wakeEvent);
        return {
          localActivity: this.buildLocalActivity(state, "working", wakeEvent.summary, at, true),
          wakeRequested: true,
        };
      }

      case "log.advanced": {
        let log = state.logSources.get(observation.sourceId);
        if (!log) {
          log = {
            sourceId: observation.sourceId,
            offset: observation.offset,
            lastAdvanceAt: at,
            lastMeaningfulAt: observation.meaningful ? at : 0,
            lastFingerprint: observation.summary ?? null,
            noisyRepeatCount: observation.meaningful ? 0 : 1,
            rotatedCount: observation.rotated ? 1 : 0,
          };
          state.logSources.set(observation.sourceId, log);
        } else {
          log.offset = observation.offset;
          log.lastAdvanceAt = at;
          if (observation.rotated) log.rotatedCount += 1;
        }

        if (!observation.meaningful) {
          // Noisy/heartbeat logs MUST NOT reset the stall clock or conceal a stuck request.
          log.noisyRepeatCount += 1;
          state.noisyOnlySince ??= at;
          return { wakeRequested: false };
        }

        // Meaningful log progression updates local liveness without waking the model.
        log.lastMeaningfulAt = at;
        log.noisyRepeatCount = 0;
        state.lastMeaningfulLocalAt = at;
        state.noisyOnlySince = null;
        const summary = observation.summary
          ? `Output: ${observation.summary}`
          : observation.rotated
            ? `Log rotated (offset ${observation.offset})`
            : `Log advanced (+${observation.bytesAdded} B)`;
        return {
          localActivity: this.buildLocalActivity(state, "working", summary, at),
          wakeRequested: false,
        };
      }

      case "tool.started": {
        state.lastMeaningfulLocalAt = at;
        state.noisyOnlySince = null;
        this.dropSeenFailures(state);
        return {
          localActivity: this.buildLocalActivity(
            state,
            "working",
            `Running ${observation.toolName}`,
            at,
          ),
          wakeRequested: false,
        };
      }

      case "tool.completed": {
        state.lastMeaningfulLocalAt = at;
        state.noisyOnlySince = null;
        if (observation.isError) {
          const wakeEvent: SharedWakeEvent = {
            kind: "tool_failed",
            key: `tool-err:${observation.toolName}:${observation.callId ?? at}`,
            summary: observation.summary ?? `${observation.toolName} failed`,
            at,
            toolName: observation.toolName,
            ...deferred,
          };
          state.pendingWakeEvents.set(wakeEvent.key, wakeEvent);
          return {
            localActivity: this.buildLocalActivity(state, "working", wakeEvent.summary, at, true),
            wakeRequested: !deferred,
          };
        }
        return {
          localActivity: this.buildLocalActivity(
            state,
            "working",
            observation.summary ?? `Completed ${observation.toolName}`,
            at,
          ),
          wakeRequested: false,
        };
      }

      case "tool.receipt": {
        const receiptKey = `${observation.toolName}:${observation.receiptId}`;
        if (!state.durableReceipts.has(receiptKey)) {
          state.durableReceipts.set(receiptKey, {
            toolName: observation.toolName,
            receiptKind: observation.receiptKind,
            receiptId: observation.receiptId,
            summary: observation.summary,
            recordedAt: at,
          });
        }
        state.lastMeaningfulLocalAt = at;
        state.noisyOnlySince = null;

        if (observation.receiptKind === "progress_note") {
          return {
            localActivity: this.buildLocalActivity(state, "working", observation.summary, at),
            wakeRequested: false,
          };
        }

        const wakeKind: SharedWakeEvent["kind"] =
          observation.receiptKind === "recorded_submission"
            ? "receipt_recorded"
            : observation.receiptKind === "pending_user_input"
              ? "user_input_needed"
              : observation.receiptKind === "tool_failed"
                ? "tool_failed"
                : "decision_needed";

        const wakeEvent: SharedWakeEvent = {
          kind: wakeKind,
          key: `receipt:${receiptKey}`,
          summary: observation.summary,
          at,
          toolName: observation.toolName,
          receiptId: observation.receiptId,
          receiptKind: observation.receiptKind,
          ...deferred,
        };
        state.pendingWakeEvents.set(wakeEvent.key, wakeEvent);
        return {
          localActivity: this.buildLocalActivity(
            state,
            wakeKind === "user_input_needed" || wakeKind === "decision_needed"
              ? "waiting"
              : "working",
            observation.summary,
            at,
            true,
          ),
          wakeRequested: !deferred,
        };
      }

      case "session.reconnected": {
        state.reconnectedAt = at;
        // Preserve all durable receipts and active processes; avoid penalizing transport reconnect time.
        if (state.lastMeaningfulLocalAt !== null && at > state.lastMeaningfulLocalAt) {
          state.lastMeaningfulLocalAt = at;
        }
        return {
          localActivity: this.buildLocalActivity(
            state,
            "working",
            observation.reason ?? "Provider connection restored",
            at,
          ),
          wakeRequested: state.pendingWakeEvents.size > 0,
        };
      }
    }
  }

  /**
   * Evaluates every active request independently for stalls, checking state,
   * quiet healthy build deferral, and hard timeouts.
   */
  evaluateStalls(nowMs: number): {
    readonly timedOut: ReadonlyArray<{ readonly chatId: ThreadId; readonly reason: string }>;
    readonly checking: ReadonlyArray<{ readonly chatId: ThreadId; readonly requestId: TurnId }>;
    readonly wakeQueued: boolean;
  } {
    const timedOut: Array<{ chatId: ThreadId; reason: string }> = [];
    const checking: Array<{ chatId: ThreadId; requestId: TurnId }> = [];
    const probes: Array<{ state: TrackedRequestState; silentMs: number; dueInMs: number }> = [];

    for (const state of this.requests.values()) {
      const quietHealthyBuild = this.isQuietHealthyBuildActive(state, nowMs);
      const effectiveLastProgress = this.effectiveLivenessTimestamp(state);
      const silentMs = Math.max(0, nowMs - effectiveLastProgress);

      if (quietHealthyBuild) {
        // Quiet healthy build with a verified live child process: defer idle model checks
        // up to the bounded quiet-build ceiling without hiding sibling stalls.
        continue;
      }

      if (silentMs >= this.policy.hardTimeoutMs) {
        timedOut.push({
          chatId: state.chatId,
          reason:
            "The agent stopped reporting progress for this chat. Check completed work before resuming.",
        });
        continue;
      }

      if (state.probeAt !== undefined && nowMs - state.probeAt >= this.policy.checkingGraceMs) {
        checking.push({ chatId: state.chatId, requestId: state.requestId });
      }

      const firstCheck = state.statusOnly
        ? this.policy.statusOnlySilenceMs
        : this.policy.initialSilenceMs;
      const retryOffset =
        state.probeCount === 0
          ? 0
          : this.policy.exponentialBackoffOnLocal && state.hasLocalEvents
            ? this.policy.retryBaseGapMs * (2 ** state.probeCount - 1)
            : state.probeCount * this.policy.retryBaseGapMs;
      const nextCheck = firstCheck + retryOffset;

      if (state.probeCount >= this.policy.maxProbes || silentMs < nextCheck / 2) continue;
      probes.push({ state, silentMs, dueInMs: nextCheck - silentMs });
    }

    // Every check costs the account a request over the whole conversation, so chats that
    // are nearly due join one that is going out anyway. None is ever checked later.
    const wakeQueued = probes.some(({ dueInMs }) => dueInMs <= 0);
    for (const { state, silentMs, dueInMs } of probes) {
      if (!wakeQueued || dueInMs > this.policy.probeAlignMs) continue;
      state.probeCount += 1;
      state.probeAt ??= nowMs;
      const stallEvent: SharedWakeEvent = {
        kind: "stall_probe",
        key: `stall:${state.probeCount}`,
        summary:
          state.noisyOnlySince !== null
            ? `No meaningful progress for ${Math.round(silentMs / 1_000)}s (repetitive log output only)`
            : `No progress for ${Math.round(silentMs / 1_000)}s`,
        at: nowMs,
        silentMs,
        probeAttempt: state.probeCount,
      };
      state.pendingWakeEvents.set(stallEvent.key, stallEvent);
    }

    return { timedOut, checking, wakeQueued };
  }

  /**
   * Drains coalesced wakeup events across active requests, preserving every request ID
   * and event so one model prompt carries the entire batch. Events that are not yet worth a
   * prompt at `dueBy`, or belong to a request not in `only`, stay queued.
   */
  drainCoalescedWakeups(
    dueBy = Number.POSITIVE_INFINITY,
    only?: ReadonlyMap<ThreadId, TurnId>,
  ): ReadonlyArray<SharedCoalescedWakeEntry> {
    const entries: Array<SharedCoalescedWakeEntry> = [];
    for (const state of this.requests.values()) {
      if (only && only.get(state.chatId) !== state.requestId) continue;
      const events = [...state.pendingWakeEvents.values()]
        .filter((event) => (event.dueAt ?? 0) <= dueBy)
        .sort((a, b) => a.at - b.at);
      if (events.length === 0) continue;
      for (const event of events) state.pendingWakeEvents.delete(event.key);
      entries.push({
        chatId: state.chatId,
        requestId: state.requestId,
        events,
      });
    }
    return entries;
  }

  /**
   * Puts events back for a later prompt because the provider refused the one that carried
   * them. Events of a request that has ended since are left out.
   */
  requeueWakeups(entries: ReadonlyArray<SharedCoalescedWakeEntry>): void {
    for (const { chatId, requestId, events } of entries) {
      const state = this.requests.get(chatId);
      if (state?.requestId !== requestId) continue;
      for (const event of events) {
        // A newer event under the same key already says more.
        if (!state.pendingWakeEvents.has(event.key)) state.pendingWakeEvents.set(event.key, event);
      }
    }
  }

  peekPendingWakeupsFor(chatId: ThreadId): ReadonlyArray<SharedWakeEvent> {
    const state = this.requests.get(chatId);
    if (!state || state.pendingWakeEvents.size === 0) return [];
    return [...state.pendingWakeEvents.values()].sort((a, b) => a.at - b.at);
  }

  private effectiveLivenessTimestamp(state: TrackedRequestState): number {
    if (state.lastMeaningfulLocalAt === null) {
      return state.lastModelSignalAt;
    }
    return Math.max(state.lastModelSignalAt, state.lastMeaningfulLocalAt);
  }

  private isQuietHealthyBuildActive(state: TrackedRequestState, nowMs: number): boolean {
    if (state.activeProcesses.size === 0) return false;
    let freshestAliveAt = 0;
    let oldestStartAt = Number.POSITIVE_INFINITY;
    for (const proc of state.activeProcesses.values()) {
      if (proc.exited) continue;
      if (proc.lastAliveAt > freshestAliveAt) freshestAliveAt = proc.lastAliveAt;
      if (proc.startedAt < oldestStartAt) oldestStartAt = proc.startedAt;
    }
    if (oldestStartAt === Number.POSITIVE_INFINITY) return false;
    // Bound total quiet-build deferral so an infinitely wedged child process cannot hide forever.
    if (nowMs - oldestStartAt >= this.policy.quietBuildMaxMs) return false;
    // Process must have been confirmed alive recently enough (within quietBuildMaxMs).
    return nowMs - freshestAliveAt < this.policy.hardTimeoutMs;
  }

  private buildLocalActivity(
    state: TrackedRequestState,
    sharedState: "working" | "waiting" | "checking",
    summary: string,
    nowMs: number,
    forceVisible = false,
  ): SharedLocalActivityUpdate {
    const throttled =
      !forceVisible &&
      nowMs - state.lastLocalActivityEmitAt < this.policy.localActivityThrottleMs &&
      state.lastVisibleSummary === summary;
    const emitVisibleActivity = !throttled;
    if (emitVisibleActivity) {
      state.lastLocalActivityEmitAt = nowMs;
      state.lastVisibleSummary = summary;
    }
    return {
      chatId: state.chatId,
      requestId: state.requestId,
      state: sharedState,
      summary,
      refreshWatchdog: true,
      emitVisibleActivity,
    };
  }

  private closeFileWatcher(watcher: AttachedLogFileWatcher): void {
    watcher.closed = true;
    if (watcher.fsWatcher) {
      try {
        watcher.fsWatcher.close();
      } catch {
        // ignore
      }
      watcher.fsWatcher = null;
    }
    if (watcher.pollTimer) {
      clearInterval(watcher.pollTimer);
      watcher.pollTimer = null;
    }
  }

  private disposeRequestWatchers(state: TrackedRequestState): void {
    for (const watcher of state.fileWatchers.values()) {
      this.closeFileWatcher(watcher);
    }
    state.fileWatchers.clear();
    state.pendingWakeEvents.clear();
  }
}

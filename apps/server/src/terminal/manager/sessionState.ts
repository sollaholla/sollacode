import {
  TerminalResizeError,
  type TerminalAttachStreamEvent,
  type TerminalEvent,
  type TerminalOpenInput,
  type TerminalSessionSnapshot,
  type TerminalSessionStatus,
  type TerminalSummary,
} from "@t3tools/contracts";
import { getTerminalLabel } from "@t3tools/shared/terminalLabels";
import {
  nextAgentCliWorkingState,
  terminalCommandProviderDriver,
  terminalSubprocessIsWorking,
} from "@t3tools/shared/terminalProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import type { McpProviderSessionConfig } from "../../mcp/McpProviderSession.ts";
import type * as PtyAdapter from "../PtyAdapter.ts";
import type { TerminalScreen } from "../TerminalScreen.ts";

export const DEFAULT_HISTORY_LINE_LIMIT = 5_000;
export const DEFAULT_HISTORY_BYTE_LIMIT = 512 * 1024;
export const DEFAULT_PENDING_PROCESS_EVENT_BYTE_LIMIT = 256 * 1024;
/**
 * Upper bound for one coalesced output event. Big enough that a transcript
 * replay collapses into a handful of events, small enough that a single
 * websocket frame and client write stay cheap.
 */
export const MAX_COALESCED_OUTPUT_CHARS = 128 * 1024;
export const DEFAULT_PERSIST_DEBOUNCE_MS = 40;
export const DEFAULT_SUBPROCESS_POLL_INTERVAL_MS = 1_000;
// While every running terminal is quiet, the process snapshot runs only on
// every Nth tick, to still catch a child started without terminal I/O.
export const QUIET_SUBPROCESS_SNAPSHOT_EVERY_TICKS = 30;
export const DEFAULT_PROCESS_KILL_GRACE_MS = 1_000;
export const DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS = 128;
export const FINAL_SUBPROCESS_POLL_TIMEOUT_MS = 5_000;
export const DEFAULT_OPEN_COLS = 120;
export const DEFAULT_OPEN_ROWS = 30;
/** Floor under accepted PTY resizes; smaller grids are transient client layout. */
export const MIN_PTY_RESIZE_COLS = 10;
export const MIN_PTY_RESIZE_ROWS = 4;

/**
 * How long the geometry owner's claim outlives its last open/write/resize.
 * While fresh, resize requests from other clients are ignored so machines
 * viewing the same terminal cannot ping-pong the PTY between their pane
 * grids (every width swap makes ConPTY rewrap its whole buffer and
 * full-screen TUIs repaint). Once stale, any client may take over.
 */
export const TERMINAL_GEOMETRY_OWNER_STALE_MS = 60_000;

export const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
export const nowMillis = Effect.map(DateTime.now, DateTime.toEpochMillis);

export const MAX_TERMINAL_LABEL_LENGTH = 128;
export const TERMINAL_HISTORY_TRUNCATION_MARKER = "[Earlier terminal output truncated]\n";
export const TERMINAL_LIVE_TRUNCATION_MARKER =
  "\r\n[Terminal output truncated because the consumer fell behind]\r\n";
export const terminalTextEncoder = new TextEncoder();
export const terminalTextDecoder = new TextDecoder();

export class TerminalSubprocessCheckError extends Schema.TaggedErrorClass<TerminalSubprocessCheckError>()(
  "TerminalSubprocessCheckError",
  {
    cause: Schema.optional(Schema.Defect()),
    terminalPid: Schema.Number,
    command: Schema.Literals(["powershell", "pgrep", "ps"]),
  },
) {
  override get message(): string {
    return `Failed to inspect terminal subprocesses for PID ${this.terminalPid} with ${this.command}`;
  }
}

export class TerminalProcessSignalError extends Schema.TaggedErrorClass<TerminalProcessSignalError>()(
  "TerminalProcessSignalError",
  {
    cause: Schema.optional(Schema.Defect()),
    signal: Schema.Literals(["SIGTERM", "SIGKILL"]),
    terminalPid: Schema.Number,
  },
) {
  override get message(): string {
    return `Failed to send ${this.signal} to terminal process ${this.terminalPid}`;
  }
}

export interface TerminalSubprocessInspectResult {
  readonly hasRunningSubprocess: boolean;
  readonly childCommand: string | null;
  readonly processIds: ReadonlyArray<number>;
  readonly processArgs?: string | null;
}

export interface TerminalSubprocessInspector {
  (
    terminalPid: number,
  ): Effect.Effect<TerminalSubprocessInspectResult, TerminalSubprocessCheckError>;
}

export interface ShellCandidate {
  shell: string;
  args?: string[];
}

export interface TerminalStartInput extends TerminalOpenInput {
  cols: number;
  rows: number;
}

export interface TerminalSessionState {
  threadId: string;
  terminalId: string;
  cwd: string;
  worktreePath: string | null;
  status: TerminalSessionStatus;
  pid: number | null;
  history: string;
  screen?: TerminalScreen;
  pendingHistoryControlSequence: string;
  pendingProcessEvents: Array<PendingProcessEvent>;
  pendingProcessEventIndex: number;
  pendingProcessEventBytes: number;
  processEventDrainRunning: boolean;
  outputPaused?: boolean;
  exitCode: number | null;
  exitSignal: number | null;
  updatedAt: string;
  eventSequence: number;
  cols: number;
  rows: number;
  process: PtyAdapter.PtyProcess | null;
  unsubscribeData: (() => void) | null;
  unsubscribeExit: (() => void) | null;
  hasRunningSubprocess: boolean;
  /** True when the foreground child is mid-turn, not an idle agent TUI. */
  working: boolean;
  /** Last time an agent TUI frame looked mid-turn; used to debounce idle. */
  workingLastBusyAtMs: number | null;
  /** When `working` last flipped on; the UI's "Working for" clock. */
  workingSince: string | null;
  /** Last time the PTY produced output; gates busy markers frozen in history. */
  lastDataAtMs: number | null;
  /** Client whose grid the PTY currently follows; see TERMINAL_GEOMETRY_OWNER_STALE_MS. */
  geometryOwnerClientId: string | null;
  /** Last open/write/resize from the owner; staleness lets another client take over. */
  geometryOwnerActiveAtMs: number | null;
  /** Normalized child command name when `hasRunningSubprocess`; cleared when idle. */
  childCommandLabel: string | null;
  /** Last known CLI session id for id-specific resume; independent of live subprocess. */
  agentCliSessionId: string | null;
  /** Ephemeral MCP credential owned only by this PTY; never persisted. */
  agentMcpProviderSessionId: string | null;
  runtimeEnv: Record<string, string> | null;
}

export interface PersistHistoryRequest {
  history: string;
  immediate: boolean;
}

export type PendingProcessEvent =
  | { type: "output"; data: string }
  | { type: "truncated"; data: string }
  | { type: "exit"; event: PtyAdapter.PtyExitEvent };

export type DrainProcessEventAction =
  | { type: "idle" }
  | {
      type: "output";
      threadId: string;
      terminalId: string;
      sequence: number;
      history: string | null;
      data: string;
      workingChanged: boolean;
      screenParsed: Promise<void> | undefined;
    }
  | {
      type: "exit";
      process: PtyAdapter.PtyProcess | null;
      threadId: string;
      terminalId: string;
      sequence: number;
      exitCode: number | null;
      exitSignal: number | null;
      agentMcpProviderSessionId: string | null;
    };

export interface TerminalManagerState {
  sessions: Map<string, TerminalSessionState>;
  killFibers: Map<PtyAdapter.PtyProcess, Fiber.Fiber<void, never>>;
}

export interface TerminalManagerOptions {
  /** Resolves server-owned credentials at spawn; never stores them in launch context. */
  resolveProviderEnvironment?: (
    environment: NodeJS.ProcessEnv,
  ) => Effect.Effect<NodeJS.ProcessEnv, PtyAdapter.PtySpawnError>;
  logsDir: string;
  historyLineLimit?: number;
  historyByteLimit?: number;
  pendingProcessEventByteLimit?: number;
  ptyAdapter: PtyAdapter.PtyAdapter["Service"];
  shellResolver?: () => string;
  env?: NodeJS.ProcessEnv;
  subprocessInspector?: TerminalSubprocessInspector;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  maxRetainedInactiveSessions?: number;
  resolveAgentCliSessionId?: (input: {
    readonly command: string;
    readonly processIds: ReadonlyArray<number>;
    readonly processArgs: string | null;
    readonly preferredSessionId?: string | null;
  }) => Effect.Effect<string | null>;
  registerTerminalProcesses?: (input: {
    readonly threadId: string;
    readonly terminalId: string;
    readonly processIds: ReadonlyArray<number>;
  }) => Effect.Effect<void>;
  unregisterTerminal?: (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) => Effect.Effect<void>;
  issueTerminalAgentMcpCredential?: (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) => Effect.Effect<McpProviderSessionConfig | null>;
  revokeTerminalAgentMcpCredential?: (providerSessionId: string) => Effect.Effect<void>;
  touchTerminalAgentMcpCredential?: (providerSessionId: string) => Effect.Effect<void>;
}

/**
 * Whether `clientId` may resize the PTY right now. Anonymous requests (old
 * clients) may only resize an unowned or stale-owned grid, so a machine the
 * user is actively typing on cannot be stomped by a passive viewer.
 */
export function geometryOwnerAllowsResize(
  session: Pick<TerminalSessionState, "geometryOwnerClientId" | "geometryOwnerActiveAtMs">,
  clientId: string | undefined,
  nowMs: number,
): boolean {
  const owner = session.geometryOwnerClientId;
  if (owner === null) return true;
  if (clientId !== undefined && owner === clientId) return true;
  const activeAt = session.geometryOwnerActiveAtMs;
  return activeAt === null || nowMs - activeAt >= TERMINAL_GEOMETRY_OWNER_STALE_MS;
}

/** Returns true when ownership moved to a different client. */
export function claimGeometryOwner(
  session: TerminalSessionState,
  clientId: string | undefined,
  nowMs: number,
): boolean {
  if (clientId === undefined) return false;
  const changed = session.geometryOwnerClientId !== clientId;
  session.geometryOwnerClientId = clientId;
  session.geometryOwnerActiveAtMs = nowMs;
  return changed;
}

export const resizePtyProcess = (
  session: TerminalSessionState,
  process: PtyAdapter.PtyProcess,
  cols: number,
  rows: number,
) =>
  Effect.try({
    try: () => process.resize(cols, rows),
    catch: (cause) =>
      new TerminalResizeError({
        threadId: session.threadId,
        terminalId: session.terminalId,
        terminalPid: process.pid,
        cols,
        rows,
        cause,
      }),
  });

export function truncateTerminalWireLabel(value: string): string {
  if (value.length <= MAX_TERMINAL_LABEL_LENGTH) return value;
  return value.slice(0, MAX_TERMINAL_LABEL_LENGTH);
}

/** Windows has USERPROFILE, not HOME; without the fallback every home-dir
    lookup (grok/claude active sessions, claude transcripts — so all agent
    CLI resume detection) silently failed there. */
export function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  if (typeof env.HOME === "string" && env.HOME.length > 0) {
    return env.HOME;
  }
  if (typeof env.USERPROFILE === "string" && env.USERPROFILE.length > 0) {
    return env.USERPROFILE;
  }
  return "";
}

function looksSessionBusy(session: TerminalSessionState): boolean {
  return terminalSubprocessIsWorking({
    hasRunningSubprocess: session.hasRunningSubprocess,
    command: session.childCommandLabel,
    history: session.history,
  });
}

/** Returns true when `session.working` changed. */
export function sampleSessionWorking(session: TerminalSessionState, nowMs: number): boolean {
  const looksBusy = looksSessionBusy(session);
  if (terminalCommandProviderDriver(session.childCommandLabel) === null) {
    const changed = looksBusy !== session.working;
    session.working = looksBusy;
    session.workingLastBusyAtMs = null;
    if (changed) {
      session.workingSince = looksBusy ? DateTime.formatIso(DateTime.makeUnsafe(nowMs)) : null;
    }
    return changed;
  }
  const next = nextAgentCliWorkingState({
    currentlyWorking: session.working,
    looksBusy,
    lastBusyAtMs: session.workingLastBusyAtMs,
    nowMs,
    lastOutputAtMs: session.lastDataAtMs,
  });
  const changed = next.working !== session.working;
  session.working = next.working;
  session.workingLastBusyAtMs = next.lastBusyAtMs;
  if (changed) {
    session.workingSince = next.working ? DateTime.formatIso(DateTime.makeUnsafe(nowMs)) : null;
  }
  return changed;
}

export function terminalWireLabel(session: TerminalSessionState): string {
  if (session.hasRunningSubprocess && session.childCommandLabel) {
    const trimmed = session.childCommandLabel.trim();
    if (trimmed.length > 0) {
      return truncateTerminalWireLabel(trimmed);
    }
  }
  return truncateTerminalWireLabel(getTerminalLabel(session.terminalId));
}

export const snapshot = Effect.fn("terminal.snapshot")(function* (session: TerminalSessionState) {
  const result: TerminalSessionSnapshot = {
    ...(session.process?.windowsPty ? { windowsPty: session.process.windowsPty } : {}),
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    history: session.history,
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    label: terminalWireLabel(session),
    updatedAt: session.updatedAt,
    sequence: session.eventSequence,
    cols: session.cols,
    rows: session.rows,
  };
  const pendingControlSequence = session.pendingHistoryControlSequence;
  if (!session.screen) return result;
  const screen = yield* Effect.promise(() => session.screen!.capture(DEFAULT_HISTORY_BYTE_LIMIT));
  return { ...result, screen: { ...screen, data: screen.data + pendingControlSequence } };
});

export function summary(session: TerminalSessionState): TerminalSummary {
  return {
    ...(session.process?.windowsPty ? { windowsPty: session.process.windowsPty } : {}),
    threadId: session.threadId,
    terminalId: session.terminalId,
    cwd: session.cwd,
    worktreePath: session.worktreePath,
    status: session.status,
    pid: session.pid,
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    hasRunningSubprocess: session.hasRunningSubprocess,
    working: session.working,
    ...(session.workingSince !== null ? { workingSince: session.workingSince } : {}),
    label: terminalWireLabel(session),
    updatedAt: session.updatedAt,
    cols: session.cols,
    rows: session.rows,
    ...(session.geometryOwnerClientId !== null
      ? { geometryOwner: session.geometryOwnerClientId }
      : {}),
  };
}

export function shouldPublishTerminalMetadataEvent(event: TerminalEvent): boolean {
  switch (event.type) {
    case "started":
    case "restarted":
    case "exited":
    case "closed":
    case "error":
    case "activity":
      return true;
    case "output":
    case "cleared":
      return false;
  }
}

export function terminalEventToAttachEvent(event: TerminalEvent): TerminalAttachStreamEvent | null {
  switch (event.type) {
    case "started":
      return {
        type: "snapshot",
        snapshot: event.snapshot,
      };
    case "output":
    case "exited":
    case "closed":
    case "error":
    case "cleared":
    case "restarted":
    case "activity":
      return event;
  }
}

export function isDuplicateAttachSnapshotEvent(
  event: TerminalEvent,
  initialSnapshot: TerminalSessionSnapshot,
) {
  return typeof event.sequence === "number" && typeof initialSnapshot.sequence === "number"
    ? event.sequence <= initialSnapshot.sequence
    : event.type === "started" &&
        event.snapshot.threadId === initialSnapshot.threadId &&
        event.snapshot.terminalId === initialSnapshot.terminalId &&
        event.snapshot.updatedAt <= initialSnapshot.updatedAt;
}

export function advanceEventSequence(session: TerminalSessionState): {
  readonly updatedAt: string;
  readonly sequence: number;
} {
  const updatedAt = DateTime.formatIso(DateTime.nowUnsafe());
  session.eventSequence += 1;
  session.updatedAt = updatedAt;
  return { updatedAt, sequence: session.eventSequence };
}

export function cleanupProcessHandles(session: TerminalSessionState): void {
  session.unsubscribeData?.();
  session.unsubscribeData = null;
  session.unsubscribeExit?.();
  session.unsubscribeExit = null;
  if (session.outputPaused) session.process?.resume?.();
  session.outputPaused = false;
}

export function terminalUtf8ByteLength(value: string): number {
  return terminalTextEncoder.encode(value).byteLength;
}

export function trimTerminalTextToUtf8Tail(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const encoded = terminalTextEncoder.encode(value);
  if (encoded.byteLength <= maxBytes) return value;

  let start = encoded.byteLength - maxBytes;
  while (start < encoded.length) {
    const byte = encoded[start];
    if (byte === undefined || (byte & 0b1100_0000) !== 0b1000_0000) break;
    start += 1;
  }
  return terminalTextDecoder.decode(encoded.subarray(start));
}

function compactProcessedEvents(session: TerminalSessionState): void {
  if (session.pendingProcessEventIndex <= 0) return;
  session.pendingProcessEvents = session.pendingProcessEvents.slice(
    session.pendingProcessEventIndex,
  );
  session.pendingProcessEventIndex = 0;
}

function boundPendingOutputEvents(session: TerminalSessionState, maxPendingBytes: number): void {
  if (session.pendingProcessEventBytes <= maxPendingBytes) return;

  const exitEvents = session.pendingProcessEvents.filter((event) => event.type === "exit");
  const output = session.pendingProcessEvents
    .filter((event) => event.type === "output")
    .map((event) => event.data)
    .join("");
  const markerBytes = terminalUtf8ByteLength(TERMINAL_LIVE_TRUNCATION_MARKER);
  const retainedOutput = trimTerminalTextToUtf8Tail(
    output,
    Math.max(0, maxPendingBytes - markerBytes),
  );
  const boundedOutput: PendingProcessEvent[] = [
    { type: "truncated", data: TERMINAL_LIVE_TRUNCATION_MARKER },
    ...(retainedOutput.length > 0
      ? ([{ type: "output", data: retainedOutput }] satisfies PendingProcessEvent[])
      : []),
  ];

  session.pendingProcessEvents = [...boundedOutput, ...exitEvents];
  session.pendingProcessEventIndex = 0;
  session.pendingProcessEventBytes = boundedOutput.reduce(
    (bytes, event) => bytes + (event.type === "exit" ? 0 : terminalUtf8ByteLength(event.data)),
    0,
  );
}

export function enqueueProcessEvent(
  session: TerminalSessionState,
  expectedPid: number,
  event: PendingProcessEvent,
  maxPendingBytes: number,
): boolean {
  if (!session.process || session.status !== "running" || session.pid !== expectedPid) {
    return false;
  }

  compactProcessedEvents(session);
  session.pendingProcessEvents.push(event);
  if (event.type !== "exit") {
    session.pendingProcessEventBytes += terminalUtf8ByteLength(event.data);
    if (session.process.pause && session.process.resume) {
      if (session.pendingProcessEventBytes >= maxPendingBytes && !session.outputPaused) {
        session.process.pause();
        session.outputPaused = true;
      }
    } else {
      boundPendingOutputEvents(session, maxPendingBytes);
    }
  }
  if (session.processEventDrainRunning) {
    return false;
  }

  session.processEventDrainRunning = true;
  return true;
}

export function legacySafeThreadId(threadId: string): string {
  return threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function toSafeThreadId(threadId: string): string {
  return `terminal_${Encoding.encodeBase64Url(threadId)}`;
}

export function toSafeTerminalId(terminalId: string): string {
  return Encoding.encodeBase64Url(terminalId);
}

export function toSessionKey(threadId: string, terminalId: string): string {
  return `${threadId}\u0000${terminalId}`;
}

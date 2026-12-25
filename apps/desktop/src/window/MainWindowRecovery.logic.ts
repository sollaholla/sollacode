import type {
  DesktopMainWindowLossReason,
  DesktopMainWindowStatus,
  DesktopPrimaryConnectionPhase,
} from "@t3tools/contracts";

import { isSameOriginRendererNavigation } from "./DesktopWindowSecurity.ts";

/** Wait before each automatic reload. Its length is the limit on attempts. */
export const RELOAD_DELAYS_MS = [1_000, 5_000, 15_000] as const;
/** How long a page may take to connect. Its own retries back off to 16 seconds. */
export const CONNECT_DEADLINE_MS = 30_000;
/** Time connected after which a window gets all its attempts back. */
export const HEALTHY_AFTER_MS = 5 * 60_000;

const ERR_ABORTED = -3;
const AUTO_RESUME_QUERY_PARAMETER = "solla_auto_resume";

/**
 * - `idle`: nothing to do.
 * - `awaiting-reconnect`: the server is back and the page has until the deadline to reconnect.
 * - `awaiting-server`: the page is lost, and reloading has to wait for the server.
 * - `reload-scheduled`: a reload starts when the timer fires.
 * - `reloading`: a reload started, and the new page has until the deadline to connect.
 * - `failed`: every attempt is used up.
 */
export type RecoveryPhase =
  | "idle"
  | "awaiting-reconnect"
  | "awaiting-server"
  | "reload-scheduled"
  | "reloading"
  | "failed";

export interface RecoveryState {
  readonly phase: RecoveryPhase;
  readonly serverReady: boolean;
  /** The renderer is gone, or its page never loaded. */
  readonly pageLost: boolean;
  /** What the current page last said, or null while it has said nothing. */
  readonly connection: DesktopPrimaryConnectionPhase | null;
  /** False from the start of a reload until the new page replaces the old one. */
  readonly pageCommitted: boolean;
  readonly attempts: number;
  readonly connectedSinceMs: number | null;
  readonly disconnectedSinceMs: number;
  /** Why the page was lost, kept until a page connects again. */
  readonly lossReason: DesktopMainWindowLossReason | null;
  /** Whether any page has connected since the app started. */
  readonly everConnected: boolean;
}

export type RecoveryEvent =
  | { readonly type: "window-opened" }
  | { readonly type: "server-ready" }
  | { readonly type: "server-not-ready" }
  | { readonly type: "page-lost"; readonly reason: DesktopMainWindowLossReason }
  | { readonly type: "page-committed" }
  | { readonly type: "connection-reported"; readonly connection: DesktopPrimaryConnectionPhase }
  | { readonly type: "timer-fired" }
  /** A person asked for the window. */
  | { readonly type: "activated" };

export type ReloadResult = DesktopMainWindowLossReason | "connected" | "blocked" | "server-stopped";

export type RecoveryAction =
  | { readonly type: "set-timer"; readonly delayMs: number }
  | { readonly type: "clear-timer" }
  | {
      readonly type: "reload";
      readonly attempt: number;
      readonly reason: DesktopMainWindowLossReason;
    }
  | { readonly type: "reload-result"; readonly attempt: number; readonly result: ReloadResult }
  | { readonly type: "show-overlay"; readonly reason: "reload-failed" | "server-down" }
  | { readonly type: "close-overlay" };

export interface RecoveryStep {
  readonly state: RecoveryState;
  readonly actions: ReadonlyArray<RecoveryAction>;
}

export function initialRecoveryState(serverReady: boolean, nowMs: number): RecoveryState {
  return {
    phase: "idle",
    serverReady,
    pageLost: false,
    connection: null,
    pageCommitted: true,
    attempts: 0,
    connectedSinceMs: null,
    disconnectedSinceMs: nowMs,
    lossReason: null,
    everConnected: false,
  };
}

/** Whether the page has a deadline to connect in this phase. */
const isAwaitingConnection = (state: RecoveryState): boolean =>
  state.phase === "reloading" || state.phase === "awaiting-reconnect";

/** A crash explains what follows it, so a later symptom doesn't replace it. */
function withLossReason(state: RecoveryState, reason: DesktopMainWindowLossReason): RecoveryState {
  const isSymptom = reason === "load-failed" || reason === "not-connected";
  return isSymptom && state.lossReason !== null ? state : { ...state, lossReason: reason };
}

/** Ends a connected stretch, and gives the attempts back if it was long enough. */
function endConnectedStretch(state: RecoveryState, nowMs: number): RecoveryState {
  if (state.connectedSinceMs === null) return state;
  return {
    ...state,
    attempts: nowMs - state.connectedSinceMs >= HEALTHY_AFTER_MS ? 0 : state.attempts,
    connectedSinceMs: null,
    disconnectedSinceMs: nowMs,
  };
}

function scheduleReload(state: RecoveryState): RecoveryStep {
  const delayMs = RELOAD_DELAYS_MS[state.attempts];
  return delayMs === undefined
    ? {
        state: { ...state, phase: "failed" },
        actions: [{ type: "clear-timer" }, { type: "show-overlay", reason: "reload-failed" }],
      }
    : {
        state: { ...state, phase: "reload-scheduled" },
        actions: [{ type: "set-timer", delayMs }],
      };
}

function startReload(state: RecoveryState): RecoveryStep {
  const attempt = state.attempts + 1;
  return {
    state: {
      ...state,
      phase: "reloading",
      attempts: attempt,
      pageLost: false,
      connection: null,
      pageCommitted: false,
    },
    actions: [
      { type: "reload", attempt, reason: state.lossReason ?? "not-connected" },
      { type: "set-timer", delayMs: CONNECT_DEADLINE_MS },
    ],
  };
}

function onPageLost(
  previous: RecoveryState,
  reason: DesktopMainWindowLossReason,
  nowMs: number,
): RecoveryStep {
  const state: RecoveryState = {
    ...withLossReason(endConnectedStretch(previous, nowMs), reason),
    pageLost: true,
    connection: null,
  };
  const result: ReadonlyArray<RecoveryAction> =
    previous.phase === "reloading"
      ? [{ type: "reload-result", attempt: previous.attempts, result: reason }]
      : [];
  // One loss can arrive as several events. A reload that is already on its way covers them.
  if (state.phase === "failed" || state.phase === "reload-scheduled") {
    return { state, actions: result };
  }
  if (!state.serverReady) {
    return {
      state: { ...state, phase: "awaiting-server" },
      actions: [...result, { type: "clear-timer" }],
    };
  }
  const next = scheduleReload(state);
  return { state: next.state, actions: [...result, ...next.actions] };
}

function onConnectionReported(
  state: RecoveryState,
  connection: DesktopPrimaryConnectionPhase,
  nowMs: number,
): RecoveryStep {
  // The page being replaced can still speak until the new one takes over.
  if (state.pageLost || !state.pageCommitted) return { state, actions: [] };

  if (connection === "connected") {
    return {
      state: {
        ...state,
        phase: "idle",
        connection,
        connectedSinceMs: state.connectedSinceMs ?? nowMs,
        lossReason: null,
        everConnected: true,
      },
      actions: [
        { type: "clear-timer" },
        ...(state.phase === "reloading"
          ? [{ type: "reload-result", attempt: state.attempts, result: "connected" } as const]
          : []),
        { type: "close-overlay" },
      ],
    };
  }

  const next: RecoveryState = { ...endConnectedStretch(state, nowMs), connection };
  if (!isAwaitingConnection(state)) return { state: next, actions: [] };
  // The page isn't trying to connect, so a reload would change nothing.
  if (connection === "offline") return { state: next, actions: [{ type: "clear-timer" }] };
  // The page explains a refusal to the person itself. One reload may fix an old
  // sign-in, more would only repeat the refusal.
  if (connection === "blocked" && state.phase === "reloading") {
    return {
      state: { ...next, phase: "idle" },
      actions: [
        { type: "clear-timer" },
        { type: "reload-result", attempt: state.attempts, result: "blocked" },
        { type: "close-overlay" },
      ],
    };
  }
  return { state: next, actions: restartDeadlineAfterOffline(state) };
}

function restartDeadlineAfterOffline(previous: RecoveryState): ReadonlyArray<RecoveryAction> {
  return isAwaitingConnection(previous) && previous.connection === "offline"
    ? [{ type: "set-timer", delayMs: CONNECT_DEADLINE_MS }]
    : [];
}

function onPageCommitted(state: RecoveryState, nowMs: number): RecoveryStep {
  return {
    state: {
      ...endConnectedStretch(state, nowMs),
      phase: state.phase === "awaiting-server" ? "idle" : state.phase,
      pageLost: false,
      connection: null,
      pageCommitted: true,
    },
    actions: restartDeadlineAfterOffline(state),
  };
}

function onServerReady(previous: RecoveryState): RecoveryStep {
  const state: RecoveryState = { ...previous, serverReady: true };
  if (state.phase === "failed") {
    // A server restart is a change worth one more try, but not a full set.
    return scheduleReload({
      ...state,
      attempts: Math.min(state.attempts, RELOAD_DELAYS_MS.length - 1),
    });
  }
  if (state.pageLost) {
    return state.phase === "reload-scheduled" ? { state, actions: [] } : scheduleReload(state);
  }
  // The page can reconnect before the server's readiness check finishes.
  if (state.connection === "connected" || state.phase !== "idle") return { state, actions: [] };
  return {
    state: { ...state, phase: "awaiting-reconnect" },
    actions:
      state.connection === "offline" ? [] : [{ type: "set-timer", delayMs: CONNECT_DEADLINE_MS }],
  };
}

function onServerNotReady(previous: RecoveryState, nowMs: number): RecoveryStep {
  const state: RecoveryState = {
    ...endConnectedStretch(previous, nowMs),
    serverReady: false,
    connection: null,
  };
  if (state.phase === "failed") return { state, actions: [] };
  const reloading = state.phase === "reloading";
  return {
    state: {
      ...state,
      phase: state.pageLost ? "awaiting-server" : "idle",
      // The server went away under this attempt, so it says nothing about the page.
      attempts: reloading ? state.attempts - 1 : state.attempts,
    },
    actions: [
      { type: "clear-timer" },
      ...(reloading
        ? [{ type: "reload-result", attempt: state.attempts, result: "server-stopped" } as const]
        : []),
    ],
  };
}

function onTimerFired(state: RecoveryState): RecoveryStep {
  if (!state.serverReady) return { state, actions: [] };
  switch (state.phase) {
    case "reload-scheduled":
      return startReload(state);
    case "awaiting-reconnect":
      return scheduleReload(withLossReason(state, "not-connected"));
    case "reloading": {
      const next = scheduleReload(withLossReason(state, "not-connected"));
      return {
        state: next.state,
        actions: [
          { type: "reload-result", attempt: state.attempts, result: "not-connected" },
          ...next.actions,
        ],
      };
    }
    case "idle":
    case "awaiting-server":
    case "failed":
      return { state, actions: [] };
  }
}

function onActivated(state: RecoveryState): RecoveryStep {
  const broken = state.pageLost || state.phase === "reload-scheduled" || state.phase === "failed";
  if (!broken) return { state, actions: [] };
  if (!state.serverReady) {
    return { state, actions: [{ type: "show-overlay", reason: "server-down" }] };
  }
  const next = startReload({ ...state, attempts: 0 });
  return { state: next.state, actions: [{ type: "close-overlay" }, ...next.actions] };
}

/** Decides what to do about the main window's page. No clock, window or timer in here. */
export function stepRecovery(
  state: RecoveryState,
  event: RecoveryEvent,
  nowMs: number,
): RecoveryStep {
  switch (event.type) {
    case "window-opened":
      return {
        state: {
          ...initialRecoveryState(state.serverReady, nowMs),
          everConnected: state.everConnected,
        },
        actions: [{ type: "clear-timer" }],
      };
    case "server-ready":
      return onServerReady(state);
    case "server-not-ready":
      return onServerNotReady(state, nowMs);
    case "page-lost":
      return onPageLost(state, event.reason, nowMs);
    case "page-committed":
      return onPageCommitted(state, nowMs);
    case "connection-reported":
      return onConnectionReported(state, event.connection, nowMs);
    case "timer-fired":
      return onTimerFired(state);
    case "activated":
      return onActivated(state);
  }
}

/** What the server is told, so a browser tool error can say what is known. */
export function mainWindowStatus(state: RecoveryState): DesktopMainWindowStatus {
  if (state.connectedSinceMs !== null) {
    return { state: "connected", sinceUnixMs: state.connectedSinceMs };
  }
  return {
    state:
      state.phase === "failed"
        ? "failed"
        : state.phase === "reload-scheduled" || state.phase === "reloading"
          ? "reloading"
          : "disconnected",
    sinceUnixMs: state.disconnectedSinceMs,
    ...(state.lossReason === null ? {} : { reason: state.lossReason }),
  };
}

/** Null for an exit or a load that isn't a loss: a clean exit, or a replaced navigation. */
export function rendererLossReason(reason: string): DesktopMainWindowLossReason | null {
  switch (reason) {
    case "clean-exit":
      return null;
    case "oom":
    case "memory-eviction":
      return "out-of-memory";
    default:
      return "crashed";
  }
}

export function isLostPageLoad(errorCode: number): boolean {
  return errorCode !== ERR_ABORTED;
}

/**
 * Where a reload goes. Reloading in place keeps the chat the person had open;
 * a new address is needed when the page never loaded, or when it still carries
 * the one-time request to resume work, which must not run a second time.
 */
export function resolveReloadTarget(input: {
  readonly currentUrl: string;
  /** The address the window opened with, which may ask to resume work. */
  readonly applicationUrl: string;
  readonly everConnected: boolean;
}): { readonly type: "in-place" } | { readonly type: "address"; readonly url: string } {
  const isAppPage = isSameOriginRendererNavigation({
    applicationUrl: input.applicationUrl,
    navigationUrl: input.currentUrl,
  });
  const url = new URL(isAppPage ? input.currentUrl : input.applicationUrl);
  const resumes = url.searchParams.has(AUTO_RESUME_QUERY_PARAMETER);
  if (isAppPage && !(resumes && input.everConnected)) return { type: "in-place" };
  if (input.everConnected) url.searchParams.delete(AUTO_RESUME_QUERY_PARAMETER);
  return { type: "address", url: url.toString() };
}

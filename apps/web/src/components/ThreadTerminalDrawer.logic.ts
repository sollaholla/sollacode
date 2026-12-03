/**
 * Pure and DOM-level helpers behind the thread terminal drawer: drawer
 * sizing, xterm fit and preview scaling, PTY geometry ownership, replay
 * de-duplication (`terminalBufferWritePlan`), the "Restoring terminal" overlay
 * gate, initial tail-follow, missing-session recovery, and the xterm theme
 * read from the app's CSS variables. React lives in ThreadTerminalDrawer.tsx.
 */
import type { TerminalStreamCursor } from "@t3tools/client-runtime/state/terminal";
import { getActiveColorTheme } from "../hooks/useTheme";
import { colorThemeTerminalColors } from "../theme/colorThemes";
import { FitAddon } from "@xterm/addon-fit";

import { Terminal, type ITheme } from "@xterm/xterm";
import { DEFAULT_THREAD_TERMINAL_HEIGHT, MAX_TERMINALS_PER_GROUP } from "../types";

export const MIN_DRAWER_HEIGHT = 180;
export const MAX_DRAWER_HEIGHT_RATIO = 0.75;
export const MULTI_CLICK_SELECTION_ACTION_DELAY_MS = 260;
export const EMPTY_TERMINAL_IDS: readonly string[] = [];
/**
 * Quiet window after the last viewport change before the cell grid and PTY
 * are committed. While the burst is in flight the last raster is CSS-scaled
 * to the new pane so WebGL does not clear on every divider tick.
 */
export const TERMINAL_PTY_RESIZE_SETTLE_MS = 100;
/**
 * Initial history is parsed by xterm asynchronously. Keep the viewport pinned
 * briefly while that replay drains, then hand scroll ownership back to the
 * user. The write-complete callback performs one final authoritative scroll.
 */
export const TERMINAL_INITIAL_FOLLOW_TAIL_MS = 1_500;
export const TERMINAL_INITIAL_FOLLOW_TAIL_TICK_MS = 50;
/**
 * Replayed history can provoke one more PTY repaint after xterm finishes
 * parsing the retained buffer. Keep each pane covered until those follow-up
 * writes have been quiet for this long, with a ceiling for busy sessions.
 */
export const TERMINAL_REPLAY_OVERLAY_QUIET_MS = 100;
export const TERMINAL_REPLAY_OVERLAY_MAX_SETTLE_MS = 500;

/**
 * Resets xterm's mouse/focus tracking modes locally (never sent to the PTY).
 * Replayed bytes can leave tracking enabled after the program that wanted it
 * is gone, which makes xterm type mouse reports into the shell as garbage.
 */
export const TERMINAL_STALE_TRACKING_RESET =
  "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1005l\x1b[?1006l\x1b[?1015l";
export function dataTransferHasType(types: readonly string[], mime: string): boolean {
  return types.includes(mime);
}

export function maxDrawerHeight(): number {
  if (typeof window === "undefined") return DEFAULT_THREAD_TERMINAL_HEIGHT;
  return Math.max(MIN_DRAWER_HEIGHT, Math.floor(window.innerHeight * MAX_DRAWER_HEIGHT_RATIO));
}

export function clampDrawerHeight(height: number): number {
  const safeHeight = Number.isFinite(height) ? height : DEFAULT_THREAD_TERMINAL_HEIGHT;
  const maxHeight = maxDrawerHeight();
  return Math.min(Math.max(Math.round(safeHeight), MIN_DRAWER_HEIGHT), maxHeight);
}

export function writeSystemMessage(terminal: Terminal, message: string): void {
  terminal.write(`\r\n[terminal] ${message}\r\n`);
}

export function writeTerminalBuffer(
  terminal: Terminal,
  buffer: string,
  onParsed?: () => void,
): void {
  // reset() clears the surface and tracking modes without the RIS flash of
  // writing `\u001bc` as a PTY chunk (that briefly shows an empty frame).
  terminal.reset();
  if (buffer.length > 0) {
    terminal.write(buffer, onParsed);
  } else {
    onParsed?.();
  }
}

export function fitTerminalSafely(fitAddon: FitAddon): boolean {
  try {
    fitAddon.fit();
    return true;
  } catch {
    return false;
  }
}

export function proposeTerminalDimensions(
  fitAddon: FitAddon,
): { cols: number; rows: number } | null {
  try {
    const proposed = fitAddon.proposeDimensions();
    if (!proposed || proposed.cols < 1 || proposed.rows < 1) {
      return null;
    }
    if (!Number.isFinite(proposed.cols) || !Number.isFinite(proposed.rows)) {
      return null;
    }
    return { cols: proposed.cols, rows: proposed.rows };
  } catch {
    return null;
  }
}

export function fitAndRefreshTerminalViewport(
  terminal: Terminal,
  fitAddon: FitAddon,
): { cols: number; rows: number } | null {
  const wasAtBottom = terminal.buffer.active.viewportY >= terminal.buffer.active.baseY;
  const previousCols = terminal.cols;
  const previousRows = terminal.rows;
  const proposed = proposeTerminalDimensions(fitAddon);
  if (proposed) {
    if (proposed.cols !== terminal.cols || proposed.rows !== terminal.rows) {
      try {
        // FitAddon.fit() clears the renderer before resize, which flashes a
        // blank frame on every divider tick. resize() updates the grid in
        // place and lets the current buffer paint into the new canvas.
        terminal.resize(proposed.cols, proposed.rows);
        // xterm remeasures characters during resize (fonts/DPR can change
        // while a pane is mirrored). Settle that correction synchronously,
        // before painting or reporting a grid that the host would resize twice.
        const measured = proposeTerminalDimensions(fitAddon);
        if (measured && (measured.cols !== terminal.cols || measured.rows !== terminal.rows)) {
          terminal.resize(measured.cols, measured.rows);
        }
      } catch {
        if (!fitTerminalSafely(fitAddon)) {
          return null;
        }
      }
    }
  } else if (!fitTerminalSafely(fitAddon)) {
    return null;
  }
  const geometryChanged = terminal.cols !== previousCols || terminal.rows !== previousRows;
  if (wasAtBottom && geometryChanged) {
    terminal.scrollToBottom();
  }
  return terminal.cols > 0 && terminal.rows > 0
    ? { cols: terminal.cols, rows: terminal.rows }
    : null;
}

/**
 * Smallest geometry worth reporting to the shared PTY. Split and drawer
 * animations pass through near-zero panes, and committing those transient
 * sizes is destructive on Windows: ConPTY rewraps its entire buffer to the
 * new width and re-emits it, so a 1–2 column resize turns the whole
 * scrollback into a one-character-per-line stream that is then frozen into
 * shared history. Below the floor the local grid still fits the pane; the
 * PTY just keeps its last sane size until layout settles.
 */
export const MIN_REPORTABLE_PTY_COLS = 10;
export const MIN_REPORTABLE_PTY_ROWS = 4;

/**
 * Whether a pane may be split into another.
 *
 * The right panel passes `allowSplit: false`: it shows one terminal per tab,
 * and a split would hide a second terminal behind a tab that can only name and
 * close one of them. Exported so that guarantee has a test that does not depend
 * on rendering xterm.
 */
export function canSplitTerminalGroup(input: {
  readonly allowSplit: boolean;
  readonly groupSize: number;
}): boolean {
  return input.allowSplit && input.groupSize < MAX_TERMINALS_PER_GROUP;
}

export function isReportablePtyGeometry(geometry: { cols: number; rows: number }): boolean {
  return geometry.cols >= MIN_REPORTABLE_PTY_COLS && geometry.rows >= MIN_REPORTABLE_PTY_ROWS;
}

/**
 * How long after the user's last interaction this window may keep driving
 * the shared PTY's geometry. The PTY is shared by every client viewing the
 * thread; if all of them fit-and-report their own pane, the last writer
 * wins and every other viewer renders a mismatched grid — full-screen
 * programs then overprint garbage (their absolute cursor addresses assume
 * the PTY's grid). So only the client the user is actually using resizes;
 * everyone else adopts the server-reported grid and scales it to fit.
 */
export const TERMINAL_GEOMETRY_DRIVER_IDLE_MS = 30_000;

export function isGeometryDriverState(input: {
  hasFocus: boolean;
  lastUserActivityAt: number;
  nowMs: number;
}): boolean {
  return (
    input.hasFocus && input.nowMs - input.lastUserActivityAt <= TERMINAL_GEOMETRY_DRIVER_IDLE_MS
  );
}

// Window-wide input tracking shared by every terminal on the page. Read
// through the accessors below; only this module writes the values.
let terminalUserActivityAt = 0;
let terminalPointerButtons = 0;
let terminalUserActivityTrackingInstalled = false;

/** When the person last typed, clicked, or resized anything in this window. */
export function lastTerminalUserActivityAt(): number {
  return terminalUserActivityAt;
}

/** Records a deliberate local layout action, such as claiming PTY geometry. */
export function noteTerminalUserActivity(nowMs: number = Date.now()): void {
  terminalUserActivityAt = nowMs;
}

/** Whether a pointer button is still held, e.g. while dragging a divider. */
export function isTerminalPointerHeld(): boolean {
  return terminalPointerButtons !== 0;
}

/** Only an observed local size change following input may take a remote grid. */
export function terminalLayoutChangeClaimsGeometry(input: {
  previous: { width: number; height: number } | null;
  current: { width: number; height: number };
  hasFocus: boolean;
  lastUserActivityAt: number;
  nowMs: number;
}): boolean {
  return (
    input.previous !== null &&
    (input.previous.width !== input.current.width ||
      input.previous.height !== input.current.height) &&
    hasRenderableTerminalViewportSize(input.current) &&
    input.hasFocus &&
    input.lastUserActivityAt > 0 &&
    input.nowMs - input.lastUserActivityAt <= 1_000
  );
}

export function ensureTerminalUserActivityTracking(): void {
  if (terminalUserActivityTrackingInstalled || typeof window === "undefined") {
    return;
  }
  terminalUserActivityTrackingInstalled = true;
  const record = () => {
    terminalUserActivityAt = Date.now();
  };
  window.addEventListener("keydown", record, { capture: true, passive: true });
  window.addEventListener("pointerdown", record, { capture: true, passive: true });
  window.addEventListener(
    "pointerdown",
    (event) => {
      terminalPointerButtons = event.buttons;
    },
    { capture: true, passive: true },
  );
  window.addEventListener(
    "pointerup",
    () => {
      terminalPointerButtons = 0;
      record();
    },
    { capture: true, passive: true },
  );
  window.addEventListener(
    "pointercancel",
    () => {
      terminalPointerButtons = 0;
    },
    { capture: true, passive: true },
  );
  window.addEventListener("blur", () => {
    terminalPointerButtons = 0;
  });
  window.addEventListener("wheel", record, { capture: true, passive: true });
  window.addEventListener(
    "pointermove",
    (event) => {
      if (event.buttons !== 0) record();
    },
    { capture: true, passive: true },
  );
  // Native window edges do not send DOM pointerdown events. A focused
  // window resize is itself user activity, including after a long idle.
  window.addEventListener(
    "resize",
    () => {
      if (document.hasFocus()) record();
    },
    { passive: true },
  );
}

export function clientIsGeometryDriver(): boolean {
  return isGeometryDriverState({
    hasFocus: typeof document !== "undefined" && document.hasFocus(),
    lastUserActivityAt: terminalUserActivityAt,
    nowMs: Date.now(),
  });
}

export type TerminalResizeSyncPlan = "skip" | "commit" | "preview";

export function planTerminalResizeSync(input: {
  hasCommittedViewport: boolean;
  colsChanged: boolean;
  rowsChanged: boolean;
}): TerminalResizeSyncPlan {
  if (!input.colsChanged && !input.rowsChanged) {
    return "skip";
  }
  return input.hasCommittedViewport ? "preview" : "commit";
}

export function terminalViewportPreviewScale(
  fitted: { width: number; height: number },
  current: { width: number; height: number },
  initialScale = 1,
): { x: number; y: number } | null {
  if (fitted.width <= 0 || fitted.height <= 0 || current.width <= 0 || current.height <= 0) {
    return null;
  }
  const x = (current.width / fitted.width) * initialScale;
  const y = (current.height / fitted.height) * initialScale;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }
  if (Math.abs(x - 1) < 0.01 && Math.abs(y - 1) < 0.01) {
    return null;
  }
  return { x, y };
}

export function applyTerminalViewportPreviewScale(
  element: HTMLElement,
  scale: { x: number; y: number } | null,
): void {
  if (scale === null) {
    element.style.transform = "";
    element.style.willChange = "";
    return;
  }
  element.style.transformOrigin = "0 0";
  element.style.willChange = "transform";
  element.style.transform = `scale(${scale.x}, ${scale.y})`;
}

export type TerminalBufferWritePlan =
  | { kind: "append"; data: string }
  | { kind: "replace"; data: string };

export function kmpLongestPrefixSuffix(pattern: string): number[] {
  const lps = Array.from({ length: pattern.length }, () => 0);
  let length = 0;
  let i = 1;
  while (i < pattern.length) {
    if (pattern[i] === pattern[length]) {
      length += 1;
      lps[i] = length;
      i += 1;
    } else if (length > 0) {
      length = lps[length - 1] ?? 0;
    } else {
      lps[i] = 0;
      i += 1;
    }
  }
  return lps;
}

/**
 * Longest suffix of `left` that is a prefix of `right`. Used to recover the
 * overlap after the client trims a prefix off the live PTY history.
 */
export function longestSuffixPrefixOverlap(left: string, right: string): number {
  if (left.length === 0 || right.length === 0) {
    return 0;
  }
  const lps = kmpLongestPrefixSuffix(right);
  let matched = 0;
  const start = Math.max(0, left.length - right.length);
  for (let i = start; i < left.length; ) {
    if (left[i] === right[matched]) {
      i += 1;
      matched += 1;
      if (matched === right.length) {
        return right.length;
      }
    } else if (matched > 0) {
      matched = lps[matched - 1] ?? 0;
    } else {
      i += 1;
    }
  }
  return matched;
}

export const MIN_TRUNCATION_OVERLAP_CHARS = 32;
export const OVERLAP_ANCHOR_CHARS = 64;
export const MAX_OVERLAP_ANCHOR_ATTEMPTS = 8;

/**
 * Fast path for the steady state at the history byte cap: `right` is `left`
 * with some prefix trimmed off plus a small appended tail, so anchoring
 * `right`'s first characters inside `left` and verifying the overlap directly
 * avoids building a KMP table over the whole capped buffer on every output
 * chunk. Returns the same longest overlap KMP would find whenever that
 * overlap is at least the anchor length and verifies within the attempt
 * budget; returns null (caller falls back to KMP) otherwise.
 */
export function anchoredSuffixPrefixOverlap(left: string, right: string): number | null {
  if (right.length < OVERLAP_ANCHOR_CHARS) {
    return null;
  }
  const needle = right.slice(0, OVERLAP_ANCHOR_CHARS);
  let from = Math.max(0, left.length - right.length);
  for (let attempt = 0; attempt < MAX_OVERLAP_ANCHOR_ATTEMPTS; attempt += 1) {
    const at = left.indexOf(needle, from);
    if (at < 0) {
      return null;
    }
    if (right.startsWith(left.slice(at))) {
      return left.length - at;
    }
    from = at + 1;
  }
  return null;
}

/**
 * Decide whether the next xterm write is a live tail or a true reset.
 *
 * Client history is byte-capped from the start. Treating that trim as a
 * full rewrite replays hundreds of kilobytes of TUI frames (often starting
 * mid-escape-sequence) and is what made the viewport flicker and show
 * garbage at the top.
 */
export function terminalBufferWritePlan(
  previous: string,
  current: string,
  cursors?: {
    previous?: TerminalStreamCursor | undefined;
    current?: TerminalStreamCursor | undefined;
  },
): TerminalBufferWritePlan {
  if (cursors?.current) {
    if (cursors.previous?.generation === cursors.current.generation) {
      const added = cursors.current.offset - cursors.previous.offset;
      if (added >= 0 && added <= current.length) {
        return { kind: "append", data: added === 0 ? "" : current.slice(-added) };
      }
    }
    return { kind: "replace", data: current };
  }
  if (current === previous) {
    return { kind: "append", data: "" };
  }
  if (previous.length === 0 || current.length === 0) {
    return { kind: "replace", data: current };
  }
  if (current.startsWith(previous)) {
    return { kind: "append", data: current.slice(previous.length) };
  }
  const overlap =
    anchoredSuffixPrefixOverlap(previous, current) ?? longestSuffixPrefixOverlap(previous, current);
  const minLength = Math.min(previous.length, current.length);
  if (overlap >= MIN_TRUNCATION_OVERLAP_CHARS && overlap * 2 >= minLength) {
    return { kind: "append", data: current.slice(overlap) };
  }
  return { kind: "replace", data: current };
}

/**
 * Whether a buffer write may carry terminal queries that were already
 * answered — or that nobody is waiting on any more — so that xterm's replies
 * to them must be swallowed rather than typed into the PTY.
 *
 * A full replay (initial attach, or a `replace` after the buffer diverged) is
 * history: its OSC colour queries, DA and cursor-position requests were
 * answered when they first went out. Bytes that arrive while the pane is
 * hidden or being restored are the same kind of catch-up. A live append to a
 * visible pane is the opposite case: the foreground program asked *now* and
 * is waiting for the answer. Muse Code, for one, gives up and exits when its
 * cursor-position query goes unanswered for a few seconds — every live chunk
 * used to count as replay, so that answer never left the browser.
 */
export function terminalWriteParsesStaleQueries(input: {
  readonly writeKind: "append" | "replace";
  readonly dataLength: number;
  readonly previousVersion: number;
  readonly surfaceVisible: boolean;
  readonly documentHidden: boolean;
  readonly visibilityRestorePending: boolean;
}): boolean {
  if (input.dataLength === 0) return false;
  if (input.writeKind === "replace" || input.previousVersion === 0) return true;
  return input.visibilityRestorePending || !input.surfaceVisible || input.documentHidden;
}

export function shouldFollowInitialTerminalTail(input: {
  previousVersion: number;
  currentLength: number;
}): boolean {
  return input.previousVersion === 0 && input.currentLength > 0;
}

export function terminalReplayOverlayDisposition(input: {
  previousVersion: number;
  currentVersion: number;
  currentLength: number;
}): "unchanged" | "reveal-now" | "reveal-after-write" {
  if (input.previousVersion !== 0 || input.currentVersion === 0) {
    return "unchanged";
  }
  return input.currentLength > 0 ? "reveal-after-write" : "reveal-now";
}

export function shouldShowInitialTerminalReplayOverlay(locallyOpening: boolean): boolean {
  return !locallyOpening;
}

export interface TerminalReplayOverlayTimerApi {
  setTimeout: (callback: () => void, delayMs: number) => number;
  clearTimeout: (timeoutId: number) => void;
}

export function createTerminalReplayOverlayGate(
  reveal: () => void,
  timerApi: TerminalReplayOverlayTimerApi,
  quietMs = TERMINAL_REPLAY_OVERLAY_QUIET_MS,
  maxSettleMs = TERMINAL_REPLAY_OVERLAY_MAX_SETTLE_MS,
): {
  markInitialReplayParsed: () => void;
  beginCatchUpWrite: () => void;
  endCatchUpWrite: () => void;
  revealImmediately: () => void;
  dispose: () => void;
} {
  let quietTimeoutId: number | null = null;
  let maxTimeoutId: number | null = null;
  let pendingCatchUpWrites = 0;
  let initialReplayParsed = false;
  let finished = false;

  const clearQuietTimeout = () => {
    if (quietTimeoutId === null) return;
    timerApi.clearTimeout(quietTimeoutId);
    quietTimeoutId = null;
  };
  const clearTimers = () => {
    clearQuietTimeout();
    if (maxTimeoutId !== null) {
      timerApi.clearTimeout(maxTimeoutId);
      maxTimeoutId = null;
    }
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimers();
    reveal();
  };
  const armQuietWindow = () => {
    if (finished || !initialReplayParsed || pendingCatchUpWrites > 0) return;
    clearQuietTimeout();
    quietTimeoutId = timerApi.setTimeout(finish, quietMs);
  };

  return {
    markInitialReplayParsed: () => {
      if (finished || initialReplayParsed) return;
      initialReplayParsed = true;
      maxTimeoutId = timerApi.setTimeout(finish, maxSettleMs);
      armQuietWindow();
    },
    beginCatchUpWrite: () => {
      if (finished) return;
      pendingCatchUpWrites += 1;
      clearQuietTimeout();
    },
    endCatchUpWrite: () => {
      if (finished) return;
      pendingCatchUpWrites = Math.max(0, pendingCatchUpWrites - 1);
      armQuietWindow();
    },
    revealImmediately: finish,
    dispose: () => {
      if (finished) return;
      finished = true;
      clearTimers();
    },
  };
}

export function hasRenderableTerminalViewportSize(size: {
  width: number;
  height: number;
}): boolean {
  return size.width > 0 && size.height > 0;
}

export interface TerminalLayoutFrameApi {
  request: (callback: () => void) => number;
  cancel: (frameId: number) => void;
}

export interface TerminalFollowTailTimerApi {
  setInterval: (callback: () => void, delayMs: number) => number;
  clearInterval: (intervalId: number) => void;
  setTimeout: (callback: () => void, delayMs: number) => number;
  clearTimeout: (timeoutId: number) => void;
}

export function createTerminalInitialFollowTail(
  scrollToBottom: () => void,
  timerApi: TerminalFollowTailTimerApi,
  durationMs = TERMINAL_INITIAL_FOLLOW_TAIL_MS,
): { start: () => void; settle: () => void; dispose: () => void } {
  let intervalId: number | null = null;
  let timeoutId: number | null = null;
  let disposed = false;

  const stop = () => {
    if (intervalId !== null) {
      timerApi.clearInterval(intervalId);
      intervalId = null;
    }
    timeoutId = null;
  };

  return {
    start: () => {
      if (disposed) return;
      scrollToBottom();
      if (intervalId === null) {
        intervalId = timerApi.setInterval(scrollToBottom, TERMINAL_INITIAL_FOLLOW_TAIL_TICK_MS);
      }
      if (timeoutId !== null) {
        timerApi.clearTimeout(timeoutId);
      }
      timeoutId = timerApi.setTimeout(stop, durationMs);
    },
    settle: () => {
      if (!disposed) scrollToBottom();
    },
    dispose: () => {
      disposed = true;
      if (timeoutId !== null) {
        timerApi.clearTimeout(timeoutId);
        timeoutId = null;
      }
      stop();
    },
  };
}

export function isMissingTerminalSessionError(message: string | null): boolean {
  return message?.includes("Unknown terminal thread") === true;
}

export function createMissingTerminalSessionRecovery(options: {
  announce: () => void;
  reopen: () => Promise<boolean>;
  refresh: () => void;
}): {
  recover: () => Promise<boolean>;
  isActive: () => boolean;
  reset: () => void;
  dispose: () => void;
} {
  let attempted = false;
  let disposed = false;
  let inFlight: Promise<boolean> | null = null;

  return {
    recover: () => {
      if (disposed) return Promise.resolve(false);
      if (inFlight !== null) return inFlight;
      if (attempted) return Promise.resolve(true);

      attempted = true;
      options.announce();
      inFlight = options
        .reopen()
        .then((reopened) => {
          if (disposed) return false;
          if (!reopened) {
            attempted = false;
            return false;
          }
          options.refresh();
          return true;
        })
        .catch(() => {
          attempted = false;
          return false;
        })
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    },
    isActive: () => attempted || inFlight !== null,
    reset: () => {
      if (inFlight === null) attempted = false;
    },
    dispose: () => {
      disposed = true;
    },
  };
}

export function createTerminalLayoutScheduler(
  syncLayout: () => void,
  frameApi: TerminalLayoutFrameApi,
): { schedule: () => void; dispose: () => void } {
  let frameId: number | null = null;
  return {
    schedule: () => {
      if (frameId !== null) return;
      frameId = frameApi.request(() => {
        frameId = null;
        syncLayout();
      });
    },
    dispose: () => {
      if (frameId === null) return;
      frameApi.cancel(frameId);
      frameId = null;
    },
  };
}

export function runtimeEnvSignature(runtimeEnv: Record<string, string> | undefined): string {
  if (!runtimeEnv) return "";
  return JSON.stringify(
    Object.entries(runtimeEnv)
      .filter(([key, value]) => key.length > 0 && typeof value === "string")
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey)),
  );
}

export function normalizeComputedColor(value: string | null | undefined, fallback: string): string {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return fallback;
  }
  return value ?? fallback;
}

export function terminalThemeFromApp(mountElement?: HTMLElement | null): ITheme {
  const isDark = document.documentElement.classList.contains("dark");
  const fallbackBackground = isDark ? "rgb(14, 18, 24)" : "rgb(255, 255, 255)";
  const fallbackForeground = isDark ? "rgb(237, 241, 247)" : "rgb(28, 33, 41)";
  const drawerSurface =
    mountElement?.closest(".thread-terminal-drawer") ??
    document.querySelector(".thread-terminal-drawer") ??
    document.body;
  const drawerStyles = getComputedStyle(drawerSurface);
  const bodyStyles = getComputedStyle(document.body);
  const background = normalizeComputedColor(
    drawerStyles.backgroundColor,
    normalizeComputedColor(bodyStyles.backgroundColor, fallbackBackground),
  );
  const foreground = normalizeComputedColor(
    drawerStyles.color,
    normalizeComputedColor(bodyStyles.color, fallbackForeground),
  );

  const colorTheme = getActiveColorTheme();
  if (colorTheme) {
    return { background, foreground, ...colorThemeTerminalColors(colorTheme) };
  }

  if (isDark) {
    return {
      background,
      foreground,
      // Gold caret and selection on the page black; the ANSI ramp is muted
      // and evenly weighted so a busy build log reads as one texture.
      cursor: "rgb(217, 169, 58)",
      cursorAccent: "rgb(5, 5, 5)",
      selectionBackground: "rgba(217, 169, 58, 0.28)",
      selectionInactiveBackground: "rgba(217, 169, 58, 0.16)",
      scrollbarSliderBackground: "rgba(255, 255, 255, 0.10)",
      scrollbarSliderHoverBackground: "rgba(217, 169, 58, 0.45)",
      scrollbarSliderActiveBackground: "rgba(217, 169, 58, 0.6)",
      black: "rgb(28, 28, 31)",
      red: "rgb(240, 113, 120)",
      green: "rgb(152, 210, 121)",
      yellow: "rgb(224, 175, 104)",
      blue: "rgb(122, 162, 247)",
      magenta: "rgb(187, 154, 247)",
      cyan: "rgb(125, 207, 255)",
      white: "rgb(200, 204, 212)",
      brightBlack: "rgb(96, 100, 110)",
      brightRed: "rgb(255, 143, 150)",
      brightGreen: "rgb(181, 232, 154)",
      brightYellow: "rgb(245, 205, 138)",
      brightBlue: "rgb(157, 188, 255)",
      brightMagenta: "rgb(210, 186, 255)",
      brightCyan: "rgb(163, 224, 255)",
      brightWhite: "rgb(240, 241, 245)",
    };
  }

  return {
    background,
    foreground,
    cursor: "rgb(176, 124, 20)",
    cursorAccent: "rgb(255, 255, 255)",
    selectionBackground: "rgba(217, 169, 58, 0.28)",
    selectionInactiveBackground: "rgba(217, 169, 58, 0.16)",
    scrollbarSliderBackground: "rgba(0, 0, 0, 0.15)",
    scrollbarSliderHoverBackground: "rgba(0, 0, 0, 0.25)",
    scrollbarSliderActiveBackground: "rgba(0, 0, 0, 0.3)",
    black: "rgb(44, 53, 66)",
    red: "rgb(191, 70, 87)",
    green: "rgb(60, 126, 86)",
    yellow: "rgb(146, 112, 35)",
    blue: "rgb(72, 102, 163)",
    magenta: "rgb(132, 86, 149)",
    cyan: "rgb(53, 127, 141)",
    white: "rgb(210, 215, 223)",
    brightBlack: "rgb(112, 123, 140)",
    brightRed: "rgb(212, 95, 112)",
    brightGreen: "rgb(85, 148, 111)",
    brightYellow: "rgb(173, 133, 45)",
    brightBlue: "rgb(91, 124, 194)",
    brightMagenta: "rgb(153, 107, 172)",
    brightCyan: "rgb(70, 149, 164)",
    brightWhite: "rgb(236, 240, 246)",
  };
}

export function getTerminalSelectionRect(mountElement: HTMLElement): DOMRect | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return null;
  }

  const range = selection.getRangeAt(0);
  const commonAncestor = range.commonAncestorContainer;
  const selectionRoot =
    commonAncestor instanceof Element ? commonAncestor : commonAncestor.parentElement;
  if (!(selectionRoot instanceof Element) || !mountElement.contains(selectionRoot)) {
    return null;
  }

  const rects = Array.from(range.getClientRects()).filter(
    (rect) => rect.width > 0 || rect.height > 0,
  );
  if (rects.length > 0) {
    return rects[rects.length - 1] ?? null;
  }

  const boundingRect = range.getBoundingClientRect();
  return boundingRect.width > 0 || boundingRect.height > 0 ? boundingRect : null;
}

export function resolveTerminalSelectionActionPosition(options: {
  bounds: { left: number; top: number; width: number; height: number };
  selectionRect: { right: number; bottom: number } | null;
  pointer: { x: number; y: number } | null;
  viewport?: { width: number; height: number } | null;
}): { x: number; y: number } {
  const { bounds, selectionRect, pointer, viewport } = options;
  const viewportWidth =
    viewport?.width ??
    (typeof window === "undefined" ? bounds.left + bounds.width + 8 : window.innerWidth);
  const viewportHeight =
    viewport?.height ??
    (typeof window === "undefined" ? bounds.top + bounds.height + 8 : window.innerHeight);
  const drawerLeft = Math.round(bounds.left);
  const drawerTop = Math.round(bounds.top);
  const drawerRight = Math.round(bounds.left + bounds.width);
  const drawerBottom = Math.round(bounds.top + bounds.height);
  const preferredX =
    selectionRect !== null
      ? Math.round(selectionRect.right)
      : pointer === null
        ? Math.round(bounds.left + bounds.width - 140)
        : Math.max(drawerLeft, Math.min(Math.round(pointer.x), drawerRight));
  const preferredY =
    selectionRect !== null
      ? Math.round(selectionRect.bottom + 4)
      : pointer === null
        ? Math.round(bounds.top + 12)
        : Math.max(drawerTop, Math.min(Math.round(pointer.y), drawerBottom));
  return {
    x: Math.max(8, Math.min(preferredX, Math.max(viewportWidth - 8, 8))),
    y: Math.max(8, Math.min(preferredY, Math.max(viewportHeight - 8, 8))),
  };
}

export function terminalSelectionActionDelayForClickCount(clickCount: number): number {
  return clickCount >= 2 ? MULTI_CLICK_SELECTION_ACTION_DELAY_MS : 0;
}

export function shouldHandleTerminalSelectionMouseUp(
  selectionGestureActive: boolean,
  button: number,
): boolean {
  return selectionGestureActive && button === 0;
}

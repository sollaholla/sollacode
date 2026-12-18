import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { useEffect, useLayoutEffect, useState } from "react";

import {
  CONNECTION_LOSS_SHOW_AFTER_MS,
  useConnectionLossShown,
  useSustained,
} from "../../hooks/useConnectionLossShown";

/**
 * How long a live Vibe view may wait for its first value before the page
 * stops saying "Loading" and explains the wait: "Reconnecting" when the link
 * dropped during the wait, otherwise "Still waiting". Counted from the start
 * of the wait, so a link that comes back between drops cannot reset it.
 */
export const VIBE_FIRST_VALUE_WAIT_MS = 10_000;

/** How long "Up to date" lingers after a stale board receives fresh data. */
export const VIBE_UP_TO_DATE_LINGER_MS = 4_000;

/**
 * What a live Vibe view (board or overview) should say about its data:
 * - `loading`: no value yet, and no reason to explain the wait.
 * - `unreachable`: no value, and the connection is down or dropped during a
 *   wait of {@link VIBE_FIRST_VALUE_WAIT_MS}.
 * - `waiting`: no value after that long, or after a loss that has since
 *   recovered, with nothing else to blame.
 * Once the wait is explained it never returns to `loading`, so the card
 * cannot flash on every reconnect; it holds until a value arrives.
 * - `stale`: a value is shown, but the connection was lost and nothing newer
 *   has arrived since. Cleared by the next value, not by reconnecting.
 * - `updated`: a stale view just received fresh data; lingers briefly.
 * - `live`: nothing to say.
 */
export type VibeLiveDataStatus =
  | "loading"
  | "unreachable"
  | "waiting"
  | "stale"
  | "updated"
  | "live";

export interface VibeLiveDataInput {
  /** Resets everything when it changes (environment and board). */
  readonly key: string;
  /** Latest value; its identity changes on every emission. `null` before the first. */
  readonly value: object | null;
  /** The environment's connection is not up right now. */
  readonly down: boolean;
  /** The connection loss has lasted long enough to show (see {@link useVibeConnectionLossVisible}). */
  readonly lossVisible: boolean;
}

export interface VibeLiveDataTracker {
  readonly key: string;
  readonly hasValue: boolean;
  /** Whether the link was down at the last observation; `null` before the first. */
  readonly wasDown: boolean | null;
  readonly lossVisible: boolean;
  /** When the current wait for a first value began. */
  readonly waitingSince: number | null;
  /** Connected-to-down transitions during the current wait. */
  readonly drops: number;
  /** The current wait reached {@link VIBE_FIRST_VALUE_WAIT_MS}. */
  readonly overdue: boolean;
  /** A connection loss showed during the current wait. */
  readonly lossShownWhileWaiting: boolean;
  /** The value on screen when the loss became visible; stale while it still is. */
  readonly staleValue: object | null;
  readonly updatedUntil: number | null;
}

function initialTracker(key: string): VibeLiveDataTracker {
  return {
    key,
    hasValue: false,
    wasDown: null,
    lossVisible: false,
    waitingSince: null,
    drops: 0,
    overdue: false,
    lossShownWhileWaiting: false,
    staleValue: null,
    updatedUntil: null,
  };
}

function sameTracker(left: VibeLiveDataTracker, right: VibeLiveDataTracker): boolean {
  return (
    left.key === right.key &&
    left.hasValue === right.hasValue &&
    left.wasDown === right.wasDown &&
    left.lossVisible === right.lossVisible &&
    left.waitingSince === right.waitingSince &&
    left.drops === right.drops &&
    left.overdue === right.overdue &&
    left.lossShownWhileWaiting === right.lossShownWhileWaiting &&
    left.staleValue === right.staleValue &&
    left.updatedUntil === right.updatedUntil
  );
}

/**
 * Folds the current inputs into the tracker. Pure: returns `previous` itself
 * when nothing changed, so callers can store it as React state. A new value
 * alone changes nothing unless it ends a stale period, so ordinary updates
 * cost no extra render.
 */
export function advanceVibeLiveData(
  previous: VibeLiveDataTracker | null,
  input: VibeLiveDataInput,
  now: number,
): VibeLiveDataTracker {
  const base =
    previous === null || previous.key !== input.key ? initialTracker(input.key) : previous;
  // A first attempt that has not connected yet is not a drop.
  const dropped = input.down && base.wasDown === false;
  let next: VibeLiveDataTracker;
  if (input.value === null) {
    const waitingSince = base.waitingSince ?? now;
    next = {
      key: base.key,
      hasValue: false,
      wasDown: input.down,
      lossVisible: input.lossVisible,
      waitingSince,
      drops: base.drops + (dropped ? 1 : 0),
      overdue: base.overdue || now - waitingSince >= VIBE_FIRST_VALUE_WAIT_MS,
      lossShownWhileWaiting: base.lossShownWhileWaiting || input.lossVisible,
      staleValue: null,
      updatedUntil: null,
    };
  } else {
    let staleValue = base.staleValue;
    let updatedUntil =
      base.updatedUntil !== null && base.updatedUntil > now ? base.updatedUntil : null;
    if (staleValue !== null && input.value !== staleValue) {
      staleValue = null;
      updatedUntil = now + VIBE_UP_TO_DATE_LINGER_MS;
    }
    if (input.lossVisible && staleValue === null) {
      staleValue = input.value;
      updatedUntil = null;
    }
    next = {
      key: base.key,
      hasValue: true,
      wasDown: input.down,
      lossVisible: input.lossVisible,
      waitingSince: null,
      drops: 0,
      overdue: false,
      lossShownWhileWaiting: false,
      staleValue,
      updatedUntil,
    };
  }
  return previous !== null && sameTracker(previous, next) ? previous : next;
}

export function vibeLiveDataStatus(tracker: VibeLiveDataTracker): VibeLiveDataStatus {
  if (!tracker.hasValue) {
    if (tracker.lossVisible || (tracker.drops > 0 && tracker.overdue)) return "unreachable";
    return tracker.overdue || tracker.lossShownWhileWaiting ? "waiting" : "loading";
  }
  if (tracker.staleValue !== null) return "stale";
  if (tracker.updatedUntil !== null) return "updated";
  return "live";
}

/**
 * When the tracker next changes with time alone (the end of the first-value
 * wait or of the "Up to date" linger), or `null`.
 */
export function vibeLiveDataNextChangeAt(tracker: VibeLiveDataTracker): number | null {
  if (!tracker.hasValue) {
    return !tracker.overdue && tracker.waitingSince !== null
      ? tracker.waitingSince + VIBE_FIRST_VALUE_WAIT_MS
      : null;
  }
  return tracker.updatedUntil;
}

type ConnectionLike = Pick<EnvironmentConnectionPresentation, "phase" | "lostConnectionAt">;

/**
 * Whether an environment's lost connection should be shown, following the
 * shared rule: a failed connection (it gave up) at once, otherwise after it
 * has been down for {@link CONNECTION_LOSS_SHOW_AFTER_MS}, timed from the loss
 * itself when known so this view agrees with the rest of the app.
 */
export function useVibeConnectionLossVisible(connection: ConnectionLike | null): boolean {
  const down = connection === null || connection.phase !== "connected";
  const sustained = useSustained(down, CONNECTION_LOSS_SHOW_AFTER_MS);
  const shownSinceLoss = useConnectionLossShown(connection);
  if (!down) return false;
  if (connection?.phase === "error") return true;
  return sustained || (shownSinceLoss && connection?.lostConnectionAt !== undefined);
}

export interface VibeLiveDataState {
  readonly status: VibeLiveDataStatus;
  /** The link dropped more than once while the view waited for its first value. */
  readonly keepsDropping: boolean;
}

/**
 * Tracks whether a live Vibe view's data can be trusted, from its latest value
 * and its environment's connection. Holds at most one timer, only while a
 * change is due, so nothing repaints continuously.
 */
export function useVibeLiveDataStatus(options: {
  readonly key: string;
  readonly value: object | null;
  readonly connection: ConnectionLike | null;
}): VibeLiveDataState {
  const { key, value, connection } = options;
  const down = connection === null || connection.phase !== "connected";
  const lossVisible = useVibeConnectionLossVisible(connection);
  const [tracker, setTracker] = useState<VibeLiveDataTracker>(() => initialTracker(key));
  const [tick, setTick] = useState(0);
  // The clock is read here, never during render (the React Compiler memoizes
  // render-time reads). A layout effect applies the change before paint.
  useLayoutEffect(() => {
    setTracker((previous) =>
      advanceVibeLiveData(previous, { key, value, down, lossVisible }, Date.now()),
    );
  }, [key, value, down, lossVisible, tick]);

  const current = tracker.key === key ? tracker : initialTracker(key);
  const dueAt = vibeLiveDataNextChangeAt(current);
  useEffect(() => {
    if (dueAt === null) return;
    const timer = setTimeout(() => setTick((count) => count + 1), Math.max(0, dueAt - Date.now()));
    return () => clearTimeout(timer);
  }, [dueAt, tick]);

  return {
    status: vibeLiveDataStatus(current),
    keepsDropping: !current.hasValue && current.drops > 1,
  };
}

import * as Predicate from "effect/Predicate";

/**
 * Claude's limits are fixed windows: usage inside one only climbs until the
 * window ends or a banked reset is used. Different CLIs and reads report the
 * same window at slightly different moments, so the shown percentage jumped
 * between them (7%, 10%, 7%). These helpers keep each window at the highest
 * value seen for it, and let a value fall only when the window rolled over or
 * a reset was used. A reset used outside Solla Code is worked out from the
 * account's own full reads.
 */

/** Two reports of one window can disagree on its end by seconds; windows are hours apart. */
const SAME_WINDOW_TOLERANCE_MS = 60 * 60_000;

/**
 * How far below the shown figure a full read must be to suggest a reset. Reports
 * of one window that merely disagree differ by a few points.
 */
const RESET_FALL_POINTS = 10;

/**
 * `"higher"` keeps the larger value; `"lower"` the smaller, for just after a
 * reset. A set names the windows that were reset: those keep the smaller value
 * and every other window the larger. See `windowsOf` for the names.
 */
export type ClaudeUsageHold = "higher" | "lower" | ReadonlySet<string>;

/** What is known about one account's resets. */
export interface ClaudeUsageTrack {
  /** The last reset, and the windows it covered. */
  readonly reset?: { readonly at: number; readonly windows: "all" | ReadonlySet<string> };
  /** Windows that read far below the shown figure in the last full read. */
  readonly low?: { readonly readAt: number; readonly windows: ReadonlySet<string> };
}

const utilizationOf = (window: Record<string, unknown>): number | null =>
  typeof window.utilization === "number" && Number.isFinite(window.utilization)
    ? window.utilization
    : null;

const resetsAtOf = (window: Record<string, unknown>): number => {
  const raw = window.resets_at;
  return typeof raw === "string" ? Date.parse(raw) : Number.NaN;
};

/**
 * Which period `next` reports, next to `previous`: a later one, one that has
 * already ended, or the same one. A report without an end time counts as the same.
 */
const periodOf = (
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
): "later" | "ended" | "same" => {
  const apart = resetsAtOf(next) - resetsAtOf(previous);
  if (apart > SAME_WINDOW_TOLERANCE_MS) return "later";
  return apart < -SAME_WINDOW_TOLERANCE_MS ? "ended" : "same";
};

const holdWindow = (
  name: string,
  previous: unknown,
  next: unknown,
  hold: ClaudeUsageHold,
): unknown => {
  if (!Predicate.isObject(previous) || !Predicate.isObject(next)) return next;
  const before = utilizationOf(previous);
  const after = utilizationOf(next);
  if (before === null || after === null) return next;
  const period = periodOf(previous, next);
  // A later window started: its count starts over.
  if (period === "later") return next;
  // A report from a window that has already ended says nothing about this one.
  if (period === "ended") return previous;
  const lower = typeof hold === "string" ? hold === "lower" : hold.has(name);
  const kept = lower ? Math.min(before, after) : Math.max(before, after);
  return kept === after ? next : { ...next, utilization: kept };
};

const modelWindowName = (entry: unknown): string | null =>
  Predicate.isObject(entry) && typeof entry.display_name === "string"
    ? `model_scoped:${entry.display_name}`
    : null;

/** Every window in a reading by name: its key, or `model_scoped:<display name>`. */
const windowsOf = (limits: Record<string, unknown>): ReadonlyMap<string, unknown> => {
  const windows = new Map<string, unknown>();
  for (const [key, value] of Object.entries(limits)) {
    if (key !== "model_scoped") {
      windows.set(key, value);
      continue;
    }
    for (const entry of Array.isArray(value) ? value : []) {
      const name = modelWindowName(entry);
      if (name !== null && !windows.has(name)) windows.set(name, entry);
    }
  }
  return windows;
};

/**
 * Returns `next` with each window's utilization held against `previous`.
 * Windows only one side reports, and everything outside `rate_limits`, come
 * from `next` unchanged.
 */
export const holdClaudeUsageWindows = (
  previous: unknown,
  next: unknown,
  hold: ClaudeUsageHold = "higher",
): unknown => {
  if (!Predicate.isObject(previous) || !Predicate.isObject(next)) return next;
  const before = previous.rate_limits;
  const after = next.rate_limits;
  if (!Predicate.isObject(before) || !Predicate.isObject(after)) return next;
  const priorWindows = windowsOf(before);
  const held: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(after)) {
    if (key === "model_scoped") {
      held[key] = Array.isArray(value)
        ? value.map((entry) => {
            const name = modelWindowName(entry);
            return name === null ? entry : holdWindow(name, priorWindows.get(name), entry, hold);
          })
        : value;
      continue;
    }
    held[key] = holdWindow(key, priorWindows.get(key), value, hold);
  }
  return { ...next, rate_limits: held };
};

/** The windows a full read puts far below the shown figure for the same period. */
const lowWindows = (shown: unknown, read: unknown): ReadonlySet<string> => {
  const low = new Set<string>();
  if (!Predicate.isObject(shown) || !Predicate.isObject(read)) return low;
  if (!Predicate.isObject(shown.rate_limits) || !Predicate.isObject(read.rate_limits)) return low;
  const shownWindows = windowsOf(shown.rate_limits);
  for (const [name, next] of windowsOf(read.rate_limits)) {
    const previous = shownWindows.get(name);
    if (!Predicate.isObject(previous) || !Predicate.isObject(next)) continue;
    const before = utilizationOf(previous);
    const after = utilizationOf(next);
    if (before === null || after === null || before - after < RESET_FALL_POINTS) continue;
    if (periodOf(previous, next) === "same") low.add(name);
  }
  return low;
};

/**
 * Notices a reset that was used outside Solla Code: a window that is far below
 * the shown figure in two full reads in a row, without its period ending.
 *
 * Give it only full reads of the account, never a running turn's report. The
 * same read can arrive more than once; only a newer one counts as the second.
 * The reset is dated at the read that confirmed it, so that read is also the
 * first one after the reset.
 */
export const trackClaudeFullRead = (
  track: ClaudeUsageTrack,
  shown: unknown,
  read: unknown,
  readAt: number,
): ClaudeUsageTrack => {
  const lastSeen = Math.max(track.low?.readAt ?? -Infinity, track.reset?.at ?? -Infinity);
  if (!(readAt > lastSeen)) return track;
  const confirmed = new Set<string>();
  const pending = new Set<string>();
  for (const name of lowWindows(shown, read)) {
    (track.low?.windows.has(name) ? confirmed : pending).add(name);
  }
  const reset = confirmed.size > 0 ? { at: readAt, windows: confirmed } : track.reset;
  return {
    ...(reset ? { reset } : {}),
    ...(pending.size > 0 ? { low: { readAt, windows: pending } } : {}),
  };
};

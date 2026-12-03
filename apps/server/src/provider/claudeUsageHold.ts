import * as Predicate from "effect/Predicate";

/**
 * Claude's limits are fixed windows: usage inside one only climbs until the
 * window ends or a banked reset is used. Different CLIs and reads report the
 * same window at slightly different moments, so the shown percentage jumped
 * between them (7%, 10%, 7%). These helpers keep each window at the highest
 * value seen for it, and let a value fall only when the window rolled over or
 * a reset was used.
 */

/** Two reports of one window can disagree on its end by seconds; windows are hours apart. */
const SAME_WINDOW_TOLERANCE_MS = 60 * 60_000;

/** `"higher"` keeps the larger value; `"lower"` the smaller, for just after a reset. */
export type ClaudeUsageHold = "higher" | "lower";

const utilizationOf = (window: Record<string, unknown>): number | null =>
  typeof window.utilization === "number" && Number.isFinite(window.utilization)
    ? window.utilization
    : null;

const resetsAtOf = (window: Record<string, unknown>): number => {
  const raw = window.resets_at;
  return typeof raw === "string" ? Date.parse(raw) : Number.NaN;
};

const holdWindow = (previous: unknown, next: unknown, hold: ClaudeUsageHold): unknown => {
  if (!Predicate.isObject(previous) || !Predicate.isObject(next)) return next;
  const before = utilizationOf(previous);
  const after = utilizationOf(next);
  if (before === null || after === null) return next;
  const beforeEnds = resetsAtOf(previous);
  const afterEnds = resetsAtOf(next);
  if (Number.isFinite(beforeEnds) && Number.isFinite(afterEnds)) {
    // A later window started: its count starts over.
    if (afterEnds > beforeEnds + SAME_WINDOW_TOLERANCE_MS) return next;
    // A report from a window that has already ended says nothing about this one.
    if (afterEnds < beforeEnds - SAME_WINDOW_TOLERANCE_MS) return previous;
  }
  const kept = hold === "higher" ? Math.max(before, after) : Math.min(before, after);
  return kept === after ? next : { ...next, utilization: kept };
};

const modelScopedKey = (entry: unknown): string | null =>
  Predicate.isObject(entry) && typeof entry.display_name === "string" ? entry.display_name : null;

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
  const held: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(after)) {
    if (key === "model_scoped") {
      const priorEntries = Array.isArray(before.model_scoped) ? before.model_scoped : [];
      held[key] = Array.isArray(value)
        ? value.map((entry) => {
            const name = modelScopedKey(entry);
            const prior =
              name === null
                ? undefined
                : priorEntries.find((candidate) => modelScopedKey(candidate) === name);
            return holdWindow(prior, entry, hold);
          })
        : value;
      continue;
    }
    held[key] = holdWindow(before[key], value, hold);
  }
  return { ...next, rate_limits: held };
};

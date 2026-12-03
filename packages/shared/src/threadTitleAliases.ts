/**
 * Previous-title alias history for renamed chats.
 *
 * Stored newest-previous-first, bounded to `MAX_THREAD_PREVIOUS_TITLES`, while
 * always preserving the original (oldest) title at the end of the list so any
 * chat or client can identify a renamed conversation by its original name or
 * its most recent aliases.
 */

export const MAX_THREAD_PREVIOUS_TITLES = 6;

/** Placeholder titles assigned before a thread has a real name. */
const SYNTHETIC_PLACEHOLDER_TITLES = new Set(["new thread"]);

function isPlaceholderTitle(title: string): boolean {
  return SYNTHETIC_PLACEHOLDER_TITLES.has(title.trim().toLowerCase());
}

/** Normalize a persisted alias list (trimmed, non-empty, deduplicated, excluding currentTitle). */
export function normalizePreviousThreadTitles(
  previousTitles: ReadonlyArray<string> | undefined,
  currentTitle?: string,
): ReadonlyArray<string> {
  if (!previousTitles || previousTitles.length === 0) return [];
  const currentKey = currentTitle?.trim().toLowerCase();
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of previousTitles) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || isPlaceholderTitle(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (key === currentKey || seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }
  return boundPreviousThreadTitles(normalized);
}

/**
 * Cap the list while preserving both the newest previous aliases and the
 * original (last) title so at least the original plus the most recent aliases
 * remain searchable even after many renames.
 */
function boundPreviousThreadTitles(titles: ReadonlyArray<string>): ReadonlyArray<string> {
  if (titles.length <= MAX_THREAD_PREVIOUS_TITLES) return titles;
  const original = titles[titles.length - 1]!;
  return [...titles.slice(0, MAX_THREAD_PREVIOUS_TITLES - 1), original];
}

/**
 * Compute the next `previousTitles` array when a thread's title changes from
 * `currentTitle` to `nextTitle`.
 *
 * Order: newest previous alias first (`[0]`), original title last (`[length - 1]`).
 */
export function recordPreviousThreadTitle(input: {
  readonly currentTitle: string;
  readonly nextTitle: string;
  readonly previousTitles?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<string> {
  const current = input.currentTitle.trim();
  const next = input.nextTitle.trim();
  const existing = normalizePreviousThreadTitles(input.previousTitles, next);
  if (next.length === 0 || current.length === 0) return existing;
  if (current.toLowerCase() === next.toLowerCase()) return existing;
  if (isPlaceholderTitle(current)) return existing;

  const currentKey = current.toLowerCase();
  const withoutDuplicate = existing.filter((entry) => entry.toLowerCase() !== currentKey);
  return boundPreviousThreadTitles([current, ...withoutDuplicate]);
}

/** The oldest recorded title before renames, or undefined when the chat was never renamed. */
export function originalThreadTitle(
  previousTitles: ReadonlyArray<string> | undefined,
): string | undefined {
  if (!previousTitles || previousTitles.length === 0) return undefined;
  return previousTitles[previousTitles.length - 1];
}

/**
 * Compact alias metadata attached to chat-listing tool responses so agents can
 * tell at a glance that a chat was renamed, what its recent aliases were, and
 * what its original title was.
 */
export function threadRenameIdentityFields(previousTitles: ReadonlyArray<string> | undefined): {
  readonly previousTitles?: ReadonlyArray<string>;
  readonly originalTitle?: string;
} {
  const normalized = normalizePreviousThreadTitles(previousTitles);
  if (normalized.length === 0) return {};
  const originalTitle = originalThreadTitle(normalized);
  return {
    previousTitles: normalized,
    ...(originalTitle !== undefined ? { originalTitle } : {}),
  };
}

/** Human-readable alias summary for UI tooltips (e.g. "Formerly: Beta, Alpha"). */
export function formatPreviousThreadTitlesTooltip(
  previousTitles: ReadonlyArray<string> | undefined,
): string | null {
  const normalized = normalizePreviousThreadTitles(previousTitles);
  if (normalized.length === 0) return null;
  return `Formerly: ${normalized.join(", ")}`;
}

import type { PreviewPendingDownloads, PreviewSessionSnapshot } from "@t3tools/contracts";

const MAX_COUNT = 1_000;
const clip = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max));

/**
 * A tab's held downloads as the server hears them: how many, and the oldest.
 * Null when nothing is held. Bounded, however many the page started.
 */
export function summarizeHeldDownloads(
  approvals: ReadonlyArray<{
    readonly id: string;
    readonly domain: string;
    readonly fileName: string;
  }>,
): PreviewPendingDownloads | null {
  const [first] = approvals;
  if (first === undefined) return null;
  return {
    count: Math.min(approvals.length, MAX_COUNT),
    first: {
      id: clip(first.id, 200),
      domain: clip(first.domain, 500),
      fileName: clip(first.fileName, 500),
    },
  };
}

/** Same count and same oldest download: nothing new to report. */
export function sameHeldDownloads(
  a: PreviewPendingDownloads | null,
  b: PreviewPendingDownloads | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.count === b.count && a.first.id === b.first.id;
}

/**
 * Whether any tab of a chat holds a download for an answer. A chat waiting on
 * one counts as waiting for approval, like an agent's approval request.
 */
export function hasHeldDownloads(
  sessions: Readonly<Record<string, Pick<PreviewSessionSnapshot, "pendingDownloads">>>,
): boolean {
  for (const session of Object.values(sessions)) {
    if (session.pendingDownloads !== undefined) return true;
  }
  return false;
}

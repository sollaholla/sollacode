import type { EnvironmentId, ProjectId } from "@t3tools/contracts";

const MOBILE_COLUMN_KEYS = ["queue", "needs-you", "in-progress", "in-review", "done"] as const;

export type MobileColumnKey = (typeof MOBILE_COLUMN_KEYS)[number];

export const MOBILE_COLUMN_STORAGE_KEY = "solla:vibe:mobileLanes";
export const MOBILE_COLUMN_MAX_BOARDS = 32;

function isMobileColumnKey(value: unknown): value is MobileColumnKey {
  return MOBILE_COLUMN_KEYS.some((key) => key === value);
}

/** Every valid remembered lane, least recently chosen first. Unusable entries are dropped. */
function readMobileColumns(): Map<string, MobileColumnKey> {
  const columns = new Map<string, MobileColumnKey>();
  if (typeof window === "undefined") return columns;
  try {
    const parsed: unknown = JSON.parse(
      window.localStorage.getItem(MOBILE_COLUMN_STORAGE_KEY) ?? "null",
    );
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return columns;
    for (const [board, column] of Object.entries(parsed)) {
      if (isMobileColumnKey(column)) columns.set(board, column);
    }
  } catch {
    // Corrupt JSON or blocked storage: start from nothing remembered.
  }
  return columns;
}

/** The lane this board last showed on a phone, or Queue when nothing usable is stored. */
export function readRememberedMobileColumn(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): MobileColumnKey {
  return readMobileColumns().get(`${environmentId}:${projectId}`) ?? "queue";
}

/** Saves a lane the person chose. Best effort: the board works the same when storage refuses. */
export function writeRememberedMobileColumn(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  column: MobileColumnKey,
): void {
  if (typeof window === "undefined") return;
  const board = `${environmentId}:${projectId}`;
  const columns = readMobileColumns();
  // Re-adding moves the board to the end, so trimming drops the least recently chosen.
  columns.delete(board);
  columns.set(board, column);
  try {
    window.localStorage.setItem(
      MOBILE_COLUMN_STORAGE_KEY,
      JSON.stringify(Object.fromEntries([...columns].slice(-MOBILE_COLUMN_MAX_BOARDS))),
    );
  } catch {
    // Ignore storage quota / private-mode errors.
  }
}

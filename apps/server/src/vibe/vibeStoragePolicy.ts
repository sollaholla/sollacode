// @effect-diagnostics nodeBuiltinImport:off - Resolve owner policy paths before any Git call.
import * as NodePath from "node:path";

export interface StoragePolicy {
  readonly reserveBytes: number;
  readonly sparse?: {
    readonly repository: string;
    readonly thresholdBytes: number;
    readonly drop: string[];
  };
}

export function literalPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 1024 &&
    value
      .split("/")
      .every(
        (part) =>
          /^[a-zA-Z0-9_.-][a-zA-Z0-9_. -]*$/u.test(part) &&
          !/[. ]$/u.test(part) &&
          !/^\.git$/iu.test(part) &&
          !/^(con|nul|prn|aux|com\d|lpt\d)(\.|$)/iu.test(part),
      )
  );
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// Only the server launcher supplies policy. Never merge in board or repository settings.
export function storagePolicy(
  project: string,
  raw = process.env.T3CODE_VIBE_STORAGE,
): StoragePolicy | null | "invalid" {
  if (raw === undefined) return null;
  if (raw.length > 65536) return "invalid";
  try {
    const policies: unknown = JSON.parse(raw);
    if (!policies || typeof policies !== "object" || Array.isArray(policies)) return "invalid";
    if (!Object.hasOwn(policies, project)) return null;
    const entry: unknown = Reflect.get(policies, project);
    if (
      !entry ||
      typeof entry !== "object" ||
      !("reserveBytes" in entry) ||
      !positive(entry.reserveBytes)
    )
      return "invalid";
    const { reserveBytes } = entry;
    if (!("sparse" in entry)) return { reserveBytes };
    const s = entry.sparse;
    if (
      !s ||
      typeof s !== "object" ||
      !("repository" in s) ||
      typeof s.repository !== "string" ||
      !NodePath.isAbsolute(s.repository) ||
      !("thresholdBytes" in s) ||
      !positive(s.thresholdBytes) ||
      !("drop" in s) ||
      !Array.isArray(s.drop) ||
      !s.drop.length ||
      s.drop.length > 64 ||
      !s.drop.every(literalPath)
    )
      return "invalid";
    return {
      reserveBytes,
      sparse: { repository: s.repository, thresholdBytes: s.thresholdBytes, drop: s.drop },
    };
  } catch {
    return "invalid";
  }
}

/** Minimum free disk headroom required before creating a new Vibe git worktree (5 GiB). */
export const VIBE_DEFAULT_MIN_WORKTREE_FREE_DISK_BYTES = 5 * 1024 * 1024 * 1024;
export const parsePositiveIntEnv = (raw: string | undefined, fallback: number): number => {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return fallback;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : fallback;
};

export const minWorktreeFreeDiskBytes = () =>
  parsePositiveIntEnv(
    process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES,
    VIBE_DEFAULT_MIN_WORKTREE_FREE_DISK_BYTES,
  );

/**
 * Free space to keep on a worktree drive. The host minimum and the launcher's
 * policy are floors; a board can only ask for more, and only for new checkouts.
 */
export const worktreeReserveBytes = (
  policy: StoragePolicy | null,
  boardReserveBytes?: number | null,
) => Math.max(minWorktreeFreeDiskBytes(), policy?.reserveBytes ?? 0, boardReserveBytes ?? 0);

export const DEFAULT_KEEP_RELEASES = 5;

export const LOW_DISK_KEEP_RELEASES_TIERS = [DEFAULT_KEEP_RELEASES, 2, 1] as const;

export const RELEASE_CLEANUP_STATUSES = [
  "cleaned",
  "disabled",
  "unverified_root",
  "invalid_artifact",
  "no_eligible_artifacts",
] as const;

export type ReleaseCleanupStatus = (typeof RELEASE_CLEANUP_STATUSES)[number];

const RELEASE_CLEANUP_STATUS_SET: ReadonlySet<string> = new Set(RELEASE_CLEANUP_STATUSES);

export function isReleaseCleanupStatus(value: unknown): value is ReleaseCleanupStatus {
  return typeof value === "string" && RELEASE_CLEANUP_STATUS_SET.has(value);
}

export interface ReleaseCleanupOutcome {
  readonly status: ReleaseCleanupStatus;
  readonly canTightenRetention: boolean;
  /**
   * Highest `keepReleases` threshold strictly below the current pass that still has at least
   * one age-eligible artifact to prune, or `null` when tightening down to `1` would prune nothing new.
   */
  readonly nextTighterKeepReleases: number | null;
}

export function assertValidKeepReleases(keepReleases: number): void {
  if (!Number.isSafeInteger(keepReleases) || keepReleases < 1) {
    throw new RangeError(
      `Invalid keepReleases (${String(keepReleases)}): must be a positive safe integer.`,
    );
  }
}

export function assertValidKeepReleasesTiers(tiers: ReadonlyArray<number>): void {
  let previous: number | undefined;
  for (const tier of tiers) {
    assertValidKeepReleases(tier);
    if (previous !== undefined && tier >= previous) {
      throw new RangeError(
        `Invalid keepReleases tiers ([${tiers.map(String).join(", ")}]): tiers must be strictly descending.`,
      );
    }
    previous = tier;
  }
}

export function parseKeepReleasesOption(rawValue: string | undefined): number | undefined {
  if (rawValue === undefined) return undefined;
  const trimmed = rawValue.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new RangeError(`Invalid --keep-releases value: ${JSON.stringify(rawValue)}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new RangeError(`Invalid --keep-releases value: ${JSON.stringify(rawValue)}`);
  }
  return parsed;
}

/**
 * Prefix of the scratch folder `scripts/windows-ssh-release.ts` creates directly under `release/`
 * with `mkdtemp`. The release removes it when it finishes; post-install housekeeping sweeps the
 * ones a killed release left behind.
 */
export const WINDOWS_RELEASE_SCRATCH_PREFIX = ".windows-release-";

/** File inside a release scratch folder naming the process that owns it. */
export const RELEASE_SCRATCH_OWNER_FILE = "owner.json";

/** A scratch folder whose owner is still running is kept for at most this long. */
export const RELEASE_SCRATCH_MAX_LIVE_MS = 7 * 24 * 60 * 60 * 1_000;

/** Folder under `release/` where deploy and build runs write their logs. */
export const RELEASE_LOGS_DIR_NAME = "logs";

/** Deploy/build logs kept regardless of age. */
export const RELEASE_LOG_KEEP_COUNT = 20;

/** Deploy/build logs older than this are removed even within the newest `RELEASE_LOG_KEEP_COUNT`. */
export const RELEASE_LOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;

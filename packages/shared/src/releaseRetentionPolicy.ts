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

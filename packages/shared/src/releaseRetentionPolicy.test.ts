import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_KEEP_RELEASES,
  LOW_DISK_KEEP_RELEASES_TIERS,
  RELEASE_CLEANUP_STATUSES,
  assertValidKeepReleases,
  assertValidKeepReleasesTiers,
  isReleaseCleanupStatus,
  parseKeepReleasesOption,
} from "./releaseRetentionPolicy.ts";

describe("releaseRetentionPolicy", () => {
  it("exports shared defaults, strictly descending tiers, and runtime status guard", () => {
    expect(DEFAULT_KEEP_RELEASES).toBe(5);
    expect(LOW_DISK_KEEP_RELEASES_TIERS).toEqual([5, 2, 1]);
    expect(() => assertValidKeepReleasesTiers(LOW_DISK_KEEP_RELEASES_TIERS)).not.toThrow();
    expect(() => assertValidKeepReleasesTiers([])).not.toThrow();

    for (const status of RELEASE_CLEANUP_STATUSES) {
      expect(isReleaseCleanupStatus(status)).toBe(true);
    }
    for (const invalid of ["", "unknown", "missing_release_root", null, undefined, 42]) {
      expect(isReleaseCleanupStatus(invalid)).toBe(false);
    }
  });

  it("rejects invalid keepReleases counts and non-descending tier arrays", () => {
    for (const invalid of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => assertValidKeepReleases(invalid)).toThrow(RangeError);
    }
    for (const badTiers of [[5, 5, 2], [1, 5], [2, 2], [5, 1, 2], [0], [5, -1]]) {
      expect(() => assertValidKeepReleasesTiers(badTiers)).toThrow(RangeError);
    }
  });

  it("parses --keep-releases CLI options strictly", () => {
    expect(parseKeepReleasesOption(undefined)).toBeUndefined();
    expect(parseKeepReleasesOption("1")).toBe(1);
    expect(parseKeepReleasesOption(" 2 ")).toBe(2);
    expect(parseKeepReleasesOption("10")).toBe(10);

    for (const invalid of ["", "   ", "0", "01", "-1", "+1", "1.5", "2abc", "9007199254740992"]) {
      expect(() => parseKeepReleasesOption(invalid)).toThrow(RangeError);
    }
  });
});

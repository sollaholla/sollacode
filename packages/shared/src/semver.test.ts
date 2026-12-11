import { describe, expect, it } from "vite-plus/test";

import {
  compareParsedStrictSemver,
  compareSemverVersions,
  compareStrictSemverVersions,
  normalizeSemverVersion,
  parseSemver,
  parseStrictSemver,
  satisfiesSemverRange,
} from "./semver.ts";

describe("semver helpers", () => {
  it("matches supported range groups", () => {
    const range = "^22.16 || ^23.11 || >=24.10";

    expect(satisfiesSemverRange("22.16.0", range)).toBe(true);
    expect(satisfiesSemverRange("23.11.1", range)).toBe(true);
    expect(satisfiesSemverRange("24.10.0", range)).toBe(true);
    expect(satisfiesSemverRange("22.15.9", range)).toBe(false);
    expect(satisfiesSemverRange("23.10.9", range)).toBe(false);
    expect(satisfiesSemverRange("24.9.9", range)).toBe(false);
  });

  it("normalizes versions with a missing patch segment", () => {
    expect(normalizeSemverVersion("2.1")).toBe("2.1.0");
  });

  it("normalizes and parses shorthand major-only versions", () => {
    expect(normalizeSemverVersion("20")).toBe("20.0.0");
    expect(normalizeSemverVersion("v18")).toBe("v18.0.0");
    expect(normalizeSemverVersion("20-rc.1")).toBe("20.0.0-rc.1");
    expect(parseSemver("20")).toEqual({ major: 20, minor: 0, patch: 0, prerelease: [] });
  });

  it("compares shorthand versions numerically instead of lexically", () => {
    // Regression: "20" vs "9" previously fell back to string comparison, which
    // ordered "20" before "9" ("2" < "9").
    expect(compareSemverVersions("20", "9")).toBeGreaterThan(0);
    expect(compareSemverVersions("18", "18.0.0")).toBe(0);
  });

  it("still rejects non-numeric shorthand and keeps empty input empty", () => {
    expect(parseSemver("abc")).toBeNull();
    expect(normalizeSemverVersion("")).toBe("");
  });

  it("compares prerelease versions before stable versions", () => {
    expect(compareSemverVersions("2.1.111-beta.1", "2.1.111")).toBeLessThan(0);
  });

  it("falls back to lexical comparison for malformed numeric segments", () => {
    expect(compareSemverVersions("1.2.3abc", "1.2.10")).toBeGreaterThan(0);
  });

  it("supports comparison comparators", () => {
    expect(satisfiesSemverRange("24.9.0", ">=24.0 <24.10")).toBe(true);
    expect(satisfiesSemverRange("24.10.0", ">=24.0 <24.10")).toBe(false);
  });

  it("honors caret range upper bounds for zero-major versions", () => {
    expect(satisfiesSemverRange("0.2.3", "^0.2.3")).toBe(true);
    expect(satisfiesSemverRange("0.2.9", "^0.2.3")).toBe(true);
    expect(satisfiesSemverRange("0.3.0", "^0.2.3")).toBe(false);
    expect(satisfiesSemverRange("0.5.0", "^0.2.3")).toBe(false);
    expect(satisfiesSemverRange("0.0.3", "^0.0.3")).toBe(true);
    expect(satisfiesSemverRange("0.0.4", "^0.0.3")).toBe(false);
  });

  it("rejects invalid versions and unsupported range syntax", () => {
    expect(satisfiesSemverRange("not-a-version", ">=24.0")).toBe(false);
    expect(satisfiesSemverRange("24.10.0", "~24.10")).toBe(false);
  });

  it("keeps the range checker stringifiable and executable as plain JavaScript", () => {
    const source = satisfiesSemverRange.toString();
    const recreated = Function(`return (${source});`)() as typeof satisfiesSemverRange;

    expect(source).toContain("function satisfiesSemverRange");
    expect(source).not.toContain(": string");
    expect(source).not.toContain(": boolean");
    expect(recreated("24.10.0", ">=24.10")).toBe(true);
    expect(recreated("24.9.9", ">=24.10")).toBe(false);
  });

  it("parses and compares strict SemVer 2.0.0 versions with BigInt precision", () => {
    expect(parseStrictSemver("v1.2.3-rc.1+build.42")).toEqual({
      major: 1n,
      minor: 2n,
      patch: 3n,
      prerelease: ["rc", "1"],
    });

    // Rejects leading zeroes in core/numeric prerelease segments and malformed build metadata.
    for (const invalid of [
      "",
      "v",
      "01.2.3",
      "1.02.3",
      "1.2.03",
      "1.0.0-01",
      "1.0.0-rc.01",
      "1.0.0-",
      "1.0.0-alpha..1",
      "1.0.0+",
      "1.0.0+.",
      "1.0.0+a..b",
      "1.2",
      "not-semver",
    ]) {
      expect(parseStrictSemver(invalid)).toBeNull();
    }

    // Core major/minor/patch ordering and build-metadata invariance.
    expect(compareStrictSemverVersions("1.0.0", "2.0.0")).toBe(-1);
    expect(compareStrictSemverVersions("2.0.0", "1.9.9")).toBe(1);
    expect(compareStrictSemverVersions("1.2.0", "1.10.0")).toBe(-1);
    expect(compareStrictSemverVersions("1.10.0", "1.2.9")).toBe(1);
    expect(compareStrictSemverVersions("0.1.1012", "0.1.1014")).toBe(-1);
    expect(compareStrictSemverVersions("v0.1.1012", "0.1.1012+build.1")).toBe(0);

    // Prerelease precedence: prerelease < release, numeric < alphanumeric, lexical ASCII, tuple length.
    expect(compareStrictSemverVersions("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareStrictSemverVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareStrictSemverVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(compareStrictSemverVersions("1.0.0-alpha", "1.0.0-1")).toBe(1);
    expect(compareStrictSemverVersions("1.0.0-alpha", "1.0.0-beta")).toBe(-1);
    expect(compareStrictSemverVersions("1.0.0-beta", "1.0.0-alpha")).toBe(1);
    expect(compareStrictSemverVersions("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
    expect(compareStrictSemverVersions("1.0.0-alpha.1", "1.0.0-alpha")).toBe(1);
    expect(compareStrictSemverVersions("0.1.1014-rc.2", "0.1.1014-rc.10")).toBe(-1);

    // Alphanumeric prerelease identifiers may start with zeroes; ASCII case ordering applies ('B' < 'a').
    expect(parseStrictSemver("1.0.0-01a")?.prerelease).toEqual(["01a"]);
    expect(compareStrictSemverVersions("1.0.0-1", "1.0.0-01a")).toBe(-1);
    expect(compareStrictSemverVersions("1.0.0-B", "1.0.0-a")).toBe(-1);
    expect(compareStrictSemverVersions("1.0.0-a", "1.0.0-B")).toBe(1);

    // BigInt precision for > MAX_SAFE_INTEGER core segments and numeric prerelease IDs.
    expect(compareStrictSemverVersions("9007199254740992.0.0", "9007199254740993.0.0")).toBe(-1);
    expect(compareStrictSemverVersions("0.9007199254740993.0", "0.9007199254740992.0")).toBe(1);
    expect(compareStrictSemverVersions("0.0.9007199254740992", "0.0.9007199254740993")).toBe(-1);
    expect(
      compareStrictSemverVersions("0.1.1014-20261211104049051", "0.1.1014-20261211104049052"),
    ).toBe(-1);
    expect(
      compareStrictSemverVersions("0.1.1014-20261211104049052", "0.1.1014-20261211104049051"),
    ).toBe(1);
    expect(
      compareStrictSemverVersions("0.1.1014-20261211104049051", "0.1.1014-20261211104049051"),
    ).toBe(0);
    expect(
      compareParsedStrictSemver(parseStrictSemver("1.2.3")!, parseStrictSemver("1.2.4")!),
    ).toBe(-1);

    // Fails closed on invalid left or right operand with JSON-escaped diagnostics.
    expect(() => compareStrictSemverVersions("01.0.0", "1.0.0")).toThrow(
      /Invalid semantic version: "01\.0\.0"/,
    );
    expect(() => compareStrictSemverVersions("1.0.0", "1.0.0+a..b")).toThrow(
      /Invalid semantic version: "1\.0\.0\+a\.\.b"/,
    );
  });
});

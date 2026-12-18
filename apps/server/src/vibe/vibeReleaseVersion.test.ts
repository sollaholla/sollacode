import { describe, expect, it } from "vite-plus/test";

import {
  VIBE_FIRST_RELEASE_VERSION,
  VIBE_RELEASE_VERSION_MAX_LENGTH,
  classifyVibeLandedChanges,
  incrementVibeReleaseVersion,
  isVibeNonBuildPath,
  resolveMonotonicVibeReleaseVersion,
  summarizePriorVibeReleaseVersions,
} from "./vibeReleaseVersion.ts";

describe("incrementVibeReleaseVersion", () => {
  it("increments strict SemVer patch segments while preserving prefix and dropping build metadata", () => {
    expect(incrementVibeReleaseVersion("v0.1.1013")).toBe("v0.1.1014");
    expect(incrementVibeReleaseVersion("0.1.1013")).toBe("0.1.1014");
    expect(incrementVibeReleaseVersion("V1.2.3")).toBe("V1.2.4");
    expect(incrementVibeReleaseVersion("v0.1.1013+build.42")).toBe("v0.1.1014");
    expect(incrementVibeReleaseVersion("v0.0.9007199254740992")).toBe("v0.0.9007199254740993");
  });

  it("increments numeric prerelease identifiers or appends .1 for non-numeric prereleases", () => {
    expect(incrementVibeReleaseVersion("v0.1.1013-nightly.20261205.876")).toBe(
      "v0.1.1013-nightly.20261205.877",
    );
    expect(incrementVibeReleaseVersion("v1.2.3-rc.1")).toBe("v1.2.3-rc.2");
    expect(incrementVibeReleaseVersion("v1.2.3-alpha")).toBe("v1.2.3-alpha.1");
  });

  it("handles 2-part, 4-part, build-suffixed, calendar-date, and arbitrary labels cleanly", () => {
    expect(incrementVibeReleaseVersion("v1.2")).toBe("v1.3");
    expect(incrementVibeReleaseVersion("1.2.3.4")).toBe("1.2.3.5");
    expect(incrementVibeReleaseVersion("build-42")).toBe("build-43");
    expect(incrementVibeReleaseVersion("2026-12-11")).toBe("2026-12-11.1");
    expect(incrementVibeReleaseVersion("2026-12-11.1")).toBe("2026-12-11.2");
    expect(incrementVibeReleaseVersion("2026.04.05")).toBe("2026.04.05.1");
    expect(incrementVibeReleaseVersion("2026-12")).toBe("2026-12.1");
    expect(incrementVibeReleaseVersion("nightly")).toBe("nightly.1");
  });

  it("keeps incremented versions within the 64-character limit", () => {
    const longLabel = `release-${"a".repeat(56)}`;
    const next = incrementVibeReleaseVersion(longLabel);
    expect(next.length).toBeLessThanOrEqual(VIBE_RELEASE_VERSION_MAX_LENGTH);
    expect(next).not.toBe(longLabel);
    expect(next.endsWith(".1")).toBe(true);
  });
});

describe("resolveMonotonicVibeReleaseVersion", () => {
  it("keeps the candidate untouched when there are no prior versions", () => {
    expect(
      resolveMonotonicVibeReleaseVersion({ candidate: "v0.1.1013", priorVersions: [] }),
    ).toEqual({
      version: "v0.1.1013",
      autoAdjusted: false,
      previousVersion: null,
    });
    expect(resolveMonotonicVibeReleaseVersion({ candidate: null, priorVersions: [] })).toEqual({
      version: null,
      autoAdjusted: false,
      previousVersion: null,
    });
  });

  it("advances monotonically when the candidate repeats or falls behind the latest shipped semver", () => {
    expect(
      resolveMonotonicVibeReleaseVersion({
        candidate: "v0.1.1013",
        priorVersions: ["v0.1.1013", "v0.1.1013", "v0.1.1012"],
      }),
    ).toEqual({
      version: "v0.1.1014",
      autoAdjusted: true,
      previousVersion: "v0.1.1013",
    });

    // Missing 'v' prefix, build metadata, prerelease, or older patch all advance past v0.1.1014.
    for (const stale of [
      "0.1.1014",
      "V0.1.1014",
      "v0.1.1014+build.2",
      "v0.1.1014-rc.1",
      "v0.1.1013",
      "v0.1.1012",
    ]) {
      expect(
        resolveMonotonicVibeReleaseVersion({
          candidate: stale,
          priorVersions: ["v0.1.1014", "v0.1.1013"],
        }),
      ).toEqual({
        version: "v0.1.1015",
        autoAdjusted: true,
        previousVersion: "v0.1.1014",
      });
    }
  });

  it("advances from the highest prior semver even if a later manual release used a lower version", () => {
    expect(
      resolveMonotonicVibeReleaseVersion({
        candidate: "v0.1.1013",
        priorVersions: ["v0.1.1012", "v0.1.1015", "v0.1.1014"],
      }),
    ).toEqual({
      version: "v0.1.1016",
      autoAdjusted: true,
      previousVersion: "v0.1.1015",
    });
  });

  it("accepts strictly greater semver candidates including minor/major bumps and stable promotion", () => {
    expect(
      resolveMonotonicVibeReleaseVersion({
        candidate: "v0.2.0",
        priorVersions: ["v0.1.1013"],
      }),
    ).toEqual({
      version: "v0.2.0",
      autoAdjusted: false,
      previousVersion: "v0.1.1013",
    });

    expect(
      resolveMonotonicVibeReleaseVersion({
        candidate: "v0.1.1013",
        priorVersions: ["v0.1.1013-nightly.20261205.876"],
      }),
    ).toEqual({
      version: "v0.1.1013",
      autoAdjusted: false,
      previousVersion: "v0.1.1013-nightly.20261205.876",
    });
  });

  it("auto-increments when candidate is omitted and prior shipped versions exist", () => {
    expect(
      resolveMonotonicVibeReleaseVersion({
        candidate: null,
        priorVersions: ["v0.1.1013"],
      }),
    ).toEqual({
      version: "v0.1.1014",
      autoAdjusted: true,
      previousVersion: "v0.1.1013",
    });
  });

  it("deduplicates colliding non-semver labels cleanly", () => {
    expect(
      resolveMonotonicVibeReleaseVersion({
        candidate: "2026-12-11",
        priorVersions: ["2026-12-11.1", "2026-12-11"],
      }),
    ).toEqual({
      version: "2026-12-11.2",
      autoAdjusted: true,
      previousVersion: "2026-12-11",
    });

    expect(
      resolveMonotonicVibeReleaseVersion({
        candidate: "2026-12-12",
        priorVersions: ["2026-12-11"],
      }),
    ).toEqual({
      version: "2026-12-12",
      autoAdjusted: false,
      previousVersion: "2026-12-11",
    });
  });
});

describe("summarizePriorVibeReleaseVersions", () => {
  it("reports null when no prior versions exist and otherwise returns baseline + next suggestion", () => {
    expect(summarizePriorVibeReleaseVersions([])).toEqual({
      latestVersion: null,
      suggestedNextVersion: null,
    });
    expect(summarizePriorVibeReleaseVersions(["v0.1.1013", "v0.1.1012"])).toEqual({
      latestVersion: "v0.1.1013",
      suggestedNextVersion: "v0.1.1014",
    });
    expect(summarizePriorVibeReleaseVersions(["v0.1.1012", "v0.1.1015"])).toEqual({
      latestVersion: "v0.1.1015",
      suggestedNextVersion: "v0.1.1016",
    });
  });
});

describe("classifyVibeLandedChanges", () => {
  it("treats root docs folders and root prose or metadata files as non-build", () => {
    for (const path of [
      "docs/user/vibe.md",
      "docs/media/readme/board.png",
      "README.md",
      "AGENTS.md",
      "CHANGELOG.md",
      "LICENSE",
      "LICENSE.txt",
      "CODEOWNERS",
      "guide.mdx",
    ]) {
      expect(isVibeNonBuildPath(path), path).toBe(true);
    }
  });

  it("treats source, nested prose, scripts, tests, workflows and build inputs as build-affecting", () => {
    for (const path of [
      "apps/server/src/vibe/VibeBoards.ts",
      "apps/server/resources/claude-skills/unslop/SKILL.md",
      "apps/web/src/routes/docs/page.tsx",
      "src/doc/parser.ts",
      "apps/web/src/changelog.tsx",
      "notice.ts",
      "authors.json",
      "scripts/build-desktop-artifact.ts",
      "apps/server/src/vibe/VibeBoards.test.ts",
      ".github/workflows/release.yml",
      "package.json",
      "requirements.txt",
      "CMakeLists.txt",
    ]) {
      expect(isVibeNonBuildPath(path), path).toBe(false);
    }
  });

  it("versions a landing unless every changed path is non-build", () => {
    expect(classifyVibeLandedChanges(["docs/a.md", "README.md"])).toBe("non-build");
    expect(classifyVibeLandedChanges(["docs/a.md", "src/index.ts"])).toBe("build");
    expect(classifyVibeLandedChanges(null)).toBe("unknown");
  });

  it("starts a scope without earlier versions at v0.0.1", () => {
    expect(VIBE_FIRST_RELEASE_VERSION).toBe("v0.0.1");
  });
});

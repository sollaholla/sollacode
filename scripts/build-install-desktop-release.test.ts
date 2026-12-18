// @effect-diagnostics nodeBuiltinImport:off - reads the checked-in t3.json action as a fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES,
  InsufficientDiskHeadroomError,
  LOW_DISK_KEEP_RELEASES_TIERS,
  ReleaseReclaimError,
  assertCleanReleaseCheckout,
  assertCommitContainsAncestors,
  assertCommitHasInstaller,
  assertExpectedReleaseVersion,
  assertMatchingPackageVersions,
  assertNotDowngradingInstalledApp,
  assertSufficientDiskHeadroom,
  assertSufficientReleaseDiskHeadroom,
  buildInstallerArgs,
  buildMacArtifactArgs,
  formatRestartImpactReport,
  preparePinnedReleaseWorktree,
  pruneStaleLocalMacAppBundles,
  readReleaseManifestVersionsFromCommit,
  readRestartImpactReport,
  parseProcessTable,
  parseStorageMaintenanceOutput,
  reclaimReleaseArtifacts,
  resolveCommitObjectId,
  resolveConfiguredDesktopPid,
  resolveDesktopAppPath,
  resolveDesktopBackendPid,
  resolveDesktopHealthUrl,
  resolveDesktopRuntimePids,
  resolveExistingAncestorDir,
  resolveForbidVersionDowngrade,
  resolveLocalMacReleaseFormat,
  resolveMacBuildArch,
  resolveMinDiskHeadroomBytes,
  resolvePinnedDeployCommit,
  resolvePinnedDesktopCacheDir,
  resolvePinnedWorktreeParentDir,
  resolveReleaseArtifactPath,
  resolveRequireCleanCheckout,
  resolveRequiredAncestorCommits,
  resolveStorageSettingsPath,
  stagePinnedInstallerScript,
  type DesktopReleaseContext,
} from "./build-install-desktop-release.ts";

describe("build-install-desktop-release", () => {
  it("prints the Vibe work a restart ends without ever failing the release", () => {
    const now = Date.parse("2026-12-14T03:05:00Z");
    expect(
      formatRestartImpactReport('{"checkedAt":"2026-12-14T02:50:00Z","entries":[]}', now),
    ).toContain("unavailable (the list from 2026-12-14T02:50:00Z is out of date)");
    expect(formatRestartImpactReport(null)).toContain("unavailable (no list");
    expect(formatRestartImpactReport("{ not json")).toContain("unavailable (unreadable");
    expect(formatRestartImpactReport('{"entries":"x"}')).toContain("unavailable (unreadable");
    expect(
      formatRestartImpactReport('{"checkedAt":"2026-12-14T03:00:00Z","entries":[]}', now),
    ).toContain("no Vibe background tasks or detached worker processes running");
    expect(
      formatRestartImpactReport(
        JSON.stringify({
          checkedAt: "2026-12-14T03:00:00Z",
          entries: [
            {
              role: "Builder",
              itemTitle: "Release\u0007build",
              kind: "process",
              label: "Unity (41)",
              pid: 41,
              startedAt: "2026-12-14T02:40:00Z",
            },
            // Only the boolean on a process row marks a leftover; these count as running.
            {
              role: "Reviewer",
              itemTitle: "Docs",
              kind: "background-task",
              label: "Run tests",
              leftover: true,
            },
            null,
            {
              role: "Advisor",
              itemTitle: "Docs",
              kind: "process",
              label: "adb (22)",
              leftover: "true",
            },
            {
              role: "Reviewer",
              itemTitle: "Old round",
              kind: "process",
              label: "gradle (20)",
              pid: 20,
              startedAt: null,
              leftover: true,
            },
          ],
        }),
        now,
      ),
    ).toBe(
      [
        "Vibe restart impact (checked 2026-12-14T03:00:00Z): this restart ends 3 running Vibe job(s), plus 1 possibly orphaned detached process(es):",
        '- Builder chat of "Release build": detached process Unity (41), since 2026-12-14T02:40:00Z',
        '- Reviewer chat of "Docs": background task Run tests',
        '- Advisor chat of "Docs": detached process adb (22)',
        '- Reviewer chat of "Old round": possibly orphaned detached process gradle (20)',
      ].join("\n"),
    );
    expect(
      formatRestartImpactReport(
        JSON.stringify({
          checkedAt: "2026-12-14T03:00:00Z",
          entries: [
            {
              role: "Reviewer",
              itemTitle: "Old round",
              kind: "process",
              label: "gradle (20)",
              leftover: true,
            },
          ],
        }),
        now,
      ),
    ).toBe(
      [
        "Vibe restart impact (checked 2026-12-14T03:00:00Z): no running Vibe jobs, only 1 possibly orphaned detached process(es):",
        '- Reviewer chat of "Old round": possibly orphaned detached process gradle (20)',
      ].join("\n"),
    );
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "restart-impact-"));
    try {
      expect(readRestartImpactReport(dir)).toContain("unavailable (no list");
      NodeFS.writeFileSync(
        NodePath.join(dir, "vibe-restart-impact.json"),
        "x".repeat(256 * 1024 + 1),
      );
      expect(readRestartImpactReport(dir)).toContain("too large");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses safe installed-app defaults when terminal-private desktop variables are absent", () => {
    expect(resolveDesktopAppPath(undefined)).toBe("/Applications/Solla Code.app");
    expect(resolveDesktopHealthUrl(undefined)).toBe("http://127.0.0.1:3773/");
    expect(resolveConfiguredDesktopPid(undefined)).toBeUndefined();

    expect(resolveDesktopAppPath(" /Custom/Solla Code.app ")).toBe("/Custom/Solla Code.app");
    expect(resolveDesktopHealthUrl("http://127.0.0.1:4888")).toBe("http://127.0.0.1:4888/");
    expect(resolveConfiguredDesktopPid("101")).toBe(101);
  });

  it("resolves the architecture-specific zip built for local installation", () => {
    expect(resolveMacBuildArch("arm64")).toBe("arm64");
    expect(resolveMacBuildArch("x64")).toBe("x64");
    expect(() => resolveMacBuildArch("ia32")).toThrow(/do not support architecture/);
    expect(
      resolveReleaseArtifactPath({
        repoRoot: "/repo",
        version: "0.1.177",
        architecture: "arm64",
      }),
    ).toBe("/repo/release/mac/Solla-Code-0.1.177-arm64.zip");
  });

  it("selects only the server backend owned by the captured desktop process", () => {
    const processes = parseProcessTable(`
      101     1 /Applications/Solla Code.app/Contents/MacOS/Solla Code --auto-resume
      202   101 /Applications/Solla Code.app/Contents/MacOS/Solla Code apps/server/dist/bin.mjs --bootstrap-fd 3
      203   999 /Applications/Solla Code.app/Contents/MacOS/Solla Code apps/server/dist/bin.mjs --bootstrap-fd 3
      204   101 /bin/zsh
    `);

    expect(
      resolveDesktopBackendPid({
        processes,
        desktopPid: 101,
        appPath: "/Applications/Solla Code.app",
      }),
    ).toBe(202);
    expect(
      resolveDesktopRuntimePids({
        processes,
        appPath: "/Applications/Solla Code.app",
      }),
    ).toEqual({ desktopPid: 101, backendPid: 202 });
  });

  it("refuses missing or ambiguous desktop backend state", () => {
    const backend = {
      pid: 202,
      parentPid: 101,
      command: "/Applications/Solla Code.app/Contents/MacOS/Solla Code apps/server/dist/bin.mjs",
    };
    expect(() =>
      resolveDesktopBackendPid({
        processes: [],
        desktopPid: 101,
        appPath: "/Applications/Solla Code.app",
      }),
    ).toThrow(/found 0/);
    expect(() =>
      resolveDesktopBackendPid({
        processes: [backend, { ...backend, pid: 203 }],
        desktopPid: 101,
        appPath: "/Applications/Solla Code.app",
      }),
    ).toThrow(/found 2/);
    expect(() =>
      resolveDesktopRuntimePids({
        processes: [
          {
            pid: 101,
            parentPid: 1,
            command: "/Applications/Solla Code.app/Contents/MacOS/Solla Code",
          },
          backend,
          { ...backend, pid: 203 },
        ],
        appPath: "/Applications/Solla Code.app",
      }),
    ).toThrow(/pair, found 2/);
  });

  it("passes exact captured processes and auto-resume installer inputs", () => {
    const context: DesktopReleaseContext = {
      appPath: "/Applications/Solla Code.app",
      artifactPath: "/repo/release/mac/Solla-Code-0.1.177-arm64.zip",
      backendPid: 202,
      desktopPid: 101,
      healthUrl: "http://127.0.0.1:3773/",
      installerPath: "/repo/apps/desktop/resources/app-update/install-solla-code-update.sh",
      logPath: "/repo/release/desktop-release-install.log",
    };

    expect(buildInstallerArgs(context)).toEqual([
      context.installerPath,
      "--mode",
      "install",
      "--artifact",
      context.artifactPath,
      "--target",
      context.appPath,
      "--wait-pid",
      "101",
      "--wait-backend-pid",
      "202",
      "--health-url",
      context.healthUrl,
      "--log-path",
      context.logPath,
    ]);
  });

  it("keeps the checked-in action wired to the release installer", () => {
    const projectFileUrl = new URL("../t3.json", import.meta.url);
    const projectFile = JSON.parse(NodeFS.readFileSync(projectFileUrl, "utf8")) as {
      scripts?: ReadonlyArray<{ name?: string; command?: string; icon?: string }>;
    };
    expect(projectFile.scripts).toContainEqual({
      name: "Build & Relaunch Release",
      command: "env -u ELECTRON_RUN_AS_NODE node scripts/build-install-desktop-release.ts",
      icon: "build",
    });
  });

  it("validates disk headroom defaults, strict overrides, fail-closed checks, and statfs behavior", async () => {
    expect(resolveMinDiskHeadroomBytes(undefined)).toBe(DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES);
    expect(resolveMinDiskHeadroomBytes("")).toBe(DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES);
    expect(resolveMinDiskHeadroomBytes("   ")).toBe(DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES);
    expect(resolveMinDiskHeadroomBytes(" 1073741824 ")).toBe(1073741824);
    expect(resolveMinDiskHeadroomBytes("0")).toBe(0);

    for (const invalid of ["-1", "5gb", "0x10", "1e6", "+5", "5.0", "9007199254740992"]) {
      expect(() => resolveMinDiskHeadroomBytes(invalid)).toThrow(/disk headroom is invalid/);
    }

    const fiveGiB = DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES;
    await expect(
      assertSufficientDiskHeadroom({
        path: "/repo",
        minBytes: fiveGiB,
        readAvailableBytes: async () => fiveGiB,
      }),
    ).resolves.toEqual({ availableBytes: fiveGiB, minBytes: fiveGiB });

    await expect(
      assertSufficientDiskHeadroom({
        path: "/repo",
        label: "repository",
        minBytes: fiveGiB,
        readAvailableBytes: async () => 500 * 1024 * 1024,
      }),
    ).rejects.toThrow(
      /Insufficient free disk space at repository \(\/repo\): 0\.49 GiB available, at least 5\.00 GiB required/,
    );

    // Fail closed on NaN or negative readings/thresholds.
    await expect(
      assertSufficientDiskHeadroom({
        path: "/repo",
        minBytes: fiveGiB,
        readAvailableBytes: async () => Number.NaN,
      }),
    ).rejects.toThrow(/Unable to determine available disk space/);
    await expect(
      assertSufficientDiskHeadroom({
        path: "/repo",
        minBytes: -1,
        readAvailableBytes: async () => fiveGiB,
      }),
    ).rejects.toThrow(/Invalid minimum release disk headroom/);
    await expect(
      assertSufficientDiskHeadroom({
        path: "/repo",
        minBytes: Number.NaN,
        readAvailableBytes: async () => fiveGiB,
      }),
    ).rejects.toThrow(/Invalid minimum release disk headroom/);

    await expect(
      assertSufficientDiskHeadroom({
        path: "/repo",
        minBytes: 0,
        readAvailableBytes: async () => 128,
      }),
    ).resolves.toEqual({ availableBytes: 128, minBytes: 0 });

    // Default statfs execution on a real directory and error propagation on missing paths.
    const liveResult = await assertSufficientDiskHeadroom({
      path: process.cwd(),
      minBytes: 0,
    });
    expect(Number.isFinite(liveResult.availableBytes)).toBe(true);
    expect(liveResult.availableBytes).toBeGreaterThanOrEqual(0);
    await expect(
      assertSufficientDiskHeadroom({
        path: "/nonexistent-solla-disk-preflight-path-for-test",
        minBytes: 0,
      }),
    ).rejects.toThrow();
  });

  it("checks multiple volumes and retries once after pre-build retention reclaims space", async () => {
    const fiveGiB = DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES;
    let availableRepo = 4 * 1024 * 1024 * 1024;
    let reclaimCalls = 0;

    const result = await assertSufficientReleaseDiskHeadroom({
      targets: [
        { label: "repository", path: "/repo" },
        { label: "staging tmpdir", path: "/tmp" },
        { label: "install target", path: "/Applications" },
      ],
      minBytes: fiveGiB,
      readAvailableBytes: async (targetPath) =>
        targetPath === "/repo" ? availableRepo : 10 * 1024 * 1024 * 1024,
      reclaimSpace: async () => {
        reclaimCalls += 1;
        availableRepo = 6 * 1024 * 1024 * 1024;
        return { reclaimedBytes: 2 * 1024 * 1024 * 1024, status: "cleaned" };
      },
    });

    expect(reclaimCalls).toBe(1);
    expect(result.reclaimedBytes).toBe(2 * 1024 * 1024 * 1024);

    // Re-probes checkAll() even when reclaimSpace throws or reports 0 bytes (partial cleanup recovery).
    let partialAvailable = 1024;
    const reclaimErrors: Array<unknown> = [];
    const partialRecovered = await assertSufficientReleaseDiskHeadroom({
      targets: [{ label: "repository", path: "/repo" }],
      minBytes: fiveGiB,
      readAvailableBytes: async () => partialAvailable,
      reclaimSpace: async () => {
        // Simulates partial deletions freeing enough space before hitting a mid-loop error/timeout.
        partialAvailable = 6 * 1024 * 1024 * 1024;
        throw new Error("timeout after partial cleanup");
      },
      onReclaimError: (error) => reclaimErrors.push(error),
    });
    expect(partialRecovered.reclaimedBytes).toBe(0);
    expect(reclaimErrors).toHaveLength(1);

    // Fails closed with fresh InsufficientDiskHeadroomError when space remains low after reclaimSpace throws or returns 0.
    await expect(
      assertSufficientReleaseDiskHeadroom({
        targets: [
          { label: "repository", path: "/repo" },
          { label: "staging tmpdir", path: "/tmp" },
        ],
        minBytes: fiveGiB,
        readAvailableBytes: async (targetPath) =>
          targetPath === "/tmp" ? 1024 : 10 * 1024 * 1024 * 1024,
        reclaimSpace: async () => {
          throw new Error("cleanup failed");
        },
        onReclaimError: () => {},
      }),
    ).rejects.toThrow(InsufficientDiskHeadroomError);

    await expect(
      assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "repository", path: "/repo" }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => 1024,
        reclaimSpace: async () => ({
          reclaimedBytes: 0,
          status: "no_eligible_artifacts",
          canTightenRetention: false,
        }),
      }),
    ).rejects.toThrow(InsufficientDiskHeadroomError);

    await expect(
      assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "repository", path: "/repo" }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => 1024,
        reclaimSpace: async () => ({ reclaimedBytes: 512, status: "cleaned" }),
      }),
    ).rejects.toThrow(InsufficientDiskHeadroomError);

    // Non-headroom errors (statfs ENOENT/EACCES, NaN readings) must NOT trigger destructive reclaimSpace.
    let nonHeadroomReclaimCalls = 0;
    await expect(
      assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "staging tmpdir", path: "/missing" }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => {
          throw new Error("ENOENT: no such file or directory");
        },
        reclaimSpace: async () => {
          nonHeadroomReclaimCalls += 1;
          return { reclaimedBytes: 1024, status: "cleaned" };
        },
      }),
    ).rejects.toThrow(/ENOENT/);
    expect(nonHeadroomReclaimCalls).toBe(0);

    await expect(
      assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "repository", path: "/repo" }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => Number.NaN,
        reclaimSpace: async () => {
          nonHeadroomReclaimCalls += 1;
          return { reclaimedBytes: 1024, status: "cleaned" };
        },
      }),
    ).rejects.toThrow(/Unable to determine available disk space/);
    expect(nonHeadroomReclaimCalls).toBe(0);
  });

  it("validates progressive tier ordering up front and escalates through structured outcomes", async () => {
    expect(LOW_DISK_KEEP_RELEASES_TIERS).toEqual([5, 2, 1]);
    const fiveGiB = DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES;

    // Invalid, duplicate, or non-descending tiers must fail closed before checking disk space, even when disk is healthy.
    let healthyReadCalls = 0;
    for (const badTiers of [[0], [5, -1], [5, 1.5], [Number.NaN], [5, 5, 2], [1, 5]]) {
      await expect(
        assertSufficientReleaseDiskHeadroom({
          targets: [{ label: "repository", path: "/repo" }],
          minBytes: fiveGiB,
          readAvailableBytes: async () => {
            healthyReadCalls += 1;
            return 20 * 1024 * 1024 * 1024;
          },
          reclaimSpace: async () => ({ reclaimedBytes: 0, status: "no_eligible_artifacts" }),
          reclaimKeepReleasesTiers: badTiers,
        }),
      ).rejects.toThrow(RangeError);
    }
    expect(healthyReadCalls).toBe(0);

    // Explicit empty tier array skips reclaim and rethrows InsufficientDiskHeadroomError.
    let emptyTierReclaimCalls = 0;
    await expect(
      assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "repository", path: "/repo" }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => 4 * 1024 * 1024 * 1024,
        reclaimSpace: async () => {
          emptyTierReclaimCalls += 1;
          return { reclaimedBytes: 2 * 1024 * 1024 * 1024, status: "cleaned" };
        },
        reclaimKeepReleasesTiers: [],
      }),
    ).rejects.toThrow(InsufficientDiskHeadroomError);
    expect(emptyTierReclaimCalls).toBe(0);

    // Escalates 5 -> 2 when tier 5 reclaims 0 bytes (steady-state 5 versions) and stops at tier 2.
    let available = 4.7 * 1024 * 1024 * 1024;
    const seenTiers: Array<number | undefined> = [];
    const recoveredAt2 = await assertSufficientReleaseDiskHeadroom({
      targets: [{ label: "repository", path: "/repo" }],
      minBytes: fiveGiB,
      readAvailableBytes: async () => available,
      reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
      reclaimSpace: async (keepReleases) => {
        seenTiers.push(keepReleases);
        if (keepReleases === 5) {
          return {
            reclaimedBytes: 0,
            status: "no_eligible_artifacts",
            canTightenRetention: true,
            nextTighterKeepReleases: 4,
          };
        }
        if (keepReleases === 2) {
          available += 900 * 1024 * 1024;
          return {
            reclaimedBytes: 900 * 1024 * 1024,
            status: "cleaned",
            canTightenRetention: true,
            nextTighterKeepReleases: 1,
          };
        }
        return { reclaimedBytes: 0, status: "no_eligible_artifacts", canTightenRetention: false };
      },
    });
    expect(seenTiers).toEqual([5, 2]);
    expect(recoveredAt2.reclaimedBytes).toBe(900 * 1024 * 1024);

    // Accumulates positive reclaimed bytes across all tiers (5 -> 2 -> 1) and ignores non-positive values.
    let availableAll = 4.0 * 1024 * 1024 * 1024;
    const allTiers: Array<number | undefined> = [];
    const recoveredAt1 = await assertSufficientReleaseDiskHeadroom({
      targets: [{ label: "repository", path: "/repo" }],
      minBytes: fiveGiB,
      readAvailableBytes: async () => availableAll,
      reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
      reclaimSpace: async (keepReleases) => {
        allTiers.push(keepReleases);
        if (keepReleases === 5) {
          availableAll += 300 * 1024 * 1024;
          return {
            reclaimedBytes: 300 * 1024 * 1024,
            status: "cleaned",
            canTightenRetention: true,
            nextTighterKeepReleases: 4,
          };
        }
        if (keepReleases === 2) {
          return {
            reclaimedBytes: -50,
            status: "no_eligible_artifacts",
            canTightenRetention: true,
            nextTighterKeepReleases: 1,
          };
        }
        availableAll += 900 * 1024 * 1024;
        return {
          reclaimedBytes: 900 * 1024 * 1024,
          status: "cleaned",
          canTightenRetention: false,
          nextTighterKeepReleases: null,
        };
      },
    });
    expect(allTiers).toEqual([5, 2, 1]);
    expect(recoveredAt1.reclaimedBytes).toBe(1200 * 1024 * 1024);

    // Skips guaranteed-empty intermediate tier 2 when tier 5 reports nextTighterKeepReleases=1.
    let availableTwoVersion = 4.7 * 1024 * 1024 * 1024;
    const skippedTiers: Array<number | undefined> = [];
    const recoveredSkipping2 = await assertSufficientReleaseDiskHeadroom({
      targets: [{ label: "repository", path: "/repo" }],
      minBytes: fiveGiB,
      readAvailableBytes: async () => availableTwoVersion,
      reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
      reclaimSpace: async (keepReleases) => {
        skippedTiers.push(keepReleases);
        if (keepReleases === 5) {
          return {
            reclaimedBytes: 0,
            status: "no_eligible_artifacts",
            canTightenRetention: true,
            nextTighterKeepReleases: 1,
          };
        }
        availableTwoVersion += 500 * 1024 * 1024;
        return {
          reclaimedBytes: 500 * 1024 * 1024,
          status: "cleaned",
          canTightenRetention: false,
          nextTighterKeepReleases: null,
        };
      },
    });
    expect(skippedTiers).toEqual([5, 1]);
    expect(recoveredSkipping2.reclaimedBytes).toBe(500 * 1024 * 1024);
  });

  it("short-circuits on terminal, unknown, and error outcomes without leaking stale status across tiers", async () => {
    const fiveGiB = DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES;

    // Short-circuits after a single pass (without redundant statfs sweeps) when structured outcome cannot tighten further.
    for (const terminalResult of [
      { reclaimedBytes: 0, status: "disabled" as const, canTightenRetention: false },
      { reclaimedBytes: 0, status: "missing_release_root" as const, canTightenRetention: false },
      {
        reclaimedBytes: 0,
        status: "missing_maintenance_script" as const,
        canTightenRetention: false,
      },
      { reclaimedBytes: 0, status: "unverified_root" as const, canTightenRetention: false },
      { reclaimedBytes: 0, status: "invalid_artifact" as const, canTightenRetention: false },
      { reclaimedBytes: 0, status: "no_eligible_artifacts" as const, canTightenRetention: false },
    ]) {
      let readCalls = 0;
      const calledTiers: Array<number | undefined> = [];
      await expect(
        assertSufficientReleaseDiskHeadroom({
          targets: [{ label: "repository", path: "/repo" }],
          minBytes: fiveGiB,
          readAvailableBytes: async () => {
            readCalls += 1;
            return 4.5 * 1024 * 1024 * 1024;
          },
          reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
          reclaimSpace: async (keepReleases) => {
            calledTiers.push(keepReleases);
            return terminalResult;
          },
        }),
      ).rejects.toThrow(
        new RegExp(
          `Automatic release retention \\(tiers \\[5, 2, 1\\]; attempted \\[5\\]; reclaimed 0\\.00 GiB; status: ${terminalResult.status}\\)`,
        ),
      );
      expect(calledTiers).toEqual([5]);
      expect(readCalls).toBe(1);
    }

    // status="unknown" re-probes checkAll() (in case unlogged deletions happened) and breaks instead of looping 3x.
    let unknownReadCalls = 0;
    const unknownTiers: Array<number | undefined> = [];
    await expect(
      assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "repository", path: "/repo" }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => {
          unknownReadCalls += 1;
          return 4.5 * 1024 * 1024 * 1024;
        },
        reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
        reclaimSpace: async (keepReleases) => {
          unknownTiers.push(keepReleases);
          return { reclaimedBytes: 0, status: "unknown" };
        },
      }),
    ).rejects.toThrow(
      /Automatic release retention \(tiers \[5, 2, 1\]; attempted \[5\]; reclaimed 0\.00 GiB; status: unknown\)/,
    );
    expect(unknownTiers).toEqual([5]);
    expect(unknownReadCalls).toBe(2);

    // Stops escalating after reclaimSpace throws and preserves partial bytes in both recovery and failure summaries.
    let partialAvailable = 4.6 * 1024 * 1024 * 1024;
    const partialErrors: Array<unknown> = [];
    const partialRecovered = await assertSufficientReleaseDiskHeadroom({
      targets: [{ label: "repository", path: "/repo" }],
      minBytes: fiveGiB,
      readAvailableBytes: async () => partialAvailable,
      reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
      reclaimSpace: async (keepReleases) => {
        if (keepReleases === 5) {
          return {
            reclaimedBytes: 0,
            status: "no_eligible_artifacts",
            canTightenRetention: true,
            nextTighterKeepReleases: 4,
          };
        }
        partialAvailable += 600 * 1024 * 1024;
        throw new ReleaseReclaimError({
          cause: new Error("timeout after partial deletion"),
          reclaimedBytes: 600 * 1024 * 1024,
          removedCount: 2,
        });
      },
      onReclaimError: (error) => partialErrors.push(error),
    });
    expect(partialRecovered.reclaimedBytes).toBe(600 * 1024 * 1024);
    expect(partialErrors).toHaveLength(1);

    // When headroom remains insufficient after a ReleaseReclaimError, failure summary reports partial bytes + cleanup error.
    const failedPartialTiers: Array<number | undefined> = [];
    await expect(
      assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "repository", path: "/repo" }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => 4.0 * 1024 * 1024 * 1024,
        reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
        reclaimSpace: async (keepReleases) => {
          failedPartialTiers.push(keepReleases);
          throw new ReleaseReclaimError({
            cause: new Error("timeout after partial deletion"),
            reclaimedBytes: 512 * 1024 * 1024,
            removedCount: 1,
          });
        },
        onReclaimError: () => {},
      }),
    ).rejects.toThrow(
      /Automatic release retention \(tiers \[5, 2, 1\]; attempted \[5\]; reclaimed 0\.50 GiB; cleanup error\)/,
    );
    expect(failedPartialTiers).toEqual([5]);

    // Does not carry stale status from an earlier tier into a later tier that omits status.
    const noStaleTiers: Array<number | undefined> = [];
    await expect(
      assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "repository", path: "/repo" }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => 4.0 * 1024 * 1024 * 1024,
        reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
        reclaimSpace: async (keepReleases) => {
          noStaleTiers.push(keepReleases);
          if (keepReleases === 5) {
            return {
              reclaimedBytes: 128 * 1024 * 1024,
              status: "cleaned",
              canTightenRetention: true,
            };
          }
          return { reclaimedBytes: 0 };
        },
      }),
    ).rejects.toThrow(
      /Automatic release retention \(tiers \[5, 2, 1\]; attempted \[5, 2, 1\]; reclaimed 0\.13 GiB\) did not free enough space\./,
    );
    expect(noStaleTiers).toEqual([5, 2, 1]);

    // Stops escalating immediately if re-probe throws a non-headroom error (e.g. ENOENT).
    let probeCount = 0;
    const nonHeadroomTiers: Array<number | undefined> = [];
    await expect(
      assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "repository", path: "/repo" }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => {
          probeCount += 1;
          if (probeCount === 1) return 4 * 1024 * 1024 * 1024;
          throw new Error("ENOENT: volume unmounted");
        },
        reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
        reclaimSpace: async (keepReleases) => {
          nonHeadroomTiers.push(keepReleases);
          return { reclaimedBytes: 1024, status: "cleaned" };
        },
      }),
    ).rejects.toThrow(/ENOENT: volume unmounted/);
    expect(nonHeadroomTiers).toEqual([5]);
  });

  it("enforces opt-in clean-checkout, package-version, and expected release version guards", () => {
    expect(resolveRequireCleanCheckout(undefined)).toBe(false);
    expect(resolveRequireCleanCheckout("0")).toBe(false);
    expect(resolveRequireCleanCheckout("false")).toBe(false);
    expect(resolveRequireCleanCheckout("1")).toBe(true);
    expect(resolveRequireCleanCheckout("true")).toBe(true);
    expect(() => resolveRequireCleanCheckout("maybe")).toThrow(/clean-checkout requirement/);

    expect(() =>
      assertCleanReleaseCheckout({
        repoRoot: "/repo",
        readPorcelainStatus: () => "",
      }),
    ).not.toThrow();

    expect(() =>
      assertCleanReleaseCheckout({
        repoRoot: "/repo",
        readPorcelainStatus: () => " M apps/server/package.json\n?? stray.txt\n",
      }),
    ).toThrow(/dirty working tree at \/repo \(2 uncommitted change\(s\)\)/);

    expect(() =>
      assertMatchingPackageVersions({
        serverVersion: "0.1.1013",
        desktopVersion: "0.1.1013",
        webVersion: "0.1.1013",
        contractsVersion: "0.1.1013",
      }),
    ).not.toThrow();
    expect(() =>
      assertMatchingPackageVersions({
        serverVersion: "0.1.1013",
        desktopVersion: "0.1.1014",
        webVersion: "0.1.1013",
        contractsVersion: "0.1.1013",
      }),
    ).toThrow(/Release package version mismatch/);
    expect(() =>
      assertMatchingPackageVersions({
        serverVersion: "0.1.1013",
        desktopVersion: "0.1.1013",
        webVersion: "0.1.1014",
        contractsVersion: "0.1.1013",
      }),
    ).toThrow(/apps\/web\/package\.json is 0\.1\.1014/);
    expect(() =>
      assertMatchingPackageVersions({
        serverVersion: "0.1.1013",
        desktopVersion: "0.1.1013",
        webVersion: "0.1.1013",
        contractsVersion: "0.1.1012",
      }),
    ).toThrow(/packages\/contracts\/package\.json is 0\.1\.1012/);
    expect(() =>
      assertMatchingPackageVersions({
        serverVersion: "   ",
        desktopVersion: "   ",
        webVersion: "   ",
        contractsVersion: "   ",
      }),
    ).toThrow(/Release package version is empty in apps\/server\/package\.json/);

    expect(resolveForbidVersionDowngrade(undefined)).toBe(false);
    expect(resolveForbidVersionDowngrade("0")).toBe(false);
    expect(resolveForbidVersionDowngrade("false")).toBe(false);
    expect(resolveForbidVersionDowngrade("1")).toBe(true);
    expect(resolveForbidVersionDowngrade("true")).toBe(true);
    expect(() => resolveForbidVersionDowngrade("always")).toThrow(/version-downgrade guard/);

    // Same-version reinstall (normal Vibe release without package.json bump) and upgrades pass.
    expect(() =>
      assertNotDowngradingInstalledApp({
        appPath: "/Applications/Solla Code.app",
        checkoutVersion: " 0.1.1012 ",
        readInstalledVersion: () => "0.1.1012",
      }),
    ).not.toThrow();
    expect(() =>
      assertNotDowngradingInstalledApp({
        appPath: "/Applications/Solla Code.app",
        checkoutVersion: "0.1.1015",
        readInstalledVersion: () => "0.1.1014",
      }),
    ).not.toThrow();
    // Downgrade (including large >MAX_SAFE_INTEGER numeric prerelease IDs), unreadable, and invalid versions fail closed.
    expect(() =>
      assertNotDowngradingInstalledApp({
        appPath: "/Applications/Solla Code.app",
        checkoutVersion: " 0.1.1012 ",
        readInstalledVersion: () => "0.1.1014",
      }),
    ).toThrow(/Refusing to downgrade installed Solla Code.*from 0\.1\.1014 to 0\.1\.1012 \(/);
    expect(() =>
      assertNotDowngradingInstalledApp({
        appPath: "/Applications/Solla Code.app",
        checkoutVersion: "0.1.1014-20261211104049051",
        readInstalledVersion: () => "0.1.1014-20261211104049052",
      }),
    ).toThrow(/Refusing to downgrade installed Solla Code/);
    expect(() =>
      assertNotDowngradingInstalledApp({
        appPath: "/Applications/Solla Code.app",
        checkoutVersion: "0.1.1012",
        readInstalledVersion: () => "",
      }),
    ).toThrow(
      /Could not determine installed Solla Code version.*T3CODE_FORBID_VERSION_DOWNGRADE=1/,
    );
    expect(() =>
      assertNotDowngradingInstalledApp({
        appPath: "/Applications/Solla Code.app",
        checkoutVersion: "01.2.3",
        readInstalledVersion: () => "0.1.1012",
      }),
    ).toThrow(/Invalid checkout version in package\.json.*T3CODE_FORBID_VERSION_DOWNGRADE=1/);
    expect(() =>
      assertNotDowngradingInstalledApp({
        appPath: "/Applications/Solla Code.app",
        checkoutVersion: "0.1.1012",
        readInstalledVersion: () => "1.0.0+a..b",
      }),
    ).toThrow(
      /Invalid installed Solla Code version in .*Info\.plist.*T3CODE_FORBID_VERSION_DOWNGRADE=1/,
    );

    expect(() =>
      assertExpectedReleaseVersion({ actualVersion: "0.1.1013", expectedVersion: undefined }),
    ).not.toThrow();
    expect(() =>
      assertExpectedReleaseVersion({ actualVersion: "0.1.1013", expectedVersion: "v0.1.1013" }),
    ).not.toThrow();
    expect(() =>
      assertExpectedReleaseVersion({ actualVersion: "0.1.1014", expectedVersion: "v0.1.1013" }),
    ).toThrow(/Release version mismatch: checkout version is 0\.1\.1014, expected 0\.1\.1013/);
    // Bare "v" / "V" must fail closed rather than silently disabling the version check.
    expect(() =>
      assertExpectedReleaseVersion({ actualVersion: "0.1.1013", expectedVersion: "v" }),
    ).toThrow(/Invalid expected release version/);
    expect(() =>
      assertExpectedReleaseVersion({ actualVersion: "0.1.1013", expectedVersion: "V" }),
    ).toThrow(/Invalid expected release version/);

    expect(resolveStorageSettingsPath(undefined, "/Users/me")).toBe(
      "/Users/me/.solla-code/userdata/settings.json",
    );
    expect(resolveStorageSettingsPath("   ", "/Users/me")).toBe(
      "/Users/me/.solla-code/userdata/settings.json",
    );
    expect(resolveStorageSettingsPath(" /custom/home ", "/Users/me")).toBe(
      "/custom/home/userdata/settings.json",
    );
  });

  it("reads Info.plist via PlistBuddy on macOS and fails closed on missing, corrupt, or invalid versions", () => {
    if (!NodeFS.existsSync("/usr/libexec/PlistBuddy")) {
      return;
    }
    const plistRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-plist-test-"));
    try {
      const fakeApp = NodePath.join(plistRoot, "Solla Code.app");
      const contentsDir = NodePath.join(fakeApp, "Contents");
      const infoPlistPath = NodePath.join(contentsDir, "Info.plist");
      NodeFS.mkdirSync(contentsDir, { recursive: true });

      // Missing Info.plist fails closed with contextual error (no leaked PlistBuddy error).
      expect(() =>
        assertNotDowngradingInstalledApp({
          appPath: fakeApp,
          checkoutVersion: "0.1.1012",
        }),
      ).toThrow(
        /Could not determine installed Solla Code version.*Info\.plist.*T3CODE_FORBID_VERSION_DOWNGRADE=1/,
      );

      // Corrupt XML Info.plist fails closed with contextual error.
      NodeFS.writeFileSync(infoPlistPath, "<<< not valid xml plist >>>");
      expect(() =>
        assertNotDowngradingInstalledApp({
          appPath: fakeApp,
          checkoutVersion: "0.1.1012",
        }),
      ).toThrow(
        /Could not determine installed Solla Code version.*Info\.plist.*T3CODE_FORBID_VERSION_DOWNGRADE=1/,
      );

      // Valid plist missing CFBundleShortVersionString fails closed.
      NodeFS.writeFileSync(
        infoPlistPath,
        '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleName</key><string>Solla Code</string></dict></plist>\n',
      );
      expect(() =>
        assertNotDowngradingInstalledApp({
          appPath: fakeApp,
          checkoutVersion: "0.1.1012",
        }),
      ).toThrow(
        /Could not determine installed Solla Code version.*Info\.plist.*T3CODE_FORBID_VERSION_DOWNGRADE=1/,
      );

      // Valid plist with CFBundleShortVersionString = 0.1.1014 allows 0.1.1014 and rejects 0.1.1012.
      NodeFS.writeFileSync(
        infoPlistPath,
        '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>0.1.1014</string></dict></plist>\n',
      );
      expect(() =>
        assertNotDowngradingInstalledApp({
          appPath: fakeApp,
          checkoutVersion: "0.1.1014",
        }),
      ).not.toThrow();
      expect(() =>
        assertNotDowngradingInstalledApp({
          appPath: fakeApp,
          checkoutVersion: "0.1.1012",
        }),
      ).toThrow(/Refusing to downgrade installed Solla Code.*from 0\.1\.1014 to 0\.1\.1012/);

      // Valid plist with invalid semver fails closed identifying Info.plist.
      NodeFS.writeFileSync(
        infoPlistPath,
        '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>not-a-semver</string></dict></plist>\n',
      );
      expect(() =>
        assertNotDowngradingInstalledApp({
          appPath: fakeApp,
          checkoutVersion: "0.1.1012",
        }),
      ).toThrow(
        /Invalid installed Solla Code version in .*Info\.plist.*T3CODE_FORBID_VERSION_DOWNGRADE=1/,
      );
    } finally {
      NodeFS.rmSync(plistRoot, { recursive: true, force: true });
    }
  });

  it("parses storage maintenance output defensively, distinguishes missing paths, and preserves partial-reclaim errors", async () => {
    expect(parseStorageMaintenanceOutput("")).toEqual({ removedCount: 0, reclaimedBytes: 0 });
    expect(
      parseStorageMaintenanceOutput(
        [
          "{not valid json",
          '{"event":"other","removed":[{"path":"/ignored","bytes":999}]}',
          '{"event":"release storage cleanup","status":"cleaned","canTightenRetention":true,"nextTighterKeepReleases":1,"removed":[{"path":"/a","bytes":100},{"path":"/b","bytes":250}]}',
        ].join("\n"),
      ),
    ).toEqual({
      removedCount: 2,
      reclaimedBytes: 350,
      status: "cleaned",
      canTightenRetention: true,
      nextTighterKeepReleases: 1,
    });

    const tmpRepo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-reclaim-test-"));
    try {
      const releaseDir = NodePath.join(tmpRepo, "release");
      const maintenanceDir = NodePath.join(tmpRepo, "apps", "desktop", "src");
      const maintenanceFile = NodePath.join(maintenanceDir, "storage-maintenance.ts");
      NodeFS.mkdirSync(maintenanceDir, { recursive: true });
      NodeFS.writeFileSync(maintenanceFile, "");

      // Returns structured missing_release_root and logs a diagnostic when release/ does not exist yet.
      const missingReleaseLogs: Array<string> = [];
      expect(
        await reclaimReleaseArtifacts({
          repoRoot: tmpRepo,
          artifactPath: NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
          settingsPath: "/Users/me/.solla-code/userdata/settings.json",
          env: {},
          logStdout: (message) => missingReleaseLogs.push(message),
        }),
      ).toEqual({
        removedCount: 0,
        reclaimedBytes: 0,
        status: "missing_release_root",
        canTightenRetention: false,
        nextTighterKeepReleases: null,
      });
      expect(missingReleaseLogs).toEqual([
        "Pre-build release retention reclaimed 0 bytes (status: missing_release_root).\n",
      ]);

      // Distinguishes missing storage-maintenance.ts when release/ exists.
      NodeFS.mkdirSync(releaseDir, { recursive: true });
      NodeFS.unlinkSync(maintenanceFile);
      const missingScriptStderr: Array<string> = [];
      expect(
        await reclaimReleaseArtifacts({
          repoRoot: tmpRepo,
          artifactPath: NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
          settingsPath: "/Users/me/.solla-code/userdata/settings.json",
          env: {},
          logStderr: (message) => missingScriptStderr.push(message),
        }),
      ).toEqual({
        removedCount: 0,
        reclaimedBytes: 0,
        status: "missing_maintenance_script",
        canTightenRetention: false,
        nextTighterKeepReleases: null,
      });
      expect(missingScriptStderr[0]).toContain("missing maintenance script");
      NodeFS.writeFileSync(maintenanceFile, "");

      // Invalid keepReleases fails closed before touching the filesystem.
      await expect(
        reclaimReleaseArtifacts({
          repoRoot: tmpRepo,
          artifactPath: NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
          settingsPath: "/Users/me/.solla-code/userdata/settings.json",
          env: {},
          keepReleases: 0,
        }),
      ).rejects.toThrow(RangeError);

      const forwardedArgs: Array<ReadonlyArray<string>> = [];
      const stdoutLogs: Array<string> = [];
      expect(
        await reclaimReleaseArtifacts({
          repoRoot: tmpRepo,
          artifactPath: NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
          settingsPath: "/Users/me/.solla-code/userdata/settings.json",
          env: {},
          keepReleases: 2,
          execMaintenance: async (_scriptPath, args) => {
            forwardedArgs.push(args);
            return {
              stdout:
                '{"event":"release storage cleanup","status":"cleaned","canTightenRetention":true,"nextTighterKeepReleases":1,"removed":[{"path":"/a","bytes":1073741824}]}',
              stderr: "",
            };
          },
          logStdout: (message) => stdoutLogs.push(message),
        }),
      ).toEqual({
        removedCount: 1,
        reclaimedBytes: 1073741824,
        status: "cleaned",
        canTightenRetention: true,
        nextTighterKeepReleases: 1,
      });
      expect(forwardedArgs).toEqual([
        [
          "--release-root",
          releaseDir,
          "--artifact",
          NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
          "--settings",
          "/Users/me/.solla-code/userdata/settings.json",
          "--keep-releases",
          "2",
        ],
      ]);
      expect(stdoutLogs).toEqual([
        "Reclaimed 1.00 GiB from 1 stale release artifact(s) before building (keep 2).\n",
      ]);

      // Logs a single-parenthetical 0-byte diagnostic line when retention removes nothing.
      const zeroStdoutLogs: Array<string> = [];
      expect(
        await reclaimReleaseArtifacts({
          repoRoot: tmpRepo,
          artifactPath: NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
          settingsPath: "/Users/me/.solla-code/userdata/settings.json",
          env: {},
          keepReleases: 5,
          execMaintenance: async () => ({
            stdout:
              '{"event":"release storage cleanup","status":"disabled","canTightenRetention":false,"nextTighterKeepReleases":null,"removed":[]}',
            stderr: "",
          }),
          logStdout: (message) => zeroStdoutLogs.push(message),
        }),
      ).toEqual({
        removedCount: 0,
        reclaimedBytes: 0,
        status: "disabled",
        canTightenRetention: false,
        nextTighterKeepReleases: null,
      });
      expect(zeroStdoutLogs).toEqual([
        "Pre-build release retention reclaimed 0 bytes (keep 5, status: disabled).\n",
      ]);

      // Throws ReleaseReclaimError carrying partial reclaimed bytes when stdout reported deletions before failure.
      const partialStdoutLogs: Array<string> = [];
      await expect(
        reclaimReleaseArtifacts({
          repoRoot: tmpRepo,
          artifactPath: NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
          settingsPath: "/Users/me/.solla-code/userdata/settings.json",
          env: {},
          keepReleases: 2,
          execMaintenance: async () => ({
            stdout:
              '{"event":"release storage cleanup","status":"cleaned","canTightenRetention":true,"nextTighterKeepReleases":1,"removed":[{"path":"/a","bytes":512}]}',
            stderr: "timed out after partial delete",
            error: new Error("SIGTERM"),
          }),
          logStdout: (message) => partialStdoutLogs.push(message),
          logStderr: () => {},
        }),
      ).rejects.toMatchObject({
        name: "ReleaseReclaimError",
        reclaimedBytes: 512,
        removedCount: 1,
      });
      expect(partialStdoutLogs).toHaveLength(1);

      const errorStderrLogs: Array<string> = [];
      await expect(
        reclaimReleaseArtifacts({
          repoRoot: tmpRepo,
          artifactPath: NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
          settingsPath: "/Users/me/.solla-code/userdata/settings.json",
          env: {},
          execMaintenance: async () => ({
            stdout: "",
            stderr: "timed out mid-cleanup",
            error: new Error("SIGTERM"),
          }),
          logStderr: (message) => errorStderrLogs.push(message),
        }),
      ).rejects.toThrow(/SIGTERM/);
      expect(errorStderrLogs).toEqual(["timed out mid-cleanup\n"]);
    } finally {
      NodeFS.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("runs real storage-maintenance.ts CLI end-to-end across settings, --keep-releases, --artifact, and progressive recovery", async () => {
    const e2eRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-maint-e2e-"));
    try {
      const repoRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));
      const maintenanceScript = NodePath.join(
        repoRoot,
        "apps",
        "desktop",
        "src",
        "storage-maintenance.ts",
      );
      const desktopPkgDir = NodePath.join(e2eRoot, "apps", "desktop");
      const releaseDir = NodePath.join(e2eRoot, "release");
      const winDir = NodePath.join(releaseDir, "win");
      const fakeHome = NodePath.join(e2eRoot, "solla-home");
      NodeFS.mkdirSync(desktopPkgDir, { recursive: true });
      NodeFS.mkdirSync(winDir, { recursive: true });
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(desktopPkgDir, "package.json"),
        '{"name":"@t3tools/desktop"}',
      );

      for (const patch of [950, 960, 970, 980, 990, 1000]) {
        const filePath = NodePath.join(winDir, `Solla-Code-0.1.${patch}-x64.exe`);
        NodeFS.writeFileSync(filePath, "installer-bytes");
        NodeFS.utimesSync(filePath, 0, 0);
      }

      // Explicit blank --settings "   " fails closed and reports disabled.
      const blankSettingsRun = NodeChildProcess.execFileSync(
        process.execPath,
        [
          maintenanceScript,
          "--release-root",
          releaseDir,
          "--artifact",
          NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
          "--settings",
          "   ",
        ],
        { env: { ...process.env, T3CODE_HOME: fakeHome }, encoding: "utf8" },
      );
      expect(parseStorageMaintenanceOutput(blankSettingsRun)).toEqual({
        removedCount: 0,
        reclaimedBytes: 0,
        status: "disabled",
        canTightenRetention: false,
        nextTighterKeepReleases: null,
      });
      expect(NodeFS.existsSync(NodePath.join(winDir, "Solla-Code-0.1.950-x64.exe"))).toBe(true);

      // Omitting --settings uses T3CODE_HOME default and prunes the 6th oldest Windows installer.
      const enabledRun = NodeChildProcess.execFileSync(
        process.execPath,
        [
          maintenanceScript,
          "--release-root",
          releaseDir,
          "--artifact",
          NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
        ],
        { env: { ...process.env, T3CODE_HOME: fakeHome }, encoding: "utf8" },
      );
      expect(parseStorageMaintenanceOutput(enabledRun)).toEqual({
        removedCount: 1,
        reclaimedBytes: "installer-bytes".length,
        status: "cleaned",
        canTightenRetention: true,
        nextTighterKeepReleases: 4,
      });
      expect(NodeFS.existsSync(NodePath.join(winDir, "Solla-Code-0.1.950-x64.exe"))).toBe(false);

      // Invalid --keep-releases values fail closed with exit code 1 (as CLI validation error, not "Release cleanup skipped:").
      for (const invalidKeep of ["", "   ", "0", "01", "-1", "1.5", "2abc", "9007199254740992"]) {
        const badKeepResult = NodeChildProcess.spawnSync(
          process.execPath,
          [maintenanceScript, "--release-root", releaseDir, `--keep-releases=${invalidKeep}`],
          { env: { ...process.env, T3CODE_HOME: fakeHome }, encoding: "utf8" },
        );
        expect(badKeepResult.status).toBe(1);
        expect(badKeepResult.stderr).toContain("Invalid --keep-releases value");
        expect(badKeepResult.stderr).not.toContain("Release cleanup skipped:");
        expect(badKeepResult.stdout).toBe("");
      }
      expect(NodeFS.existsSync(NodePath.join(winDir, "Solla-Code-0.1.960-x64.exe"))).toBe(true);

      // Valid --keep-releases 2 prunes the remaining 5-version steady state (960..1000) down to 2 (990, 1000).
      const tightenedRun = NodeChildProcess.execFileSync(
        process.execPath,
        [maintenanceScript, "--release-root", releaseDir, "--keep-releases", "2"],
        { env: { ...process.env, T3CODE_HOME: fakeHome }, encoding: "utf8" },
      );
      expect(parseStorageMaintenanceOutput(tightenedRun)).toEqual({
        removedCount: 3,
        reclaimedBytes: 3 * "installer-bytes".length,
        status: "cleaned",
        canTightenRetention: true,
        nextTighterKeepReleases: 1,
      });
      expect(NodeFS.existsSync(NodePath.join(winDir, "Solla-Code-0.1.960-x64.exe"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(winDir, "Solla-Code-0.1.990-x64.exe"))).toBe(true);

      // --artifact with --keep-releases (and no --release-root) also honors keepReleases.
      const standaloneArtifactDir = NodePath.join(e2eRoot, "standalone");
      NodeFS.mkdirSync(standaloneArtifactDir, { recursive: true });
      for (const patch of [990, 991, 992, 993, 994]) {
        const filePath = NodePath.join(standaloneArtifactDir, `Solla-Code-0.1.${patch}-arm64.zip`);
        NodeFS.writeFileSync(filePath, "zip-bytes");
        NodeFS.utimesSync(filePath, 0, 0);
      }
      const artifactOnlyRun = NodeChildProcess.execFileSync(
        process.execPath,
        [
          maintenanceScript,
          "--artifact",
          NodePath.join(standaloneArtifactDir, "Solla-Code-0.1.994-arm64.zip"),
          "--keep-releases",
          "2",
        ],
        { env: { ...process.env, T3CODE_HOME: fakeHome }, encoding: "utf8" },
      );
      expect(parseStorageMaintenanceOutput(artifactOnlyRun)).toEqual({
        removedCount: 3,
        reclaimedBytes: 3 * "zip-bytes".length,
        status: "cleaned",
        canTightenRetention: true,
        nextTighterKeepReleases: 1,
      });
      expect(
        NodeFS.existsSync(NodePath.join(standaloneArtifactDir, "Solla-Code-0.1.992-arm64.zip")),
      ).toBe(false);
      expect(
        NodeFS.existsSync(NodePath.join(standaloneArtifactDir, "Solla-Code-0.1.993-arm64.zip")),
      ).toBe(true);

      // Full end-to-end progressive escalation: assertSufficientReleaseDiskHeadroom -> reclaimReleaseArtifacts -> real storage-maintenance.ts.
      const progressiveRoot = NodePath.join(e2eRoot, "progressive-repo");
      const progressiveReleaseDir = NodePath.join(progressiveRoot, "release");
      const progressiveWinDir = NodePath.join(progressiveReleaseDir, "win");
      const progressiveDesktopSrc = NodePath.join(progressiveRoot, "apps", "desktop", "src");
      NodeFS.mkdirSync(progressiveWinDir, { recursive: true });
      NodeFS.mkdirSync(progressiveDesktopSrc, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(progressiveRoot, "apps", "desktop", "package.json"),
        '{"name":"@t3tools/desktop"}',
      );
      // Keep the real maintenance script in the repo root; execMaintenance invokes it against progressiveRoot.
      NodeFS.writeFileSync(NodePath.join(progressiveDesktopSrc, "storage-maintenance.ts"), "");
      for (const patch of [967, 980, 991, 1012, 1014]) {
        const filePath = NodePath.join(progressiveWinDir, `Solla-Code-0.1.${patch}-x64.exe`);
        NodeFS.writeFileSync(filePath, "x".repeat(1024));
        NodeFS.utimesSync(filePath, 0, 0);
      }

      const runRealMaintenance = (_unusedScriptPath: string, args: ReadonlyArray<string>) =>
        new Promise<{ readonly stdout: string; readonly stderr: string; readonly error?: unknown }>(
          (resolve) => {
            NodeChildProcess.execFile(
              process.execPath,
              [maintenanceScript, ...args],
              {
                cwd: repoRoot,
                env: { ...process.env, T3CODE_HOME: fakeHome },
                encoding: "utf8",
                timeout: 120_000,
              },
              (error, stdout, stderr) => {
                resolve({ stdout, stderr, ...(error ? { error } : {}) });
              },
            );
          },
        );

      const fiveGiB = DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES;
      let simulatedFreeBytes = fiveGiB - 2048;
      const spawnedTiers: Array<number | undefined> = [];
      const e2eProgressiveResult = await assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "repository", path: progressiveRoot }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => simulatedFreeBytes,
        reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
        reclaimSpace: async (keepReleases) => {
          spawnedTiers.push(keepReleases);
          const result = await reclaimReleaseArtifacts({
            repoRoot: progressiveRoot,
            artifactPath: NodePath.join(
              progressiveReleaseDir,
              "mac",
              "Solla-Code-0.1.1014-arm64.zip",
            ),
            settingsPath: NodePath.join(fakeHome, "userdata", "settings.json"),
            env: { ...process.env, T3CODE_HOME: fakeHome },
            ...(keepReleases !== undefined ? { keepReleases } : {}),
            execMaintenance: runRealMaintenance,
            logStdout: () => {},
            logStderr: () => {},
          });
          simulatedFreeBytes += result.reclaimedBytes;
          return result;
        },
      });
      // Tier 5 found 0 eligible (nextTighterKeepReleases=4), escalated to tier 2, pruned 3 installers (3072 B), and stopped before tier 1.
      expect(spawnedTiers).toEqual([5, 2]);
      expect(e2eProgressiveResult.reclaimedBytes).toBe(3072);
      expect(
        NodeFS.existsSync(NodePath.join(progressiveWinDir, "Solla-Code-0.1.991-x64.exe")),
      ).toBe(false);
      expect(
        NodeFS.existsSync(NodePath.join(progressiveWinDir, "Solla-Code-0.1.1012-x64.exe")),
      ).toBe(true);

      // Now only 2 aged versions (1012, 1014) remain: tier 5 reports nextTighterKeepReleases=1,
      // so assertSufficientReleaseDiskHeadroom skips tier 2 completely and jumps straight to tier 1!
      let simulatedTwoVersionFreeBytes = fiveGiB - 512;
      const twoVersionTiers: Array<number | undefined> = [];
      const e2eTwoVersionResult = await assertSufficientReleaseDiskHeadroom({
        targets: [{ label: "repository", path: progressiveRoot }],
        minBytes: fiveGiB,
        readAvailableBytes: async () => simulatedTwoVersionFreeBytes,
        reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
        reclaimSpace: async (keepReleases) => {
          twoVersionTiers.push(keepReleases);
          const result = await reclaimReleaseArtifacts({
            repoRoot: progressiveRoot,
            artifactPath: NodePath.join(
              progressiveReleaseDir,
              "mac",
              "Solla-Code-0.1.1014-arm64.zip",
            ),
            settingsPath: NodePath.join(fakeHome, "userdata", "settings.json"),
            env: { ...process.env, T3CODE_HOME: fakeHome },
            ...(keepReleases !== undefined ? { keepReleases } : {}),
            execMaintenance: runRealMaintenance,
            logStdout: () => {},
            logStderr: () => {},
          });
          simulatedTwoVersionFreeBytes += result.reclaimedBytes;
          return result;
        },
      });
      expect(twoVersionTiers).toEqual([5, 1]);
      expect(e2eTwoVersionResult.reclaimedBytes).toBe(1024);
      expect(
        NodeFS.existsSync(NodePath.join(progressiveWinDir, "Solla-Code-0.1.1012-x64.exe")),
      ).toBe(false);
      expect(
        NodeFS.existsSync(NodePath.join(progressiveWinDir, "Solla-Code-0.1.1014-x64.exe")),
      ).toBe(true);

      // End-to-end short-circuit when automaticStorageCleanupEnabled=false: spawns CLI only ONCE, not 3 times.
      const disabledSettingsPath = NodePath.join(e2eRoot, "disabled-settings.json");
      NodeFS.writeFileSync(disabledSettingsPath, '{"automaticStorageCleanupEnabled":false}');
      const disabledTiers: Array<number | undefined> = [];
      await expect(
        assertSufficientReleaseDiskHeadroom({
          targets: [{ label: "repository", path: progressiveRoot }],
          minBytes: fiveGiB,
          readAvailableBytes: async () => fiveGiB - 2048,
          reclaimKeepReleasesTiers: LOW_DISK_KEEP_RELEASES_TIERS,
          reclaimSpace: async (keepReleases) => {
            disabledTiers.push(keepReleases);
            return reclaimReleaseArtifacts({
              repoRoot: progressiveRoot,
              artifactPath: NodePath.join(
                progressiveReleaseDir,
                "mac",
                "Solla-Code-0.1.1014-arm64.zip",
              ),
              settingsPath: disabledSettingsPath,
              env: { ...process.env, T3CODE_HOME: fakeHome },
              ...(keepReleases !== undefined ? { keepReleases } : {}),
              execMaintenance: runRealMaintenance,
              logStdout: () => {},
              logStderr: () => {},
            });
          },
        }),
      ).rejects.toThrow(
        /Automatic release retention \(tiers \[5, 2, 1\]; attempted \[5\]; reclaimed 0\.00 GiB; status: disabled\)/,
      );
      expect(disabledTiers).toEqual([5]);

      // Async EACCES error must exit non-zero (code 1) so programmatic callers observe the failure.
      NodeFS.chmodSync(winDir, 0o000);
      try {
        const failedResult = NodeChildProcess.spawnSync(
          process.execPath,
          [maintenanceScript, "--release-root", releaseDir],
          { env: { ...process.env, T3CODE_HOME: fakeHome }, encoding: "utf8" },
        );
        expect(failedResult.status).toBe(1);
        expect(failedResult.stderr).toContain("Release cleanup skipped:");
      } finally {
        NodeFS.chmodSync(winDir, 0o755);
      }
    } finally {
      NodeFS.rmSync(e2eRoot, { recursive: true, force: true });
    }
  });

  it("runs the real storage-maintenance.ts CLI housekeeping after the artifact pass without changing its report", () => {
    const e2eRoot = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-maint-housekeeping-")),
    );
    try {
      const repoRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));
      const maintenanceScript = NodePath.join(
        repoRoot,
        "apps",
        "desktop",
        "src",
        "storage-maintenance.ts",
      );
      const releaseDir = NodePath.join(e2eRoot, "release");
      const fakeHome = NodePath.join(e2eRoot, "solla-home");
      NodeFS.mkdirSync(NodePath.join(e2eRoot, "apps", "desktop"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(releaseDir, "mac"), { recursive: true });
      NodeFS.mkdirSync(fakeHome, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(e2eRoot, "apps", "desktop", "package.json"),
        '{"name":"@t3tools/desktop"}',
      );
      const aged = (path: string, contents: string) => {
        NodeFS.writeFileSync(path, contents);
        NodeFS.utimesSync(path, 0, 0);
      };
      const leaked = NodePath.join(releaseDir, ".windows-release-Ab12Cd");
      NodeFS.mkdirSync(leaked);
      aged(NodePath.join(leaked, "windows-payload.json"), "{}");
      NodeFS.utimesSync(leaked, 0, 0);
      const oldLog = NodePath.join(releaseDir, "vibe-0a1b2c3d-build.log");
      aged(oldLog, "old build");
      const installerLog = NodePath.join(releaseDir, "desktop-release-install.log");
      aged(installerLog, "installer");

      const run = NodeChildProcess.spawnSync(
        process.execPath,
        [
          maintenanceScript,
          "--artifact",
          NodePath.join(releaseDir, "mac", "Solla-Code-0.1.1013-arm64.zip"),
        ],
        { env: { ...process.env, T3CODE_HOME: fakeHome }, encoding: "utf8" },
      );

      expect(run.status).toBe(0);
      expect(parseStorageMaintenanceOutput(run.stdout)).toEqual({
        removedCount: 0,
        reclaimedBytes: 0,
        status: "no_eligible_artifacts",
        canTightenRetention: false,
        nextTighterKeepReleases: null,
      });
      const housekeeping = run.stdout
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line) as { readonly event?: unknown })
        .find((entry) => entry.event === "release housekeeping");
      expect(housekeeping).toEqual({
        event: "release housekeeping",
        status: "cleaned",
        removed: [
          { kind: "scratch", path: leaked, bytes: 2 },
          { kind: "log", path: oldLog, bytes: "old build".length },
        ],
        keptScratch: [],
      });
      expect(NodeFS.existsSync(leaked)).toBe(false);
      expect(NodeFS.existsSync(oldLog)).toBe(false);
      expect(NodeFS.readFileSync(installerLog, "utf8")).toBe("installer");
    } finally {
      NodeFS.rmSync(e2eRoot, { recursive: true, force: true });
    }
  });

  it("defaults local macOS release installs to direct .app packaging and prunes stale local .app bundles", () => {
    expect(resolveLocalMacReleaseFormat(undefined)).toBe("app");
    expect(resolveLocalMacReleaseFormat("")).toBe("app");
    expect(resolveLocalMacReleaseFormat("app")).toBe("app");
    expect(resolveLocalMacReleaseFormat("dir")).toBe("app");
    expect(resolveLocalMacReleaseFormat("zip")).toBe("zip");
    expect(() => resolveLocalMacReleaseFormat("dmg")).toThrow(/release format is invalid/);

    expect(
      resolveReleaseArtifactPath({
        repoRoot: "/repo",
        version: "0.1.177",
        architecture: "arm64",
        format: "app",
      }),
    ).toBe("/repo/release/mac/Solla-Code-0.1.177-arm64.app");

    expect(
      buildMacArtifactArgs({
        artifactBuildScript: "/repo/scripts/build-desktop-artifact.ts",
        architecture: "arm64",
        format: "app",
        outputDirectory: "/repo/release/mac",
        skipBuild: true,
      }),
    ).toEqual([
      "/repo/scripts/build-desktop-artifact.ts",
      "--platform",
      "mac",
      "--target",
      "dir",
      "--arch",
      "arm64",
      "--output-dir",
      "/repo/release/mac",
      "--skip-build",
    ]);

    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-local-mac-apps-"));
    try {
      const oldArm = NodePath.join(dir, "Solla-Code-0.1.100-arm64.app");
      const keepArm = NodePath.join(dir, "Solla-Code-0.1.101-arm64.app");
      const otherArch = NodePath.join(dir, "Solla-Code-0.1.100-x64.app");
      const zipArchive = NodePath.join(dir, "Solla-Code-0.1.100-arm64.zip");
      NodeFS.mkdirSync(oldArm);
      NodeFS.mkdirSync(keepArm);
      NodeFS.mkdirSync(otherArch);
      NodeFS.writeFileSync(zipArchive, "zip");

      const removed = pruneStaleLocalMacAppBundles({
        outputDirectory: dir,
        architecture: "arm64",
        preservePath: keepArm,
      });
      expect(removed).toEqual([NodePath.resolve(oldArm)]);
      expect(NodeFS.existsSync(oldArm)).toBe(false);
      expect(NodeFS.existsSync(keepArm)).toBe(true);
      expect(NodeFS.existsSync(otherArch)).toBe(true);
      expect(NodeFS.existsSync(zipArchive)).toBe(true);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates pinned deploy commit SHAs, required ancestors, and worktree parent defaults", () => {
    expect(resolvePinnedDeployCommit(undefined)).toBeUndefined();
    expect(resolvePinnedDeployCommit("   ")).toBeUndefined();
    expect(resolvePinnedDeployCommit("  AbCdEf1234567890  ")).toBe("abcdef1234567890");
    for (const invalid of ["main", "HEAD", "refs/heads/main", "abc123", "zzzzzzz", "deadbeef;rm"]) {
      expect(() => resolvePinnedDeployCommit(invalid)).toThrow(/pinned deploy commit.*invalid/i);
    }

    expect(resolveRequiredAncestorCommits(undefined)).toEqual([]);
    expect(resolveRequiredAncestorCommits("   ")).toEqual([]);
    expect(resolveRequiredAncestorCommits("AbCdEf1, 0123456789abcdef\nabcdef1")).toEqual([
      "abcdef1",
      "0123456789abcdef",
    ]);
    expect(() => resolveRequiredAncestorCommits("abcdef1, main")).toThrow(
      /required ancestor commit.*invalid/i,
    );

    expect(resolvePinnedWorktreeParentDir(undefined, "darwin", "/var/folders/x/T")).toBe("/tmp");
    expect(resolvePinnedWorktreeParentDir(undefined, "linux", "/tmp/custom")).toBe("/tmp/custom");
    expect(resolvePinnedWorktreeParentDir("/custom/wt-parent", "darwin", "/var/tmp")).toBe(
      NodePath.resolve("/custom/wt-parent"),
    );
  });

  it("prepares and cleans up a detached worktree for a pinned commit even when main has advanced and workspace is dirty", async () => {
    const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-pinned-deploy-"));
    const repoRoot = NodePath.join(tempRoot, "repo");
    const worktreeParentDir = NodePath.join(tempRoot, "wt");
    const runGit = (cwd: string, args: ReadonlyArray<string>) => {
      const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
      expect(result.status, `${args.join(" ")}: ${result.stderr}`).toBe(0);
      return result.stdout.trim();
    };
    const writeManifests = (version: string) => {
      for (const rel of [
        "apps/server/package.json",
        "apps/desktop/package.json",
        "apps/web/package.json",
        "packages/contracts/package.json",
      ]) {
        const full = NodePath.join(repoRoot, rel);
        NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
        NodeFS.writeFileSync(full, `${JSON.stringify({ name: rel, version }, null, 2)}\n`);
      }
    };

    try {
      NodeFS.mkdirSync(repoRoot, { recursive: true });
      runGit(repoRoot, ["init", "-b", "main"]);
      runGit(repoRoot, ["config", "user.name", "Test User"]);
      runGit(repoRoot, ["config", "user.email", "test@example.com"]);
      NodeFS.writeFileSync(NodePath.join(repoRoot, ".gitignore"), ".env\n.env.local\nrelease/\n");
      writeManifests("0.1.100");
      const installerFile = NodePath.join(
        repoRoot,
        "apps/desktop/resources/app-update/install-solla-code-update.sh",
      );
      NodeFS.mkdirSync(NodePath.dirname(installerFile), { recursive: true });
      NodeFS.writeFileSync(installerFile, "#!/bin/zsh\necho pinned-v1\n");
      runGit(repoRoot, ["add", "."]);
      runGit(repoRoot, ["commit", "-m", "release 0.1.100"]);
      const commit1 = runGit(repoRoot, ["rev-parse", "HEAD"]);

      // Advance main to a newer commit and leave dirty local edits + ignored .env in workspaceRoot.
      writeManifests("0.1.101");
      NodeFS.writeFileSync(installerFile, "#!/bin/zsh\necho newer-v2\n");
      runGit(repoRoot, ["add", "."]);
      runGit(repoRoot, ["commit", "-m", "release 0.1.101"]);
      const commit2 = runGit(repoRoot, ["rev-parse", "HEAD"]);

      NodeFS.writeFileSync(NodePath.join(repoRoot, "LOCAL_UNCOMMITTED.txt"), "keep me\n");
      NodeFS.writeFileSync(
        NodePath.join(repoRoot, ".env"),
        "T3CODE_RELAY_URL=https://relay.example\n",
      );

      // Read-only preflight resolves commit 1, checks ancestors, installer, and manifests without touching workspaceRoot.
      expect(resolveCommitObjectId({ repoRoot, commit: commit1.slice(0, 12) })).toBe(commit1);
      expect(() => resolveCommitObjectId({ repoRoot, commit: "deadbeefdeadbeef" })).toThrow(
        /Could not resolve pinned deploy commit/,
      );

      expect(() =>
        assertCommitContainsAncestors({
          repoRoot,
          targetCommit: commit1,
          requiredAncestors: [commit1],
        }),
      ).not.toThrow();
      expect(() =>
        assertCommitContainsAncestors({
          repoRoot,
          targetCommit: commit2,
          requiredAncestors: [commit1],
        }),
      ).not.toThrow();
      expect(() =>
        assertCommitContainsAncestors({
          repoRoot,
          targetCommit: commit1,
          requiredAncestors: [commit2],
        }),
      ).toThrow(/does not contain required landed commit/);

      expect(() => assertCommitHasInstaller({ repoRoot, commit: commit1 })).not.toThrow();
      expect(readReleaseManifestVersionsFromCommit({ repoRoot, commit: commit1 })).toEqual({
        serverVersion: "0.1.100",
        desktopVersion: "0.1.100",
        webVersion: "0.1.100",
        contractsVersion: "0.1.100",
      });

      // Prepare detached worktree at commit1 despite workspaceRoot being on commit2 with dirty files.
      let installedWorktreeDir: string | undefined;
      const prepared = await preparePinnedReleaseWorktree({
        repoRoot,
        commit: commit1,
        worktreeParentDir,
        env: { ...process.env },
        requireCleanCheckout: true,
        installDependencies: async ({ worktreeDir }) => {
          installedWorktreeDir = worktreeDir;
        },
        logStdout: () => {},
      });

      let stagedInstallerPath: string;
      try {
        expect(installedWorktreeDir).toBe(prepared.worktreeDir);
        expect(runGit(prepared.worktreeDir, ["rev-parse", "HEAD"])).toBe(commit1);
        expect(runGit(prepared.worktreeDir, ["status", "--porcelain"])).toBe("");
        expect(
          JSON.parse(
            NodeFS.readFileSync(
              NodePath.join(prepared.worktreeDir, "apps/server/package.json"),
              "utf8",
            ),
          ).version,
        ).toBe("0.1.100");
        // Ignored .env was linked into the detached worktree.
        expect(NodeFS.readFileSync(NodePath.join(prepared.worktreeDir, ".env"), "utf8")).toContain(
          "T3CODE_RELAY_URL=https://relay.example",
        );
        // Workspace HEAD, branch, and uncommitted file are untouched.
        expect(runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
        expect(runGit(repoRoot, ["rev-parse", "HEAD"])).toBe(commit2);
        expect(NodeFS.readFileSync(NodePath.join(repoRoot, "LOCAL_UNCOMMITTED.txt"), "utf8")).toBe(
          "keep me\n",
        );

        // Stage commit1's installer script into repoRoot/release so it survives worktree teardown.
        stagedInstallerPath = stagePinnedInstallerScript({
          buildRoot: prepared.worktreeDir,
          repoRoot,
        });
        expect(NodeFS.readFileSync(stagedInstallerPath, "utf8")).toContain("pinned-v1");
        expect(NodeFS.statSync(stagedInstallerPath).mode & 0o111).not.toBe(0);
      } finally {
        prepared.cleanup();
      }

      // Detached worktree is removed and git worktree metadata is pruned, while staged installer remains.
      expect(NodeFS.existsSync(prepared.containerDir)).toBe(false);
      expect(NodeFS.existsSync(stagedInstallerPath)).toBe(true);
      expect(runGit(repoRoot, ["worktree", "list", "--porcelain"])).not.toContain(
        prepared.worktreeDir,
      );

      // Failed dependency installation cleans up the temporary worktree automatically.
      await expect(
        preparePinnedReleaseWorktree({
          repoRoot,
          commit: commit1,
          worktreeParentDir,
          env: { ...process.env },
          requireCleanCheckout: true,
          installDependencies: async () => {
            throw new Error("simulated install failure");
          },
          logStdout: () => {},
        }),
      ).rejects.toThrow("simulated install failure");
      expect(NodeFS.readdirSync(worktreeParentDir)).toEqual([]);
      // Calling cleanup a second time (e.g., before spawnDetached and again in finally) is idempotent.
      expect(() => prepared.cleanup()).not.toThrow();
    } finally {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("probes the nearest existing ancestor for non-existent T3CODE_DEPLOY_WORKTREE_PARENT without creating it and resolves relative desktop cache dirs against repoRoot", async () => {
    const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-wt-ancestor-"));
    try {
      const existingDir = NodePath.join(tempRoot, "existing");
      NodeFS.mkdirSync(existingDir, { recursive: true });
      expect(resolveExistingAncestorDir(existingDir)).toBe(NodePath.resolve(existingDir));

      const notYetCreated = NodePath.join(existingDir, "nested", "worktrees", "pinned");
      const probed = resolveExistingAncestorDir(notYetCreated);
      expect(probed).toBe(NodePath.resolve(existingDir));
      // Read-only preflight must not create the configured parent directory early.
      expect(NodeFS.existsSync(NodePath.join(existingDir, "nested"))).toBe(false);
      await expect(
        assertSufficientReleaseDiskHeadroom({
          targets: [{ label: "pinned worktree parent", path: probed }],
          minBytes: 0,
        }),
      ).resolves.toEqual({ reclaimedBytes: 0 });

      const blockingFile = NodePath.join(tempRoot, "not-a-dir");
      NodeFS.writeFileSync(blockingFile, "file");
      expect(() => resolveExistingAncestorDir(NodePath.join(blockingFile, "child"))).toThrow(
        /not a directory/,
      );

      expect(
        resolvePinnedDesktopCacheDir({ repoRoot: "/repo", configuredCacheDir: undefined }),
      ).toBe(NodePath.join("/repo", ".solla-cache", "desktop-build"));
      expect(resolvePinnedDesktopCacheDir({ repoRoot: "/repo", configuredCacheDir: "  " })).toBe(
        NodePath.join("/repo", ".solla-cache", "desktop-build"),
      );
      expect(
        resolvePinnedDesktopCacheDir({ repoRoot: "/repo", configuredCacheDir: ".custom-cache" }),
      ).toBe(NodePath.resolve("/repo", ".custom-cache"));
      expect(
        resolvePinnedDesktopCacheDir({ repoRoot: "/repo", configuredCacheDir: "/var/cache/solla" }),
      ).toBe("/var/cache/solla");

      // Verify buildAndInstallDesktopRelease cleans up the detached worktree before preflight & spawnDetached.
      const source = NodeFS.readFileSync(
        NodeURL.fileURLToPath(new URL("./build-install-desktop-release.ts", import.meta.url)),
        "utf8",
      );
      const cleanupIdx = source.indexOf("preparedWorktree?.cleanup();");
      const preflightIdx = source.indexOf('"--mode", "preflight"');
      const spawnIdx = source.indexOf("await spawnDetached(");
      expect(cleanupIdx).toBeGreaterThan(-1);
      expect(preflightIdx).toBeGreaterThan(cleanupIdx);
      expect(spawnIdx).toBeGreaterThan(preflightIdx);
    } finally {
      NodeFS.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

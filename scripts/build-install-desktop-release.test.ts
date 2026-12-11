// @effect-diagnostics nodeBuiltinImport:off - reads the checked-in t3.json action as a fixture.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_MIN_RELEASE_DISK_HEADROOM_BYTES,
  assertCleanReleaseCheckout,
  assertExpectedReleaseVersion,
  assertSufficientDiskHeadroom,
  assertSufficientReleaseDiskHeadroom,
  buildInstallerArgs,
  parseProcessTable,
  resolveConfiguredDesktopPid,
  resolveDesktopAppPath,
  resolveDesktopBackendPid,
  resolveDesktopHealthUrl,
  resolveDesktopRuntimePids,
  resolveMacBuildArch,
  resolveMinDiskHeadroomBytes,
  resolveReleaseArtifactPath,
  resolveRequireCleanCheckout,
  type DesktopReleaseContext,
} from "./build-install-desktop-release.ts";

describe("build-install-desktop-release", () => {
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
        return 2 * 1024 * 1024 * 1024;
      },
    });

    expect(reclaimCalls).toBe(1);
    expect(result.reclaimedBytes).toBe(2 * 1024 * 1024 * 1024);

    // Fails with the headroom error when another volume (/tmp) stays low or reclaimSpace throws.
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
      }),
    ).rejects.toThrow(/Insufficient free disk space at staging tmpdir \(\/tmp\)/);
  });

  it("enforces opt-in clean-checkout and expected release version guards", () => {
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
      assertExpectedReleaseVersion({ actualVersion: "0.1.1013", expectedVersion: undefined }),
    ).not.toThrow();
    expect(() =>
      assertExpectedReleaseVersion({ actualVersion: "0.1.1013", expectedVersion: "v0.1.1013" }),
    ).not.toThrow();
    expect(() =>
      assertExpectedReleaseVersion({ actualVersion: "0.1.1014", expectedVersion: "v0.1.1013" }),
    ).toThrow(/Release version mismatch: checkout version is 0\.1\.1014, expected 0\.1\.1013/);
  });
});

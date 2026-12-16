// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  RELEASE_LOG_KEEP_COUNT,
  RELEASE_SCRATCH_OWNER_FILE,
} from "@t3tools/shared/releaseRetentionPolicy";
import { cleanupReleaseHousekeeping, planReleaseLogCleanup } from "./releaseHousekeeping.ts";

const DAY_MS = 86_400_000;
const NOW = 100 * DAY_MS;
const AGED_S = 0;
const RECENT_S = (NOW - 60_000) / 1_000;
const roots: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => NodeFSP.rm(path, { recursive: true, force: true })),
  );
});

async function releaseFixture() {
  const repoRoot = await NodeFSP.realpath(
    await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-release-housekeeping-")),
  );
  roots.push(repoRoot);
  await NodeFSP.mkdir(NodePath.join(repoRoot, "apps", "desktop"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(repoRoot, "apps", "desktop", "package.json"), "{}");
  const releaseRoot = NodePath.join(repoRoot, "release");
  await NodeFSP.mkdir(releaseRoot);
  return { repoRoot, releaseRoot };
}

/** Creates a scratch folder whose files and folder all carry `mtimeS` (seconds). */
async function scratchDir(
  releaseRoot: string,
  name: string,
  files: Record<string, string>,
  mtimeS = AGED_S,
) {
  const directory = NodePath.join(releaseRoot, name);
  await NodeFSP.mkdir(directory);
  for (const [fileName, contents] of Object.entries(files)) {
    const path = NodePath.join(directory, fileName);
    await NodeFSP.writeFile(path, contents);
    await NodeFSP.utimes(path, mtimeS, mtimeS);
  }
  await NodeFSP.utimes(directory, mtimeS, mtimeS);
  return directory;
}

async function agedFile(path: string, mtimeS = AGED_S, contents = "log") {
  await NodeFSP.writeFile(path, contents);
  await NodeFSP.utimes(path, mtimeS, mtimeS);
}

const exists = (path: string) =>
  NodeFSP.lstat(path).then(
    () => true,
    () => false,
  );

const owner = (pid: number, startedAtMs: number) =>
  JSON.stringify({ pid, host: "Studio Mac", startedAt: new Date(startedAtMs).toISOString() });

const baseInput = (releaseRoot: string) => ({
  releaseRoot,
  nowMs: NOW,
  isEnabled: async () => true,
  openPaths: async () => new Set<string>(),
  isProcessAlive: () => false,
});

describe("release scratch folders", () => {
  it("sweeps stale leaked folders, including empty ones, and keeps a recent one", async () => {
    const { releaseRoot } = await releaseFixture();
    const empty = await scratchDir(releaseRoot, ".windows-release-Ab12Cd", {});
    const leaked = await scratchDir(releaseRoot, ".windows-release-Ef34Gh", {
      "pty.node": "binary",
      "windows-payload.json": "{}",
    });
    const recent = await scratchDir(releaseRoot, ".windows-release-Ij56Kl", {}, RECENT_S);

    const result = await cleanupReleaseHousekeeping(baseInput(releaseRoot));

    expect(result.status).toBe("cleaned");
    expect(result.removed).toEqual([
      { kind: "scratch", path: empty, bytes: 0 },
      { kind: "scratch", path: leaked, bytes: "binary".length + "{}".length },
    ]);
    expect(result.keptScratch).toEqual([{ path: recent, reason: "recent" }]);
    expect(await exists(empty)).toBe(false);
    expect(await exists(leaked)).toBe(false);
    expect(await exists(recent)).toBe(true);
  });

  it("ages a folder by its newest file, not by its own mtime", async () => {
    const { releaseRoot } = await releaseFixture();
    const directory = await scratchDir(releaseRoot, ".windows-release-Mn78Op", {
      "pty.node": "binary",
    });
    // Rewriting an existing file leaves the folder's own mtime aged.
    await NodeFSP.utimes(NodePath.join(directory, "pty.node"), RECENT_S, RECENT_S);
    expect((await NodeFSP.stat(directory)).mtimeMs).toBe(0);

    const result = await cleanupReleaseHousekeeping(baseInput(releaseRoot));

    expect(result.keptScratch).toEqual([{ path: directory, reason: "recent" }]);
    expect(await exists(directory)).toBe(true);
  });

  it("keeps a folder whose owning release is still running, within the live ceiling", async () => {
    const { releaseRoot } = await releaseFixture();
    const running = await scratchDir(releaseRoot, ".windows-release-Qr90St", {
      [RELEASE_SCRATCH_OWNER_FILE]: owner(4242, NOW - 2 * DAY_MS),
    });
    const ended = await scratchDir(releaseRoot, ".windows-release-Uv12Wx", {
      [RELEASE_SCRATCH_OWNER_FILE]: owner(5151, NOW - 2 * DAY_MS),
    });
    // A pid alive for longer than the ceiling is a reused pid, not the release.
    const reusedPid = await scratchDir(releaseRoot, ".windows-release-Yz34Ab", {
      [RELEASE_SCRATCH_OWNER_FILE]: owner(4242, NOW - 8 * DAY_MS),
    });
    const probed: Array<number> = [];

    const result = await cleanupReleaseHousekeeping({
      ...baseInput(releaseRoot),
      isProcessAlive: (pid) => {
        probed.push(pid);
        return pid === 4242;
      },
    });

    expect(probed).toEqual([4242, 5151]);
    expect(result.keptScratch).toEqual([{ path: running, reason: "owner_running" }]);
    expect(result.removed.map((entry) => entry.path)).toEqual([ended, reusedPid]);
    expect(await exists(running)).toBe(true);
  });

  it("falls back to age and open files when the owner stamp is missing or hostile", async () => {
    const { releaseRoot } = await releaseFixture();
    const malformed = await scratchDir(releaseRoot, ".windows-release-Cd56Ef", {
      [RELEASE_SCRATCH_OWNER_FILE]: "{not json",
    });
    const groupPid = await scratchDir(releaseRoot, ".windows-release-Gh78Ij", {
      [RELEASE_SCRATCH_OWNER_FILE]: owner(0, NOW - DAY_MS),
    });
    const oversized = await scratchDir(releaseRoot, ".windows-release-Kl90Mn", {
      [RELEASE_SCRATCH_OWNER_FILE]: `${owner(4242, NOW - DAY_MS)}${" ".repeat(5_000)}`,
    });
    const probed: Array<number> = [];

    const result = await cleanupReleaseHousekeeping({
      ...baseInput(releaseRoot),
      isProcessAlive: (pid) => {
        probed.push(pid);
        return true;
      },
    });

    expect(probed).toEqual([]);
    expect(result.removed.map((entry) => entry.path)).toEqual([malformed, groupPid, oversized]);
  });

  it("keeps folders with an open file, unexpected contents, or a link in their place", async () => {
    const { repoRoot, releaseRoot } = await releaseFixture();
    const openFolder = await scratchDir(releaseRoot, ".windows-release-Op12Qr", {
      "pty.node": "binary",
    });
    const nested = await scratchDir(releaseRoot, ".windows-release-St34Uv", {});
    await NodeFSP.mkdir(NodePath.join(nested, "child"));
    await NodeFSP.utimes(NodePath.join(nested, "child"), AGED_S, AGED_S);
    await NodeFSP.utimes(nested, AGED_S, AGED_S);
    const outside = NodePath.join(repoRoot, "outside");
    await NodeFSP.mkdir(outside);
    await agedFile(NodePath.join(outside, "keep.txt"));
    const linked = NodePath.join(releaseRoot, ".windows-release-Wx56Yz");
    await NodeFSP.symlink(outside, linked);
    const notOurs = await scratchDir(releaseRoot, ".windows-release-too-long", {});
    let queried: ReadonlyArray<string> = [];

    const result = await cleanupReleaseHousekeeping({
      ...baseInput(releaseRoot),
      openPaths: async (targetPaths) => {
        queried = targetPaths ?? [];
        return new Set([NodePath.join(openFolder, "pty.node")]);
      },
    });

    expect(queried).toEqual([openFolder, NodePath.join(openFolder, "pty.node")]);
    expect(result.removed).toEqual([]);
    expect(result.keptScratch).toEqual(
      expect.arrayContaining([
        { path: nested, reason: "unexpected_contents" },
        { path: linked, reason: "unexpected_contents" },
        { path: openFolder, reason: "open" },
      ]),
    );
    expect(await exists(NodePath.join(openFolder, "pty.node"))).toBe(true);
    expect(await exists(NodePath.join(nested, "child"))).toBe(true);
    expect(await exists(NodePath.join(outside, "keep.txt"))).toBe(true);
    expect(await exists(notOurs)).toBe(true);
  });

  it("keeps a folder that is itself open, such as a process's working directory", async () => {
    const { releaseRoot } = await releaseFixture();
    const cwdFolder = await scratchDir(releaseRoot, ".windows-release-Cw12Dx", {
      "pty.node": "binary",
    });

    const result = await cleanupReleaseHousekeeping({
      ...baseInput(releaseRoot),
      openPaths: async () => new Set([cwdFolder]),
    });

    expect(result.keptScratch).toEqual([{ path: cwdFolder, reason: "open" }]);
    expect(await exists(NodePath.join(cwdFolder, "pty.node"))).toBe(true);
  });

  it("keeps a folder whose contents change after inspection, deleting none of its files", async () => {
    const { releaseRoot } = await releaseFixture();
    const growing = await scratchDir(releaseRoot, ".windows-release-Gr34Ow", {
      "pty.node": "binary",
      "windows-payload.json": "{}",
    });
    const rewritten = await scratchDir(releaseRoot, ".windows-release-Rw56Xy", {
      "pty.node": "binary",
    });

    const result = await cleanupReleaseHousekeeping({
      ...baseInput(releaseRoot),
      openPaths: async () => {
        // A release starting to reuse the folders between inspection and removal.
        await NodeFSP.writeFile(NodePath.join(growing, "late.json"), "{}");
        await NodeFSP.writeFile(NodePath.join(rewritten, "pty.node"), "rebuilt binary");
        return new Set();
      },
    });

    expect(result.removed).toEqual([]);
    expect(result.keptScratch).toEqual([
      { path: growing, reason: "changed" },
      { path: rewritten, reason: "changed" },
    ]);
    expect((await NodeFSP.readdir(growing)).toSorted()).toEqual([
      "late.json",
      "pty.node",
      "windows-payload.json",
    ]);
    expect(await NodeFSP.readFile(NodePath.join(rewritten, "pty.node"), "utf8")).toBe(
      "rebuilt binary",
    );
  });

  it("stops removing as soon as cleanup is turned off mid-sweep", async () => {
    const { releaseRoot } = await releaseFixture();
    const first = await scratchDir(releaseRoot, ".windows-release-Aa11Bb", {});
    const second = await scratchDir(releaseRoot, ".windows-release-Cc22Dd", {});
    const log = NodePath.join(releaseRoot, "vibe-0a1b2c3d-build.log");
    await agedFile(log, (NOW - 40 * DAY_MS) / 1_000);
    // Enabled for the up-front check and the first removal, then switched off.
    let checks = 0;

    const result = await cleanupReleaseHousekeeping({
      ...baseInput(releaseRoot),
      isEnabled: async () => {
        checks += 1;
        return checks <= 2;
      },
    });

    expect(result.status).toBe("disabled");
    expect(result.removed.map((entry) => entry.path)).toEqual([first]);
    expect(await exists(second)).toBe(true);
    expect(await exists(log)).toBe(true);
  });

  it("deletes nothing when the open-file inventory is unavailable", async () => {
    const { releaseRoot } = await releaseFixture();
    const leaked = await scratchDir(releaseRoot, ".windows-release-Ab90Cd", {});
    const log = NodePath.join(releaseRoot, "vibe-0a1b2c3d-build.log");
    await agedFile(log);

    await expect(
      cleanupReleaseHousekeeping({
        ...baseInput(releaseRoot),
        openPaths: async () => {
          throw new Error("No open-file inventory available");
        },
      }),
    ).rejects.toThrow("No open-file inventory available");
    expect(await exists(leaked)).toBe(true);
    expect(await exists(log)).toBe(true);
  });

  it("does nothing when cleanup is disabled or the root is not a Solla release folder", async () => {
    const { repoRoot, releaseRoot } = await releaseFixture();
    const leaked = await scratchDir(releaseRoot, ".windows-release-Ef12Gh", {});

    const disabled = await cleanupReleaseHousekeeping({
      ...baseInput(releaseRoot),
      isEnabled: async () => false,
    });
    expect(disabled.status).toBe("disabled");

    const unverified = NodePath.join(repoRoot, "elsewhere", "release");
    await NodeFSP.mkdir(unverified, { recursive: true });
    await scratchDir(unverified, ".windows-release-Ij34Kl", {});
    const notSolla = await cleanupReleaseHousekeeping(baseInput(unverified));
    expect(notSolla.status).toBe("unverified_root");

    expect(await exists(leaked)).toBe(true);
    expect(await exists(NodePath.join(unverified, ".windows-release-Ij34Kl"))).toBe(true);
  });
});

describe("release deploy logs", () => {
  it("keeps the newest logs, ages out old ones, and never takes one under a day old", () => {
    const logs = Array.from({ length: RELEASE_LOG_KEEP_COUNT + 3 }, (_, index) => ({
      path: `/release/logs/run-${String(index).padStart(2, "0")}.log`,
      mtimeMs: NOW - (index + 2) * 60 * 60 * 1_000,
    }));
    logs.push({ path: "/release/logs/fresh.log", mtimeMs: NOW - 60_000 });
    logs.push({ path: "/release/logs/ancient.log", mtimeMs: NOW - 31 * DAY_MS });

    // Everything under a day old stays, however many there are.
    expect(planReleaseLogCleanup(logs, NOW).map((log) => log.path)).toEqual([
      "/release/logs/run-22.log",
      "/release/logs/ancient.log",
    ]);
  });

  it("bounds release/logs and legacy root logs, leaving installer logs and operator folders", async () => {
    const { releaseRoot } = await releaseFixture();
    const logsDir = NodePath.join(releaseRoot, "logs");
    await NodeFSP.mkdir(logsDir);
    const pooled: Array<string> = [];
    for (let index = 0; index < RELEASE_LOG_KEEP_COUNT + 2; index += 1) {
      const path = NodePath.join(logsDir, `vibe-run-${String(index).padStart(2, "0")}-build.log`);
      // Newest first: index 0 is a few days old, then each one a day older.
      await agedFile(path, (NOW - (3 + index) * DAY_MS) / 1_000);
      pooled.push(path);
    }
    const legacyOld = NodePath.join(releaseRoot, "vibe-0a1b2c3d-windows-retry.log");
    await agedFile(legacyOld, (NOW - 40 * DAY_MS) / 1_000);
    const legacyWindows = NodePath.join(releaseRoot, "windows-release-install-20990101.log");
    await agedFile(legacyWindows, (NOW - 45 * DAY_MS) / 1_000);
    const legacyMac = NodePath.join(releaseRoot, "mac-release-install-20990101-example.log");
    await agedFile(legacyMac, (NOW - 50 * DAY_MS) / 1_000);

    const protectedPaths = [
      NodePath.join(releaseRoot, "desktop-release-install.log"),
      NodePath.join(releaseRoot, "desktop-release-install-console.log"),
      NodePath.join(releaseRoot, "operator-notes.log"),
      NodePath.join(releaseRoot, "mac", "storage-check", "install.log"),
      NodePath.join(releaseRoot, "win", "some-hotfix", "windows-release-x.log"),
      NodePath.join(releaseRoot, "history-backup-2099-01-01", "vibe-0a1b2c3d-build.log"),
      NodePath.join(releaseRoot, "audits", "windows-release-audit.log"),
      NodePath.join(releaseRoot, "logs", "nested", "old.log"),
    ];
    for (const path of protectedPaths) {
      await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
      await agedFile(path);
    }
    const linkedLog = NodePath.join(logsDir, "linked.log");
    await NodeFSP.symlink(protectedPaths[0]!, linkedLog);

    const result = await cleanupReleaseHousekeeping(baseInput(releaseRoot));

    // The legacy logs are past 30 days; of the 22 pooled ones, ranks 20 and 21 fall outside the bound.
    const expectedRemoved = [
      ...pooled.slice(RELEASE_LOG_KEEP_COUNT),
      legacyOld,
      legacyWindows,
      legacyMac,
    ];
    expect(result.removed.map((entry) => entry.path).toSorted()).toEqual(
      expectedRemoved.toSorted(),
    );
    expect(result.removed.every((entry) => entry.kind === "log" && entry.bytes === 3)).toBe(true);
    for (const path of pooled.filter((path) => !expectedRemoved.includes(path))) {
      expect(await exists(path)).toBe(true);
    }
    for (const path of [...protectedPaths, linkedLog]) {
      expect(await exists(path)).toBe(true);
    }
  });

  it("keeps a log that is open", async () => {
    const { releaseRoot } = await releaseFixture();
    const log = NodePath.join(releaseRoot, "vibe-0a1b2c3d-build.log");
    await agedFile(log, (NOW - 40 * DAY_MS) / 1_000);

    const result = await cleanupReleaseHousekeeping({
      ...baseInput(releaseRoot),
      openPaths: async () => new Set([log]),
    });

    expect(result.status).toBe("nothing_to_clean");
    expect(await exists(log)).toBe(true);
  });
});

// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ReleaseCleanupOutcome } from "@t3tools/shared/releaseRetentionPolicy";
import {
  DEFAULT_KEEP_RELEASES,
  cleanupReleaseArtifacts,
  cleanupReleaseRoot,
  planReleaseCleanup,
} from "./releaseRetention.ts";
import { storageCleanupEnabled } from "./storageCleanupSettings.ts";

const NOW = 100 * 86_400_000;
const roots: Array<string> = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => NodeFSP.rm(path, { recursive: true, force: true })),
  );
});
const name = (patch: number, arch = "arm64", ext = "zip") =>
  `Solla-Code-0.1.${patch}-${arch}.${ext}`;
const file = (patch: number, arch = "arm64", ext = "zip") => ({
  name: name(patch, arch, ext),
  bytes: 4,
  modifiedAtMs: 0,
});

it("keeps five versions per architecture/format and the installed older version", () => {
  const files = [1, 2, 3, 4, 5, 6, 7].flatMap((patch) => [
    file(patch),
    file(patch, "x64"),
    file(patch, "arm64", "dmg"),
  ]);
  expect(planReleaseCleanup(files, name(1), NOW).map((x) => x.name)).toEqual([
    name(2),
    name(2, "x64"),
    name(1, "x64"),
    name(2, "arm64", "dmg"),
    name(1, "arm64", "dmg"),
  ]);
});

it("keeps recent, unknown and prerelease files", () => {
  const files = [1, 2, 3, 4, 5, 6].map((patch) => file(patch));
  files[0]!.modifiedAtMs = NOW;
  files.push(
    { name: "my-source.zip", bytes: 4, modifiedAtMs: 0 },
    { name: "Solla-Code-0.1.1-beta-arm64.zip", bytes: 4, modifiedAtMs: 0 },
  );
  expect(planReleaseCleanup(files, name(6), NOW)).toEqual([]);
});

async function fixture() {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-release-retention-"));
  roots.push(root);
  for (const patch of [1, 2, 3, 4, 5, 6, 7]) {
    for (const suffix of ["", ".blockmap"]) {
      const path = NodePath.join(root, name(patch) + suffix);
      await NodeFSP.writeFile(path, "data");
      await NodeFSP.utimes(path, 0, 0);
    }
  }
  return root;
}

it("removes obsolete packages and companion blockmaps, preserving open files and other data", async () => {
  const root = await fixture();
  await NodeFSP.writeFile(NodePath.join(root, "project.zip"), "source");
  const removed = await cleanupReleaseArtifacts({
    artifactPath: NodePath.join(root, name(7)),
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => new Set([NodePath.join(root, name(2))]),
  });
  expect(removed.map((x) => NodePath.basename(x.path))).toEqual([name(1), `${name(1)}.blockmap`]);
  expect(await NodeFSP.readFile(NodePath.join(root, "project.zip"), "utf8")).toBe("source");
  expect(await NodeFSP.readFile(NodePath.join(root, name(2)), "utf8")).toBe("data");
});

it("cannot delete without a known open-file inventory or when disabled", async () => {
  const root = await fixture();
  const input = {
    artifactPath: NodePath.join(root, name(7)),
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async (): Promise<ReadonlySet<string>> => {
      throw new Error("unavailable");
    },
  };
  await expect(cleanupReleaseArtifacts(input)).rejects.toThrow("unavailable");
  expect(await NodeFSP.readFile(NodePath.join(root, name(1)), "utf8")).toBe("data");
  expect(await cleanupReleaseArtifacts({ ...input, isEnabled: async () => false })).toEqual([]);
});

it("skips a file modified after it was selected", async () => {
  const root = await fixture();
  const removed = await cleanupReleaseArtifacts({
    artifactPath: NodePath.join(root, name(7)),
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => {
      await NodeFSP.writeFile(NodePath.join(root, name(1)), "new download");
      await NodeFSP.writeFile(NodePath.join(root, name(2)), "new download");
      return new Set();
    },
  });
  expect(removed).toEqual([]);
});

it("reads the disable switch and fails closed for malformed settings", async () => {
  const root = await fixture();
  const settings = NodePath.join(root, "settings.json");
  expect(await storageCleanupEnabled(settings)).toBe(true);
  for (const [document, enabled] of [
    ["{}", true],
    ['{"automaticStorageCleanupEnabled":false}', false],
    ['{"automaticStorageCleanupEnabled":"false"}', false],
    ["broken", false],
  ] as const) {
    await NodeFSP.writeFile(settings, document);
    expect(await storageCleanupEnabled(settings)).toBe(enabled);
  }
});

async function markSollaRepoRoot(repoRoot: string) {
  const desktopDir = NodePath.join(repoRoot, "apps", "desktop");
  await NodeFSP.mkdir(desktopDir, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(desktopDir, "package.json"), '{"name":"@t3tools/desktop"}');
}

it("prunes sibling platform directories, root release/ packages, and stale subdirectories symmetrically", async () => {
  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-multi-"),
  );
  roots.push(tmpRoot);
  await markSollaRepoRoot(tmpRoot);
  const releaseRoot = NodePath.join(tmpRoot, "release");
  const macDir = NodePath.join(releaseRoot, "mac");
  const winDir = NodePath.join(releaseRoot, "win");
  const oldSubdir = NodePath.join(macDir, "0.1.981");
  const hotfixSubdir = NodePath.join(macDir, "hotfix");
  await NodeFSP.mkdir(oldSubdir, { recursive: true });
  await NodeFSP.mkdir(hotfixSubdir, { recursive: true });
  await NodeFSP.mkdir(winDir, { recursive: true });

  const writeAged = async (filePath: string, content = "data") => {
    await NodeFSP.writeFile(filePath, content);
    await NodeFSP.utimes(filePath, 0, 0);
  };

  // 4 top-level mac zips + 2 nested mac zips = 6 distinct versions; oldest nested (981) should be pruned.
  for (const patch of [1011, 1012, 1013, 1014]) {
    await writeAged(NodePath.join(macDir, name(patch)));
    await writeAged(NodePath.join(macDir, `${name(patch)}.blockmap`));
  }
  await writeAged(NodePath.join(oldSubdir, name(981)));
  await writeAged(NodePath.join(oldSubdir, `${name(981)}.blockmap`));
  await writeAged(NodePath.join(oldSubdir, "install.log"), "keep log");
  await writeAged(NodePath.join(hotfixSubdir, name(1010)));

  // 6 win installers in sibling release/win/; oldest (957) should be pruned.
  for (const patch of [957, 967, 980, 991, 1012, 1014]) {
    await writeAged(NodePath.join(winDir, name(patch, "x64", "exe")));
  }
  await writeAged(NodePath.join(winDir, "builder-debug.yml"), "keep yaml");

  // 6 root-level dmg packages in release/; oldest (900) should be pruned too.
  for (const patch of [900, 901, 902, 903, 904, 905]) {
    await writeAged(NodePath.join(releaseRoot, name(patch, "arm64", "dmg")));
  }

  let openPathCalls = 0;
  const removed = await cleanupReleaseArtifacts({
    artifactPath: NodePath.join(macDir, name(1014)),
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => {
      openPathCalls += 1;
      return new Set();
    },
  });

  // One batched scoped open-file inventory covers all obsolete candidates.
  expect(openPathCalls).toBe(1);
  expect(removed.map((entry) => NodePath.basename(entry.path)).toSorted()).toEqual(
    [
      name(900, "arm64", "dmg"),
      name(981),
      `${name(981)}.blockmap`,
      name(957, "x64", "exe"),
    ].toSorted(),
  );
  // Logs, builder-debug.yml, and top-5 newest artifacts per platform/format remain intact.
  expect(await NodeFSP.readFile(NodePath.join(oldSubdir, "install.log"), "utf8")).toBe("keep log");
  expect(await NodeFSP.readFile(NodePath.join(winDir, "builder-debug.yml"), "utf8")).toBe(
    "keep yaml",
  );
  expect(await NodeFSP.readFile(NodePath.join(hotfixSubdir, name(1010)), "utf8")).toBe("data");
  expect(await NodeFSP.readFile(NodePath.join(winDir, name(967, "x64", "exe")), "utf8")).toBe(
    "data",
  );
  expect(
    await NodeFSP.readFile(NodePath.join(releaseRoot, name(901, "arm64", "dmg")), "utf8"),
  ).toBe("data");
});

it("resolves sibling platform roots even when installing from a nested release/mac subdirectory or release/ root", async () => {
  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-nested-"),
  );
  roots.push(tmpRoot);
  await markSollaRepoRoot(tmpRoot);
  const releaseRoot = NodePath.join(tmpRoot, "release");
  const macDir = NodePath.join(releaseRoot, "mac");
  const hotfixSubdir = NodePath.join(macDir, "hotfix");
  const winDir = NodePath.join(releaseRoot, "win");
  await NodeFSP.mkdir(hotfixSubdir, { recursive: true });
  await NodeFSP.mkdir(winDir, { recursive: true });

  const writeAged = async (filePath: string) => {
    await NodeFSP.writeFile(filePath, "data");
    await NodeFSP.utimes(filePath, 0, 0);
  };

  // Installed artifact is older than top 5 and lives inside a nested hotfix subdir; must be preserved.
  const installedArtifact = NodePath.join(hotfixSubdir, name(900));
  await writeAged(installedArtifact);
  for (const patch of [1001, 1002, 1003, 1004, 1005, 1006]) {
    await writeAged(NodePath.join(macDir, name(patch)));
  }
  for (const patch of [950, 960, 970, 980, 990, 1000]) {
    await writeAged(NodePath.join(winDir, name(patch, "x64", "exe")));
  }

  const removed = await cleanupReleaseArtifacts({
    artifactPath: installedArtifact,
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
  });

  expect(removed.map((entry) => NodePath.basename(entry.path)).toSorted()).toEqual(
    [name(1001), name(950, "x64", "exe")].toSorted(),
  );
  expect(await NodeFSP.readFile(installedArtifact, "utf8")).toBe("data");

  // Also verify symmetric cleanup when installing directly from release/<artifact>.
  const rootDmg = NodePath.join(releaseRoot, name(1006, "arm64", "dmg"));
  await writeAged(rootDmg);
  await writeAged(NodePath.join(hotfixSubdir, name(899)));
  const removedFromRoot = await cleanupReleaseArtifacts({
    artifactPath: rootDmg,
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
  });
  expect(removedFromRoot.map((entry) => NodePath.basename(entry.path)).toSorted()).toEqual(
    [name(899), name(900)].toSorted(),
  );
});

it("keeps five distinct versions when duplicate copies exist across subdirectories", async () => {
  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-dupes-"),
  );
  roots.push(tmpRoot);
  await markSollaRepoRoot(tmpRoot);
  const releaseRoot = NodePath.join(tmpRoot, "release");
  const macDir = NodePath.join(releaseRoot, "mac");
  const hotfixSubdir = NodePath.join(macDir, "hotfix");
  await NodeFSP.mkdir(hotfixSubdir, { recursive: true });

  const writeAged = async (filePath: string) => {
    await NodeFSP.writeFile(filePath, "data");
    await NodeFSP.utimes(filePath, 0, 0);
  };

  // 5 distinct top-level versions (1010..1014) plus duplicate copies of 1014 and 1013 in hotfix/.
  for (const patch of [1010, 1011, 1012, 1013, 1014]) {
    await writeAged(NodePath.join(macDir, name(patch)));
  }
  const dupe1014 = NodePath.join(hotfixSubdir, name(1014));
  const dupe1013 = NodePath.join(hotfixSubdir, name(1013));
  await writeAged(dupe1014);
  await writeAged(dupe1013);

  const removed = await cleanupReleaseArtifacts({
    artifactPath: NodePath.join(macDir, name(1014)),
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
  });

  // Only the nested duplicate copies are pruned; all 5 distinct top-level versions survive.
  expect(removed.map((entry) => entry.path).toSorted()).toEqual(
    [
      await NodeFSP.realpath(hotfixSubdir).then((dir) => NodePath.join(dir, name(1013))),
      await NodeFSP.realpath(hotfixSubdir).then((dir) => NodePath.join(dir, name(1014))),
    ].toSorted(),
  );
  for (const patch of [1010, 1011, 1012, 1013, 1014]) {
    expect(await NodeFSP.readFile(NodePath.join(macDir, name(patch)), "utf8")).toBe("data");
  }
});

it("stays confined to artifactDir when release/ lacks repo markers or parent is unanchored", async () => {
  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-unanchored-"),
  );
  roots.push(tmpRoot);
  // Even a personal archive named Downloads/release/mac without repo markers must stay confined.
  const archiveReleaseDir = NodePath.join(tmpRoot, "Downloads", "release");
  const macDir = NodePath.join(archiveReleaseDir, "mac");
  const macArchiveDir = NodePath.join(macDir, "archive");
  const winDir = NodePath.join(archiveReleaseDir, "win");
  await NodeFSP.mkdir(macArchiveDir, { recursive: true });
  await NodeFSP.mkdir(winDir, { recursive: true });

  const writeAged = async (filePath: string) => {
    await NodeFSP.writeFile(filePath, "data");
    await NodeFSP.utimes(filePath, 0, 0);
  };

  for (const patch of [1001, 1002, 1003, 1004, 1005, 1006]) {
    await writeAged(NodePath.join(macDir, name(patch)));
  }
  await writeAged(NodePath.join(macArchiveDir, name(900)));
  for (const patch of [950, 960, 970, 980, 990, 1000]) {
    await writeAged(NodePath.join(winDir, name(patch, "x64", "exe")));
  }

  const removed = await cleanupReleaseArtifacts({
    artifactPath: NodePath.join(macDir, name(1006)),
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
  });

  // Only the obsolete artifact directly inside Downloads/release/mac is pruned; win/ and mac/archive/ are untouched.
  expect(removed.map((entry) => NodePath.basename(entry.path))).toEqual([name(1001)]);
  expect(await NodeFSP.readFile(NodePath.join(macArchiveDir, name(900)), "utf8")).toBe("data");
  expect(await NodeFSP.readFile(NodePath.join(winDir, name(950, "x64", "exe")), "utf8")).toBe(
    "data",
  );
});

it("batches scoped openPaths, handles ENOENT races, rejects symlinked directories/roots, catches hardlinks, and guards blockmap TOCTOU", async () => {
  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-security-"),
  );
  roots.push(tmpRoot);
  await markSollaRepoRoot(tmpRoot);
  const releaseRoot = NodePath.join(tmpRoot, "release");
  const macDir = NodePath.join(releaseRoot, "mac");
  const externalDir = NodePath.join(tmpRoot, "external-keep");
  await NodeFSP.mkdir(macDir, { recursive: true });
  await NodeFSP.mkdir(externalDir, { recursive: true });

  const writeAged = async (filePath: string, content = "data") => {
    await NodeFSP.writeFile(filePath, content);
    await NodeFSP.utimes(filePath, 0, 0);
  };

  // Symlinked win/ and symlinked child dir under mac/ pointing outside release/ must never be traversed.
  await writeAged(NodePath.join(externalDir, name(900, "x64", "exe")));
  await writeAged(NodePath.join(externalDir, name(901)));
  await NodeFSP.symlink(externalDir, NodePath.join(releaseRoot, "win"));
  await NodeFSP.symlink(externalDir, NodePath.join(macDir, "linked-subdir"));

  // 8 mac zips (1..8) => candidates are 3, 2, 1.
  // - 3 has a companion blockmap that gets modified during openPaths (blockmap TOCTOU -> blockmap preserved).
  // - 2 has a differently-named hardlink reported as open in openPaths (no basename pre-filter -> 2 preserved).
  // - 1 disappears concurrently during openPaths (ENOENT race -> skipped cleanly).
  for (const patch of [1, 2, 3, 4, 5, 6, 7, 8]) {
    await writeAged(NodePath.join(macDir, name(patch)));
  }
  await writeAged(NodePath.join(macDir, `${name(3)}.blockmap`), "old-blockmap");
  const aliasHardlink = NodePath.join(tmpRoot, "renamed-open-copy.bin");
  await NodeFSP.link(NodePath.join(macDir, name(2)), aliasHardlink);

  const onRemovedEntries: Array<{ path: string; bytes: number }> = [];
  let receivedTargetPaths: ReadonlyArray<string> | undefined;
  const removed = await cleanupReleaseArtifacts({
    artifactPath: NodePath.join(macDir, name(8)),
    nowMs: NOW,
    isEnabled: async () => true,
    onRemoved: (entry) => onRemovedEntries.push(entry),
    openPaths: async (targetPaths) => {
      receivedTargetPaths = targetPaths;
      // Mutate 3's blockmap after pre-lstat (TOCTOU) and delete 1 concurrently (ENOENT race).
      await writeAged(NodePath.join(macDir, `${name(3)}.blockmap`), "mutated-blockmap");
      await NodeFSP.unlink(NodePath.join(macDir, name(1)));
      // Report differently-named hardlink for 2 as open.
      return new Set([aliasHardlink]);
    },
  });

  expect(receivedTargetPaths?.length).toBe(4); // 3 zips + 3's blockmap
  expect(removed.map((entry) => NodePath.basename(entry.path))).toEqual([name(3)]);
  expect(onRemovedEntries).toEqual(removed);
  expect(await NodeFSP.readFile(NodePath.join(macDir, `${name(3)}.blockmap`), "utf8")).toBe(
    "mutated-blockmap",
  );
  expect(await NodeFSP.readFile(NodePath.join(macDir, name(2)), "utf8")).toBe("data");
  expect(await NodeFSP.readFile(NodePath.join(externalDir, name(900, "x64", "exe")), "utf8")).toBe(
    "data",
  );
  expect(await NodeFSP.readFile(NodePath.join(externalDir, name(901)), "utf8")).toBe("data");

  // Symlinked <repo>/release passed to cleanupReleaseArtifacts must also be rejected (even if target has markers).
  const symlinkRepo = NodePath.join(tmpRoot, "symlink-repo");
  await markSollaRepoRoot(symlinkRepo);
  await NodeFSP.symlink(releaseRoot, NodePath.join(symlinkRepo, "release"));
  expect(
    await cleanupReleaseArtifacts({
      artifactPath: NodePath.join(symlinkRepo, "release", "mac", name(8)),
      nowMs: NOW,
      isEnabled: async () => true,
      openPaths: async () => new Set(),
    }),
  ).toEqual([]);
});

it("prunes stale release/win and root release/ artifacts via cleanupReleaseRoot even before release/mac exists", async () => {
  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-prebuild-"),
  );
  roots.push(tmpRoot);
  await markSollaRepoRoot(tmpRoot);
  const releaseRoot = NodePath.join(tmpRoot, "release");
  const winDir = NodePath.join(releaseRoot, "win");
  await NodeFSP.mkdir(winDir, { recursive: true });

  const writeAged = async (filePath: string) => {
    await NodeFSP.writeFile(filePath, "data");
    await NodeFSP.utimes(filePath, 0, 0);
  };

  for (const patch of [950, 960, 970, 980, 990, 1000]) {
    await writeAged(NodePath.join(winDir, name(patch, "x64", "exe")));
  }
  for (const patch of [900, 901, 902, 903, 904, 905]) {
    await writeAged(NodePath.join(releaseRoot, name(patch, "arm64", "dmg")));
  }

  const removed = await cleanupReleaseRoot({
    releaseRoot,
    preserveArtifactPath: NodePath.join(releaseRoot, "mac", name(1014)),
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
  });

  expect(removed.map((entry) => NodePath.basename(entry.path)).toSorted()).toEqual(
    [name(900, "arm64", "dmg"), name(950, "x64", "exe")].toSorted(),
  );
});

it("refuses symlinked release/ roots, unverified release/ roots, and wrong-type or symlinked markers", async () => {
  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-symlink-root-"),
  );
  roots.push(tmpRoot);

  const writeAged = async (filePath: string) => {
    await NodeFSP.writeFile(filePath, "data");
    await NodeFSP.utimes(filePath, 0, 0);
  };

  // Case 1: <repo>/release is a symlink pointing outside the repo — must be rejected!
  const repoDir = NodePath.join(tmpRoot, "repo");
  await markSollaRepoRoot(repoDir);
  const externalDir = NodePath.join(tmpRoot, "external-backups");
  const externalWinDir = NodePath.join(externalDir, "win");
  await NodeFSP.mkdir(externalWinDir, { recursive: true });
  for (const patch of [950, 960, 970, 980, 990, 1000]) {
    await writeAged(NodePath.join(externalWinDir, name(patch, "x64", "exe")));
  }
  await NodeFSP.symlink(externalDir, NodePath.join(repoDir, "release"));

  expect(
    await cleanupReleaseRoot({
      releaseRoot: NodePath.join(repoDir, "release"),
      nowMs: NOW,
      isEnabled: async () => true,
      openPaths: async () => new Set(),
    }),
  ).toEqual([]);
  expect(
    await NodeFSP.readFile(NodePath.join(externalWinDir, name(950, "x64", "exe")), "utf8"),
  ).toBe("data");

  // Case 2: Unverified release/ directory without markers must be refused by cleanupReleaseRoot.
  const unverifiedRelease = NodePath.join(tmpRoot, "random", "release");
  const unverifiedWin = NodePath.join(unverifiedRelease, "win");
  await NodeFSP.mkdir(unverifiedWin, { recursive: true });
  for (const patch of [950, 960, 970, 980, 990, 1000]) {
    await writeAged(NodePath.join(unverifiedWin, name(patch, "x64", "exe")));
  }
  expect(
    await cleanupReleaseRoot({
      releaseRoot: unverifiedRelease,
      nowMs: NOW,
      isEnabled: async () => true,
      openPaths: async () => new Set(),
    }),
  ).toEqual([]);
  expect(
    await NodeFSP.readFile(NodePath.join(unverifiedWin, name(950, "x64", "exe")), "utf8"),
  ).toBe("data");

  // Case 3: Wrong-type marker (.native-cache as a file) or symlinked desktop-release-install.log must NOT verify.
  await NodeFSP.writeFile(NodePath.join(unverifiedRelease, ".native-cache"), "not-a-dir");
  await NodeFSP.symlink(
    NodePath.join(tmpRoot, "missing-target"),
    NodePath.join(unverifiedRelease, "desktop-release-install.log"),
  );
  expect(
    await cleanupReleaseRoot({
      releaseRoot: unverifiedRelease,
      nowMs: NOW,
      isEnabled: async () => true,
      openPaths: async () => new Set(),
    }),
  ).toEqual([]);

  // Case 4: Real .native-cache directory marker and real desktop-release-install.log file marker verify properly.
  await NodeFSP.unlink(NodePath.join(unverifiedRelease, ".native-cache"));
  await NodeFSP.unlink(NodePath.join(unverifiedRelease, "desktop-release-install.log"));
  await NodeFSP.mkdir(NodePath.join(unverifiedRelease, ".native-cache"));
  const removedWithCache = await cleanupReleaseRoot({
    releaseRoot: unverifiedRelease,
    preserveArtifactPath: name(950, "x64", "exe"), // bare filename must preserve 950 without resolving to cwd
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
  });
  expect(removedWithCache).toEqual([]);
  expect(
    await NodeFSP.readFile(NodePath.join(unverifiedWin, name(950, "x64", "exe")), "utf8"),
  ).toBe("data");

  await NodeFSP.rm(NodePath.join(unverifiedRelease, ".native-cache"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(unverifiedRelease, "desktop-release-install.log"), "ok\n");
  const removedWithLog = await cleanupReleaseRoot({
    releaseRoot: unverifiedRelease,
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
  });
  expect(removedWithLog.map((entry) => NodePath.basename(entry.path))).toEqual([
    name(950, "x64", "exe"),
  ]);
});

it("propagates EACCES permission errors instead of swallowing them and fails closed on empty settingsPath", async () => {
  expect(await storageCleanupEnabled("")).toBe(false);
  expect(await storageCleanupEnabled("   ")).toBe(false);

  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-eacces-"),
  );
  roots.push(tmpRoot);
  await markSollaRepoRoot(tmpRoot);
  const releaseRoot = NodePath.join(tmpRoot, "release");
  const lockedWinDir = NodePath.join(releaseRoot, "win");
  await NodeFSP.mkdir(lockedWinDir, { recursive: true });
  await NodeFSP.chmod(lockedWinDir, 0o000);
  try {
    await expect(
      cleanupReleaseRoot({
        releaseRoot,
        nowMs: NOW,
        isEnabled: async () => true,
        openPaths: async () => new Set(),
      }),
    ).rejects.toMatchObject({ code: "EACCES" });
  } finally {
    await NodeFSP.chmod(lockedWinDir, 0o755);
  }
});

it("preserves installed artifact by basename when installedNameOrPath is path-qualified and entries omit path", () => {
  const macFiles = [1, 2, 3, 4, 5, 6, 7].map((patch) => file(patch));
  expect(
    planReleaseCleanup(macFiles, `/repo/release/mac/${name(1)}`, NOW).map((entry) => entry.name),
  ).toEqual([name(2)]);

  const winFiles = [1, 2, 3, 4, 5, 6, 7].map((patch) => file(patch, "x64", "exe"));
  expect(
    planReleaseCleanup(winFiles, `C:\\repo\\release\\win\\${name(1, "x64", "exe")}`, NOW).map(
      (entry) => entry.name,
    ),
  ).toEqual([name(2, "x64", "exe")]);
});

it("plans parameterized keepReleases while preserving age floor, installed artifacts, and failing closed on invalid counts", () => {
  expect(DEFAULT_KEEP_RELEASES).toBe(5);

  const files = [981, 984, 1012, 1013, 1014].map((patch) => file(patch));
  expect(planReleaseCleanup(files, name(1014), NOW)).toEqual([]);
  expect(planReleaseCleanup(files, name(1014), NOW, 2).map((entry) => entry.name)).toEqual([
    name(1012),
    name(984),
    name(981),
  ]);
  expect(planReleaseCleanup(files, name(1014), NOW, 1).map((entry) => entry.name)).toEqual([
    name(1013),
    name(1012),
    name(984),
    name(981),
  ]);

  // Preserves an older installed artifact and keeps <24h artifacts even at keepReleases=1.
  const withRecent = [
    file(981),
    { ...file(984), modifiedAtMs: NOW - 60_000 },
    file(1013),
    file(1014),
  ];
  expect(planReleaseCleanup(withRecent, name(981), NOW, 1).map((entry) => entry.name)).toEqual([
    name(1013),
  ]);

  for (const invalid of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    expect(() => planReleaseCleanup(files, name(1014), NOW, invalid)).toThrow(RangeError);
  }
});

it("validates keepReleases before isEnabled() and reports invalid_artifact, disabled, and unverified_root outcomes", async () => {
  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-outcomes-"),
  );
  roots.push(tmpRoot);
  await markSollaRepoRoot(tmpRoot);
  const releaseRoot = NodePath.join(tmpRoot, "release");
  const macDir = NodePath.join(releaseRoot, "mac");
  await NodeFSP.mkdir(macDir, { recursive: true });

  let enabledChecks = 0;
  const disabledCheck = async () => {
    enabledChecks += 1;
    return false;
  };
  await expect(
    cleanupReleaseRoot({
      releaseRoot,
      nowMs: NOW,
      keepReleases: 0,
      isEnabled: disabledCheck,
      openPaths: async () => new Set(),
    }),
  ).rejects.toThrow(RangeError);
  await expect(
    cleanupReleaseArtifacts({
      artifactPath: NodePath.join(macDir, name(1014)),
      nowMs: NOW,
      keepReleases: -2,
      isEnabled: disabledCheck,
      openPaths: async () => new Set(),
    }),
  ).rejects.toThrow(RangeError);
  expect(enabledChecks).toBe(0);

  const outcomes: Array<ReleaseCleanupOutcome> = [];
  await cleanupReleaseArtifacts({
    artifactPath: NodePath.join(macDir, "not-a-release.zip"),
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
    onOutcome: (outcome) => outcomes.push(outcome),
  });
  await cleanupReleaseRoot({
    releaseRoot,
    nowMs: NOW,
    keepReleases: 5,
    isEnabled: async () => false,
    openPaths: async () => new Set(),
    onOutcome: (outcome) => outcomes.push(outcome),
  });
  await cleanupReleaseRoot({
    releaseRoot: NodePath.join(tmpRoot, "unverified", "release"),
    nowMs: NOW,
    keepReleases: 5,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
    onOutcome: (outcome) => outcomes.push(outcome),
  });
  expect(outcomes).toEqual([
    { status: "invalid_artifact", canTightenRetention: false, nextTighterKeepReleases: null },
    { status: "disabled", canTightenRetention: false, nextTighterKeepReleases: null },
    { status: "unverified_root", canTightenRetention: false, nextTighterKeepReleases: null },
  ]);
});

it("prunes steady-state release roots across progressive keepReleases tiers and reports nextTighterKeepReleases", async () => {
  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-keep-"),
  );
  roots.push(tmpRoot);
  await markSollaRepoRoot(tmpRoot);
  const releaseRoot = NodePath.join(tmpRoot, "release");
  const macDir = NodePath.join(releaseRoot, "mac");
  const winDir = NodePath.join(releaseRoot, "win");
  await NodeFSP.mkdir(macDir, { recursive: true });
  await NodeFSP.mkdir(winDir, { recursive: true });

  const writeWithAge = async (filePath: string, mtimeSec: number) => {
    await NodeFSP.writeFile(filePath, "installer-payload");
    await NodeFSP.utimes(filePath, mtimeSec, mtimeSec);
  };
  for (const patch of [981, 984, 1012, 1013]) {
    await writeWithAge(NodePath.join(macDir, name(patch)), 0);
  }
  await writeWithAge(NodePath.join(macDir, name(1014)), Math.floor((NOW - 60_000) / 1000));
  for (const patch of [967, 980, 991, 1012]) {
    await writeWithAge(NodePath.join(winDir, name(patch, "x64", "exe")), 0);
  }
  await writeWithAge(
    NodePath.join(winDir, name(1014, "x64", "exe")),
    Math.floor((NOW - 60_000) / 1000),
  );

  const outcomes: Array<ReleaseCleanupOutcome> = [];
  const removedAt5 = await cleanupReleaseRoot({
    releaseRoot,
    preserveArtifactPath: NodePath.join(macDir, name(1014)),
    nowMs: NOW,
    keepReleases: 5,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
    onOutcome: (outcome) => outcomes.push(outcome),
  });
  expect(removedAt5).toEqual([]);
  expect(outcomes.at(-1)).toEqual({
    status: "no_eligible_artifacts",
    canTightenRetention: true,
    nextTighterKeepReleases: 4,
  });

  const removedAt2 = await cleanupReleaseRoot({
    releaseRoot,
    preserveArtifactPath: NodePath.join(macDir, name(1014)),
    nowMs: NOW,
    keepReleases: 2,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
    onOutcome: (outcome) => outcomes.push(outcome),
  });
  expect(removedAt2.map((entry) => NodePath.basename(entry.path)).toSorted()).toEqual(
    [
      name(981),
      name(984),
      name(1012),
      name(967, "x64", "exe"),
      name(980, "x64", "exe"),
      name(991, "x64", "exe"),
    ].toSorted(),
  );
  expect(outcomes.at(-1)).toEqual({
    status: "cleaned",
    canTightenRetention: true,
    nextTighterKeepReleases: 1,
  });

  const removedAt1 = await cleanupReleaseRoot({
    releaseRoot,
    preserveArtifactPath: NodePath.join(macDir, name(1014)),
    nowMs: NOW,
    keepReleases: 1,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
    onOutcome: (outcome) => outcomes.push(outcome),
  });
  expect(removedAt1.map((entry) => NodePath.basename(entry.path)).toSorted()).toEqual(
    [name(1013), name(1012, "x64", "exe")].toSorted(),
  );
  expect(outcomes.at(-1)).toEqual({
    status: "cleaned",
    canTightenRetention: false,
    nextTighterKeepReleases: null,
  });
});

it("honors custom keepReleases in cleanupReleaseArtifacts and reports disabledMidSweep after partial deletion", async () => {
  const tmpRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-artifact-keep-"),
  );
  roots.push(tmpRoot);
  const standaloneDir = NodePath.join(tmpRoot, "standalone-artifacts");
  await NodeFSP.mkdir(standaloneDir, { recursive: true });
  for (const patch of [990, 991, 992, 993, 994]) {
    const filePath = NodePath.join(standaloneDir, name(patch));
    await NodeFSP.writeFile(filePath, "installer-payload");
    await NodeFSP.utimes(filePath, 0, 0);
  }

  const artifactOutcomes: Array<ReleaseCleanupOutcome> = [];
  const removedArtifacts = await cleanupReleaseArtifacts({
    artifactPath: NodePath.join(standaloneDir, name(994)),
    nowMs: NOW,
    keepReleases: 2,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
    onOutcome: (outcome) => artifactOutcomes.push(outcome),
  });
  expect(removedArtifacts.map((entry) => NodePath.basename(entry.path)).toSorted()).toEqual(
    [name(990), name(991), name(992)].toSorted(),
  );
  expect(artifactOutcomes).toEqual([
    { status: "cleaned", canTightenRetention: true, nextTighterKeepReleases: 1 },
  ]);

  // Simulate automaticStorageCleanupEnabled flipping to false mid-sweep after removing the first candidate.
  const midSweepDir = NodePath.join(tmpRoot, "mid-sweep");
  await NodeFSP.mkdir(midSweepDir, { recursive: true });
  for (const patch of [990, 991, 992, 993]) {
    const filePath = NodePath.join(midSweepDir, name(patch));
    await NodeFSP.writeFile(filePath, "installer-payload");
    await NodeFSP.utimes(filePath, 0, 0);
  }
  let enabledCalls = 0;
  const midSweepOutcomes: Array<ReleaseCleanupOutcome> = [];
  const removedBeforeDisable = await cleanupReleaseArtifacts({
    artifactPath: NodePath.join(midSweepDir, name(993)),
    nowMs: NOW,
    keepReleases: 1,
    isEnabled: async () => {
      enabledCalls += 1;
      // 1 = initial guard, 2 = first candidate unlink, 3 = disable before second candidate.
      return enabledCalls <= 2;
    },
    openPaths: async () => new Set(),
    onOutcome: (outcome) => midSweepOutcomes.push(outcome),
  });
  expect(removedBeforeDisable).toHaveLength(1);
  expect(midSweepOutcomes).toEqual([
    { status: "disabled", canTightenRetention: false, nextTighterKeepReleases: null },
  ]);
});

describe("superseded hotfix artifacts one level below release/mac", () => {
  // The layout found on 2026-12-16: a hotfix zip in a named mac subfolder beside three newer
  // top-level zips. It survived because keep-5 counts it among four distinct versions, not
  // because retention skipped the subfolder.
  async function hotfixLayout(extraAgedPatches: ReadonlyArray<number> = []) {
    const tmpRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "solla-release-retention-hotfix-"),
    );
    roots.push(tmpRoot);
    await markSollaRepoRoot(tmpRoot);
    const releaseRoot = NodePath.join(await NodeFSP.realpath(tmpRoot), "release");
    const macDir = NodePath.join(releaseRoot, "mac");
    const hotfixDir = NodePath.join(macDir, "some-hotfix");
    await NodeFSP.mkdir(hotfixDir, { recursive: true });
    const writeAged = async (filePath: string, content = "data") => {
      await NodeFSP.writeFile(filePath, content);
      await NodeFSP.utimes(filePath, 0, 0);
    };
    for (const patch of [1012, 1014, 1015, ...extraAgedPatches]) {
      await writeAged(NodePath.join(macDir, name(patch)));
    }
    const hotfixZip = NodePath.join(hotfixDir, name(1013));
    await writeAged(hotfixZip);
    await writeAged(NodePath.join(hotfixDir, "install.log"), "keep log");
    await writeAged(NodePath.join(hotfixDir, "builder-debug.yml"), "keep yaml");
    return { releaseRoot, macDir, hotfixDir, hotfixZip };
  }

  const run = (releaseRoot: string, preserveArtifactPath: string, keepReleases?: number) =>
    cleanupReleaseRoot({
      releaseRoot,
      preserveArtifactPath,
      nowMs: NOW,
      ...(keepReleases !== undefined ? { keepReleases } : {}),
      isEnabled: async () => true,
      openPaths: async () => new Set(),
    });

  it("keeps the hotfix while it is among the newest five versions", async () => {
    const { releaseRoot, macDir, hotfixZip } = await hotfixLayout();
    expect(await run(releaseRoot, NodePath.join(macDir, name(1015)))).toEqual([]);
    expect(await NodeFSP.readFile(hotfixZip, "utf8")).toBe("data");
  });

  it("prunes the nested hotfix once it falls outside keep-N, leaving its folder and logs", async () => {
    const aged = await hotfixLayout([1016, 1017, 1018]);
    const removed = await run(aged.releaseRoot, NodePath.join(aged.macDir, name(1018)));
    // Three newer releases push the two oldest versions, the hotfix among them, past keep-5.
    expect(removed.map((entry) => entry.path).toSorted()).toEqual(
      [aged.hotfixZip, NodePath.join(aged.macDir, name(1012))].toSorted(),
    );

    const tight = await hotfixLayout();
    const tightRemoved = await run(tight.releaseRoot, NodePath.join(tight.macDir, name(1015)), 2);
    expect(tightRemoved.map((entry) => entry.path).toSorted()).toEqual(
      [tight.hotfixZip, NodePath.join(tight.macDir, name(1012))].toSorted(),
    );
    expect(await NodeFSP.readFile(NodePath.join(tight.hotfixDir, "install.log"), "utf8")).toBe(
      "keep log",
    );
    expect(
      await NodeFSP.readFile(NodePath.join(tight.hotfixDir, "builder-debug.yml"), "utf8"),
    ).toBe("keep yaml");
  });

  it("always keeps the installed artifact, even a nested hotfix at keep-1", async () => {
    const { releaseRoot, macDir, hotfixZip } = await hotfixLayout();
    const removed = await run(releaseRoot, hotfixZip, 1);
    expect(removed.map((entry) => entry.path).toSorted()).toEqual(
      [NodePath.join(macDir, name(1012)), NodePath.join(macDir, name(1014))].toSorted(),
    );
    expect(await NodeFSP.readFile(hotfixZip, "utf8")).toBe("data");
    expect(await NodeFSP.readFile(NodePath.join(macDir, name(1015)), "utf8")).toBe("data");
  });
});

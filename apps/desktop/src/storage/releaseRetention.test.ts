// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { cleanupReleaseArtifacts, planReleaseCleanup } from "./releaseRetention.ts";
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

it("prunes sibling platform directories (release/win) and stale subdirectories under release/mac", async () => {
  const releaseRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-multi-"),
  );
  roots.push(releaseRoot);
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

  // 4 top-level mac zips + 2 nested mac zips = 6 total; oldest nested (981) should be pruned.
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

  const removed = await cleanupReleaseArtifacts({
    artifactPath: NodePath.join(macDir, name(1014)),
    nowMs: NOW,
    isEnabled: async () => true,
    openPaths: async () => new Set(),
  });

  expect(removed.map((entry) => NodePath.basename(entry.path)).toSorted()).toEqual(
    [name(981), `${name(981)}.blockmap`, name(957, "x64", "exe")].toSorted(),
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
});

it("resolves sibling platform roots even when installing from a nested release/mac subdirectory", async () => {
  const releaseRoot = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "solla-release-retention-nested-"),
  );
  roots.push(releaseRoot);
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
});

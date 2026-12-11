// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { openStoragePaths, openStoragePathsWithExec } from "./openStoragePaths.ts";

const roots: Array<string> = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((path) => NodeFSP.rm(path, { recursive: true, force: true })),
  );
});

it("returns an empty set for an empty target array without spawning lsof", async () => {
  let called = false;
  const result = await openStoragePathsWithExec([], async () => {
    called = true;
    return { stdout: "", stderr: "" };
  });
  expect(called).toBe(false);
  expect(result.size).toBe(0);
});

it("handles live [open, closed] pairs, all-closed pairs, and vanished targets via real lsof", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-open-paths-"));
  roots.push(root);
  const openFile = NodePath.join(root, "Solla-Code-0.1.1010-arm64.zip");
  const closedFile = NodePath.join(root, "Solla-Code-0.1.1010-arm64.zip.blockmap");
  const vanishedFile = NodePath.join(root, "Solla-Code-0.1.1009-arm64.zip");
  await NodeFSP.writeFile(openFile, "zip-data");
  await NodeFSP.writeFile(closedFile, "blockmap-data");

  // All closed: lsof exits 1 with empty stdout/stderr -> returns empty Set.
  expect((await openStoragePaths([openFile, closedFile])).size).toBe(0);

  const canonicalOpenFile = await NodeFSP.realpath(openFile);
  const handle = await NodeFSP.open(openFile, "r");
  try {
    // [open, closed] pair: lsof exits 1 with valid stdout for openFile and empty stderr.
    const partial = await openStoragePaths([openFile, closedFile]);
    expect(partial.has(canonicalOpenFile) || partial.has(openFile)).toBe(true);
    expect(partial.has(closedFile)).toBe(false);

    // [vanished, open, closed]: lsof prints vanished status error on stderr and exits 1;
    // retry drops vanishedFile and returns openFile cleanly.
    const withVanished = await openStoragePaths([vanishedFile, openFile, closedFile]);
    expect(withVanished.has(canonicalOpenFile) || withVanished.has(openFile)).toBe(true);
  } finally {
    await handle.close();
  }
});

it("fails closed on non-vanished stderr errors, exit code > 1, or spawn failures", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-open-paths-err-"));
  roots.push(root);
  const existingFile = NodePath.join(root, "existing.zip");
  await NodeFSP.writeFile(existingFile, "data");

  await expect(
    openStoragePathsWithExec([existingFile], async () => {
      throw Object.assign(new Error("lsof failed"), {
        code: 1,
        signal: null,
        killed: false,
        stdout: "",
        stderr: "lsof: WARNING: can't stat() filesystem: Permission denied\n",
      });
    }),
  ).rejects.toThrow("lsof failed");

  await expect(
    openStoragePathsWithExec([existingFile], async () => {
      throw Object.assign(new Error("lsof exit 2"), {
        code: 2,
        signal: null,
        killed: false,
        stdout: "",
        stderr: "",
      });
    }),
  ).rejects.toThrow("lsof exit 2");

  await expect(
    openStoragePathsWithExec([existingFile], async () => {
      throw Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" });
    }),
  ).rejects.toThrow("spawn lsof ENOENT");
});

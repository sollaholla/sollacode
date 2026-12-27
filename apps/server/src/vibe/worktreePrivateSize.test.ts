// @effect-diagnostics nodeBuiltinImport:off - Tests APFS clones and hard links in throwaway temp folders.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";

import { walkFolder } from "../project/ProjectFolderUsage.ts";
import { privateFolderBytes } from "./worktreePrivateSize.ts";

const KiB = 1024;
const MiB = 1024 ** 2;

const cloneFileOnMac = (source: string, destination: string) => {
  const result = NodeChildProcess.spawnSync(
    "/usr/bin/perl",
    [
      "-e",
      String.raw`
        use strict;
        # SYS_clonefileat (462), AT_FDCWD (-2)
        if (syscall(462, -2, $ARGV[0], -2, $ARGV[1], 0) != 0) {
          print STDERR int($!) . ":" . $!;
          exit 1;
        }
      `,
      source,
      destination,
    ],
    { encoding: "utf8" },
  );
  if (result.status === 0) return { ok: true as const };
  const match = /^(\d+):(.*)$/u.exec((result.stderr ?? "").trim());
  const errno = match ? Number(match[1]) : null;
  const detail = (match ? match[2] : result.stderr)?.trim() ?? "";
  // ENOTSUP (45), EXDEV (18), ENOSYS (78), EOPNOTSUPP (102) on Darwin mean cloning is unsupported.
  const unsupported =
    errno === 45 || errno === 18 || errno === 78 || errno === 102 || /not supported/iu.test(detail);
  return {
    ok: false as const,
    unsupported,
    detail: detail || `exit ${result.status ?? "unknown"}`,
  };
};

describe("privateFolderBytes", () => {
  // Plain `it` so `ctx.skip(reason)` reports a skip instead of an Effect defect.
  it("excludes APFS clones and outside hard links, and counts own files and internal hard links once", async (ctx) => {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- APFS clonefileat only runs on a Darwin host.
    if (process.platform !== "darwin") {
      ctx.skip("APFS clones are only available on macOS.");
    }
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-private-size-"));
    const locked = NodePath.join(scratch, "locked");
    try {
      const outside = NodePath.join(scratch, "outside");
      const worktree = NodePath.join(scratch, "worktree");
      const originalFile = NodePath.join(outside, "shared-asset.bin");
      const outsideHardLink = NodePath.join(outside, "outside-link.bin");
      const ownFile = NodePath.join(worktree, "own.bin");
      const insideHardLinkA = NodePath.join(worktree, "nested", "pair-a.bin");
      const insideHardLinkB = NodePath.join(worktree, "pair-b.bin");
      const worktreeClone = NodePath.join(worktree, "cloned-asset.bin");

      NodeFS.mkdirSync(outside);
      NodeFS.mkdirSync(NodePath.join(worktree, "nested"), { recursive: true });
      NodeFS.writeFileSync(originalFile, Buffer.alloc(2 * MiB, 0x61));
      NodeFS.writeFileSync(outsideHardLink, Buffer.alloc(512 * KiB, 0x62));
      NodeFS.writeFileSync(ownFile, Buffer.alloc(MiB, 0x63));
      NodeFS.writeFileSync(insideHardLinkA, Buffer.alloc(256 * KiB, 0x64));
      NodeFS.writeFileSync(NodePath.join(worktree, "empty.bin"), "");
      NodeFS.linkSync(insideHardLinkA, insideHardLinkB);
      NodeFS.linkSync(outsideHardLink, NodePath.join(worktree, "linked-from-outside.bin"));
      NodeFS.symlinkSync(originalFile, NodePath.join(worktree, "symlink-to-outside.bin"));

      const cloned = cloneFileOnMac(originalFile, worktreeClone);
      if (!cloned.ok) {
        if (cloned.unsupported) {
          ctx.skip(`Filesystem does not support APFS cloning (${cloned.detail}).`);
        }
        assert.fail(`clonefileat failed unexpectedly: ${cloned.detail}`);
      }

      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Plain it is required for ctx.skip(reason).
      const [full, priv] = await Effect.runPromise(
        Effect.all([
          walkFolder({ root: worktree, skip: [], known: [], measure: "allocated" }),
          privateFolderBytes(worktree),
        ]),
      );
      const expectedPrivate =
        NodeFS.statSync(ownFile).blocks * 512 + NodeFS.statSync(insideHardLinkA).blocks * 512;

      assert.strictEqual(priv, expectedPrivate);
      assert.isAbove(full.bytes, expectedPrivate + 2 * MiB);

      // Never return a partial sum when a folder inside cannot be listed.
      NodeFS.mkdirSync(locked);
      NodeFS.writeFileSync(NodePath.join(locked, "inside.bin"), Buffer.alloc(64 * KiB, 0x65));
      NodeFS.chmodSync(locked, 0o000);
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Plain it is required for ctx.skip(reason).
      const unreadable = await Effect.runPromise(privateFolderBytes(scratch));
      assert.isNull(unreadable);
    } finally {
      if (NodeFS.existsSync(locked)) NodeFS.chmodSync(locked, 0o700);
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it.effect("returns null off macOS so callers fall back to up-to wording", () => {
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-private-platform-"));
    NodeFS.writeFileSync(NodePath.join(scratch, "file.bin"), Buffer.alloc(64 * KiB, 0x61));
    return Effect.gen(function* () {
      const linux = yield* privateFolderBytes(scratch).pipe(
        Effect.provideService(HostProcessPlatform, "linux"),
      );
      const windows = yield* privateFolderBytes(scratch).pipe(
        Effect.provideService(HostProcessPlatform, "win32"),
      );
      assert.isNull(linux);
      assert.isNull(windows);
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  });
});

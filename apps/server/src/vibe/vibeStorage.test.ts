// @effect-diagnostics nodeBuiltinImport:off - Tests filesystem probes and path validation on temp directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, assert, beforeEach, describe } from "vite-plus/test";

import {
  clearWorktreeRootProbeCache,
  listExistingManagedWorktreesDirs,
  listManagedWorktreesDirs,
  makeWorktreeBudget,
  matchingWorktreesDir,
  probeWorktreeRootUsable,
  resolveBackupWorktreesDir,
  selectWorktreeDestination,
  type WorktreeRootProbeResult,
} from "./vibeStorage.ts";

const GiB = 1024 ** 3;

describe("vibeStorage backup worktrees", () => {
  let scratch: string;

  beforeEach(() => {
    clearWorktreeRootProbeCache();
    scratch = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-storage-test-")),
    );
  });

  afterEach(() => {
    clearWorktreeRootProbeCache();
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  });

  it("validates and normalizes backupWorktreesDir while rejecting unsafe or overlapping roots", () => {
    const options = {
      homeDir: "/Users/me",
      primaryWorktreesDir: "/Users/me/.solla-code/worktrees",
      stateDir: "/Users/me/.solla-code/userdata",
      baseDir: "/Users/me/.solla-code",
      platform: "darwin" as const,
    };

    assert.strictEqual(resolveBackupWorktreesDir("", options), null);
    assert.strictEqual(resolveBackupWorktreesDir("   ", options), null);
    assert.strictEqual(resolveBackupWorktreesDir("relative/worktrees", options), null);
    assert.strictEqual(resolveBackupWorktreesDir("/", options), null);
    assert.strictEqual(resolveBackupWorktreesDir("/Volumes", options), null);
    assert.strictEqual(resolveBackupWorktreesDir("/Users", options), null);
    assert.strictEqual(resolveBackupWorktreesDir("/Users/me", options), null);
    assert.strictEqual(resolveBackupWorktreesDir("~", options), null);
    assert.strictEqual(resolveBackupWorktreesDir("/Users/me/.ssh/worktrees", options), null);
    assert.strictEqual(
      resolveBackupWorktreesDir("/Users/me/.solla-code/userdata/worktrees", options),
      null,
    );
    assert.strictEqual(resolveBackupWorktreesDir("/Users/me/.solla-code/worktrees", options), null);
    assert.strictEqual(
      resolveBackupWorktreesDir("/Users/me/.solla-code/worktrees/sub", options),
      null,
    );
    assert.strictEqual(
      resolveBackupWorktreesDir("/Volumes/ExternalSSD/.git/worktrees", options),
      null,
    );
    assert.strictEqual(
      resolveBackupWorktreesDir("\\\\fileserver\\share\\worktrees", {
        homeDir: "C:\\Users\\me",
        primaryWorktreesDir: "C:\\Users\\me\\.solla-code\\worktrees",
        platform: "win32",
      }),
      null,
    );
    assert.strictEqual(
      resolveBackupWorktreesDir("D:\\", {
        homeDir: "C:\\Users\\me",
        primaryWorktreesDir: "C:\\Users\\me\\.solla-code\\worktrees",
        platform: "win32",
      }),
      null,
    );

    assert.strictEqual(
      resolveBackupWorktreesDir("  /Volumes/ExternalSSD/solla-worktrees  ", options),
      "/Volumes/ExternalSSD/solla-worktrees",
    );
    assert.strictEqual(
      resolveBackupWorktreesDir("~/overflow-worktrees", options),
      "/Users/me/overflow-worktrees",
    );
    assert.strictEqual(
      resolveBackupWorktreesDir("D:\\solla-worktrees", {
        homeDir: "C:\\Users\\me",
        primaryWorktreesDir: "C:\\Users\\me\\.solla-code\\worktrees",
        platform: "win32",
      }),
      "D:\\solla-worktrees",
    );
  });

  it("matches worktree paths across primary and backup roots", () => {
    const primary = "/Users/me/.solla-code/worktrees";
    const backup = "/Volumes/ExternalSSD/solla-worktrees";
    const dirs = listManagedWorktreesDirs(primary, backup, {
      homeDir: "/Users/me",
      platform: "darwin",
    });
    assert.deepStrictEqual(dirs, [primary, backup]);
    assert.strictEqual(
      matchingWorktreesDir("/Volumes/ExternalSSD/solla-worktrees/acme/vibe-item-1", dirs),
      backup,
    );
    assert.strictEqual(
      matchingWorktreesDir("/Users/me/.solla-code/worktrees/acme/vibe-item-2", dirs),
      primary,
    );
  });

  it.effect(
    "probes a real POSIX directory for symlinks/permissions and rejects unmounted /Volumes paths without creating them",
    () =>
      Effect.gen(function* () {
        const backupDir = NodePath.join(scratch, "backup-worktrees");
        const usable = yield* probeWorktreeRootUsable(backupDir, { skipCache: true });
        assert.strictEqual(usable.usable, true);
        if (usable.usable) {
          assert.strictEqual(usable.path, backupDir);
          assert.isTrue(NodeFS.existsSync(backupDir));
          // Probe leaves no leftover temp folders behind.
          assert.deepStrictEqual(NodeFS.readdirSync(backupDir), []);
        }

        const unmounted = "/Volumes/SollaNonexistentTestVolume-99999/solla-worktrees";
        const missing = yield* probeWorktreeRootUsable(unmounted, {
          platform: "darwin",
          skipCache: true,
        });
        assert.strictEqual(missing.usable, false);
        if (!missing.usable) {
          assert.include(missing.reason, "not mounted");
        }
        assert.isFalse(NodeFS.existsSync(unmounted));

        const primary = NodePath.join(scratch, "primary-worktrees");
        NodeFS.mkdirSync(primary, { recursive: true });
        const existingWithUnmounted = yield* listExistingManagedWorktreesDirs(primary, unmounted, {
          platform: "darwin",
        });
        assert.deepStrictEqual(existingWithUnmounted, [primary]);

        const existingWithMounted = yield* listExistingManagedWorktreesDirs(primary, backupDir);
        assert.deepStrictEqual(existingWithMounted, [primary, backupDir]);
      }),
  );

  it.effect(
    "selectWorktreeDestination keeps primary when headroom is ample, overflows when primary is tight or full, and falls back when backup is unavailable",
    () =>
      Effect.gen(function* () {
        const primary = "/primary/worktrees";
        const backup = "/Volumes/ExternalSSD/worktrees";
        const root = "/repos/acme";
        let primaryFree = 80 * GiB;
        let backupFree = 400 * GiB;
        let backupProbe: WorktreeRootProbeResult = {
          usable: true,
          path: backup,
          freeBytes: backupFree,
        };

        const git = {
          run: (_cwd: string, args: ReadonlyArray<string>) => {
            if (args[0] === "rev-parse") {
              return Effect.succeed({ exitCode: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" });
            }
            return Effect.succeed({ exitCode: 0, stdout: "4096\n", stderr: "" });
          },
        };
        const readFree = (directory: string) =>
          Effect.succeed(directory.startsWith(backup) ? backupFree : primaryFree);
        const budget = makeWorktreeBudget(git, readFree);
        const probe = () => Effect.succeed(backupProbe);

        // 1. Primary has 80 GiB free -> stays on primary.
        const ample = yield* selectWorktreeDestination({
          root,
          branch: "main",
          primaryWorktreesDir: primary,
          backupWorktreesDir: backup,
          reserve: 5 * GiB,
          budget,
          readFree,
          probe,
        });
        assert.strictEqual(ample.ok, true);
        if (ample.ok) {
          assert.strictEqual(ample.worktreesDir, primary);
          assert.strictEqual(ample.overflowed, false);
        }

        // 2. Primary drops to 18 GiB (passes 5 GiB reserve, but below 25 GiB overflow threshold) -> spills to backup.
        primaryFree = 18 * GiB;
        const tight = yield* selectWorktreeDestination({
          root,
          branch: "main",
          primaryWorktreesDir: primary,
          backupWorktreesDir: backup,
          reserve: 5 * GiB,
          budget,
          readFree,
          probe,
        });
        assert.strictEqual(tight.ok, true);
        if (tight.ok) {
          assert.strictEqual(tight.worktreesDir, backup);
          assert.strictEqual(tight.overflowed, true);
        }

        // 3. Primary drops to 2 GiB (below 5 GiB reserve) -> spills to backup instead of pausing!
        primaryFree = 2 * GiB;
        const overflow = yield* selectWorktreeDestination({
          root,
          branch: "main",
          primaryWorktreesDir: primary,
          backupWorktreesDir: backup,
          reserve: 5 * GiB,
          budget,
          readFree,
          probe,
        });
        assert.strictEqual(overflow.ok, true);
        if (overflow.ok) {
          assert.strictEqual(overflow.worktreesDir, backup);
          assert.strictEqual(overflow.overflowed, true);
        }

        // 4. Backup is unplugged while primary still has 18 GiB -> falls back seamlessly to primary.
        primaryFree = 18 * GiB;
        backupProbe = { usable: false, reason: "Backup worktrees volume is not mounted." };
        const fallback = yield* selectWorktreeDestination({
          root,
          branch: "main",
          primaryWorktreesDir: primary,
          backupWorktreesDir: backup,
          reserve: 5 * GiB,
          budget,
          readFree,
          probe,
        });
        assert.strictEqual(fallback.ok, true);
        if (fallback.ok) {
          assert.strictEqual(fallback.worktreesDir, primary);
          assert.strictEqual(fallback.overflowed, false);
          assert.include(fallback.backupReason ?? "", "not mounted");
        }

        // 5. Primary is below reserve AND backup is ExFAT -> pauses with both reasons explained.
        primaryFree = 2 * GiB;
        backupProbe = {
          usable: false,
          reason: "Backup worktrees filesystem does not support symbolic links.",
        };
        const bothBlocked = yield* selectWorktreeDestination({
          root,
          branch: "main",
          primaryWorktreesDir: primary,
          backupWorktreesDir: backup,
          reserve: 5 * GiB,
          budget,
          readFree,
          probe,
        });
        assert.strictEqual(bothBlocked.ok, false);
        if (!bothBlocked.ok) {
          assert.include(bothBlocked.pause, "Paused");
          assert.include(bothBlocked.pause, "symbolic links");
        }
      }),
  );

  it.effect("names the repository-volume setting in the pause when no backup is configured", () =>
    Effect.gen(function* () {
      const primary = "C:\\Users\\me\\.solla-code\\worktrees";
      const root = "D:\\BigGame";
      const git = {
        run: (_cwd: string, args: ReadonlyArray<string>) => {
          if (args[0] === "rev-parse") {
            return Effect.succeed({ exitCode: 0, stdout: `${"c".repeat(40)}\n`, stderr: "" });
          }
          return Effect.succeed({ exitCode: 0, stdout: "4096\n", stderr: "" });
        },
      };
      // The OS drive is nearly full while the repository's volume has room.
      const readFree = (directory: string) =>
        Effect.succeed(directory.toLowerCase().startsWith("d:") ? 107 * GiB : 2 * GiB);
      const budget = makeWorktreeBudget(git, readFree);
      const paused = yield* selectWorktreeDestination({
        root,
        branch: "main",
        primaryWorktreesDir: primary,
        backupWorktreesDir: null,
        reserve: 5 * GiB,
        budget,
        readFree,
      });
      assert.strictEqual(paused.ok, false);
      if (!paused.ok) {
        assert.include(paused.pause, "D:\\.solla-worktrees");
        assert.include(paused.pause, "backupWorktreesDir");
        assert.include(paused.pause, "107.00 GiB");
      }

      // Same-volume pauses stay as they were.
      const sameVolumePause = yield* selectWorktreeDestination({
        root: "C:\\Repos\\acme",
        branch: "main",
        primaryWorktreesDir: primary,
        backupWorktreesDir: null,
        reserve: 5 * GiB,
        budget,
        readFree: () => Effect.succeed(2 * GiB),
      });
      assert.strictEqual(sameVolumePause.ok, false);
      if (!sameVolumePause.ok) {
        assert.notInclude(sameVolumePause.pause, "backupWorktreesDir");
      }
    }).pipe(Effect.provideService(HostProcessPlatform, "win32")),
  );

  it.effect(
    "reuses the measured free-space reading on cached tree estimates instead of probing statfs 3 times",
    () =>
      Effect.gen(function* () {
        const primary = "/primary/worktrees";
        const root = "/repos/acme";
        let readFreeCalls = 0;
        const git = {
          run: (_cwd: string, args: ReadonlyArray<string>) => {
            if (args[0] === "rev-parse") {
              return Effect.succeed({ exitCode: 0, stdout: `${"b".repeat(40)}\n`, stderr: "" });
            }
            return Effect.succeed({ exitCode: 0, stdout: "4096\n", stderr: "" });
          },
        };
        const readFree = () =>
          Effect.sync(() => {
            readFreeCalls += 1;
            return 80 * GiB;
          });
        const budget = makeWorktreeBudget(git, readFree);

        // Cold tree estimate: reads free space before and after uncached ls-tree,
        // and passes the latest reading straight back to selectWorktreeDestination.
        const first = yield* selectWorktreeDestination({
          root,
          branch: "main",
          primaryWorktreesDir: primary,
          backupWorktreesDir: null,
          reserve: 5 * GiB,
          budget,
          readFree,
        });
        assert.strictEqual(first.ok, true);
        assert.strictEqual(readFreeCalls, 2);

        // Warm cached tree estimate: only 1 readFree call total.
        readFreeCalls = 0;
        const second = yield* selectWorktreeDestination({
          root,
          branch: "main",
          primaryWorktreesDir: primary,
          backupWorktreesDir: null,
          reserve: 5 * GiB,
          budget,
          readFree,
        });
        assert.strictEqual(second.ok, true);
        assert.strictEqual(readFreeCalls, 1);
      }),
  );
});

// @effect-diagnostics nodeBuiltinImport:off - Tests filesystem probes and path validation on temp directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, assert, beforeEach, describe } from "vite-plus/test";

import { recordServerTrace } from "../observability/serverTrace.test-fixture.ts";
import { walkFolder } from "../project/ProjectFolderUsage.ts";
import {
  allManagedWorktreesDirs,
  checkBackupWorktreesDir,
  checkProjectWorktreesDir,
  clearCheckoutSizes,
  clearWorktreeRootProbeCache,
  hasFreedSpace,
  holdsNoVibeWorktree,
  isCheckoutOutOfSpace,
  makeCheckoutMeasure,
  makeWorktreeBudget,
  POLLED_GIT_RETRY_MS,
  matchingWorktreesDir,
  presentWorktreesDirs,
  probeWorktreeRootUsable,
  readBackupWorktreesStatus,
  resolveBackupWorktreesDir,
  resolveProjectWorktreesDir,
  scopedSpaceClaim,
  selectProjectWorktreeDestination,
  selectWorktreeDestination,
  type WorktreeRootProbeResult,
} from "./vibeStorage.ts";
import { isDriveShort } from "./vibeStoragePolicy.ts";

import { clearSpacePromises, listSpacePromises, openSpaceClaim } from "./spacePromises.ts";
import { checkoutLinkStamp, makeStampedAnswers, refStamp } from "./vibeRefStamp.ts";

const GiB = 1024 ** 3;

describe("vibeStorage backup worktrees", () => {
  let scratch: string;

  beforeEach(() => {
    clearWorktreeRootProbeCache();
    clearCheckoutSizes();
    scratch = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-storage-test-")),
    );
  });

  afterEach(() => {
    clearWorktreeRootProbeCache();
    clearCheckoutSizes();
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
    const dirs = allManagedWorktreesDirs(primary, backup, [], {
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
        assert.deepStrictEqual(yield* presentWorktreesDirs([primary, unmounted], "darwin"), [
          primary,
        ]);
        assert.deepStrictEqual(yield* presentWorktreesDirs([primary, backupDir]), [
          primary,
          backupDir,
        ]);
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
          assert.strictEqual(bothBlocked.pause.kind, "space");
          assert.isAbove(bothBlocked.pause.neededBytes ?? 0, 5 * GiB);
          assert.strictEqual(bothBlocked.pause.freeBytes, 2 * GiB);
          assert.include(bothBlocked.pause.message, "symbolic links");
        }
      }),
  );

  /** Which folder a new checkout gets with `free` GiB on this computer. */
  const destinationWith = (input: {
    readonly free: number;
    readonly reserve?: number;
    readonly below?: number;
  }) => {
    const readFree = (directory: string) =>
      Effect.succeed((directory.startsWith("/backup") ? 400 : input.free) * GiB);
    const git = {
      run: (_cwd: string, args: ReadonlyArray<string>) =>
        Effect.succeed({
          exitCode: 0,
          stdout: args[0] === "rev-parse" ? `${"b".repeat(40)}\n` : "4096\n",
          stderr: "",
        }),
    };
    return selectWorktreeDestination({
      root: "/repos/acme",
      branch: "main",
      primaryWorktreesDir: "/primary",
      backupWorktreesDir: "/backup",
      reserve: (input.reserve ?? 5) * GiB,
      ...(input.below === undefined ? {} : { overflowHeadroomBytes: input.below * GiB }),
      budget: makeWorktreeBudget(git, readFree),
      readFree,
      probe: () => Effect.succeed({ usable: true, path: "/backup", freeBytes: 400 * GiB }),
    }).pipe(Effect.map((chosen) => (chosen.ok ? chosen.worktreesDir : chosen.pause.kind)));
  };

  it.effect("keeps the built-in rule until the owner sets a number, then uses exactly that", () =>
    Effect.gen(function* () {
      // Built in: below 25 GiB, or below 2.5 times a larger reserve.
      assert.strictEqual(yield* destinationWith({ free: 26 }), "/primary");
      assert.strictEqual(yield* destinationWith({ free: 24 }), "/backup");
      assert.strictEqual(yield* destinationWith({ free: 40, reserve: 20 }), "/backup");
      assert.strictEqual(yield* destinationWith({ free: 24, reserve: 0 }), "/primary");

      // The owner's number is used as it is, above and below the built-in one.
      assert.strictEqual(yield* destinationWith({ free: 99, below: 100 }), "/backup");
      assert.strictEqual(yield* destinationWith({ free: 100, below: 100 }), "/primary");
      assert.strictEqual(yield* destinationWith({ free: 12, below: 10 }), "/primary");
      assert.strictEqual(yield* destinationWith({ free: 40, reserve: 20, below: 25 }), "/primary");
      assert.strictEqual(yield* destinationWith({ free: 24, reserve: 0, below: 25 }), "/backup");

      // A checkout that doesn't fit still goes to the backup.
      assert.strictEqual(yield* destinationWith({ free: 4, below: 1 }), "/backup");
    }),
  );

  const unplugged = "/Volumes/SollaNonexistentTestVolume-99999/solla-worktrees";

  it.effect("checks a backup folder when it is saved and says why one is refused", () =>
    Effect.gen(function* () {
      const primaryWorktreesDir = NodePath.join(scratch, "state", "worktrees");
      NodeFS.mkdirSync(primaryWorktreesDir, { recursive: true });
      const options = { homeDir: "/Users/me", primaryWorktreesDir, platform: "darwin" as const };
      const refused = (folder: string) =>
        checkBackupWorktreesDir(folder, options).pipe(
          Effect.map((checked) => {
            assert.isFalse(checked.ok, folder);
            return checked.ok ? "" : checked.reason;
          }),
        );

      assert.include(yield* refused("backup/worktrees"), "full path");
      assert.include(yield* refused("/Users/me/.ssh"), "protected folder");
      assert.include(yield* refused(NodePath.join(primaryWorktreesDir, "more")), "overlaps");
      assert.include(yield* refused(unplugged), "isn't connected");
      assert.isFalse(NodeFS.existsSync(NodePath.dirname(unplugged)));

      // A link into Solla's own worktrees is seen through before anything is created.
      const link = NodePath.join(scratch, "link");
      NodeFS.symlinkSync(primaryWorktreesDir, link);
      assert.include(yield* refused(NodePath.join(link, "more")), "overlaps");
      assert.deepStrictEqual(NodeFS.readdirSync(primaryWorktreesDir), []);

      const file = NodePath.join(scratch, "notes.txt");
      NodeFS.writeFileSync(file, "keep");
      assert.include(yield* refused(file), "Choose a folder");
      assert.include(yield* refused(NodePath.join(file, "inside")), "Choose a folder");
      assert.strictEqual(NodeFS.readFileSync(file, "utf8"), "keep");

      const locked = NodePath.join(scratch, "locked");
      NodeFS.mkdirSync(locked, { mode: 0o500 });
      // Root may write anywhere.
      if (process.getuid?.() !== 0)
        assert.include(yield* refused(NodePath.join(locked, "trees")), "isn't allowed to write");
      NodeFS.chmodSync(locked, 0o700);

      // A usable one is created, and saved by its real path.
      const drive = NodePath.join(scratch, "drive");
      NodeFS.mkdirSync(drive);
      NodeFS.symlinkSync(drive, NodePath.join(scratch, "shortcut"));
      assert.deepStrictEqual(
        yield* checkBackupWorktreesDir(NodePath.join(scratch, "shortcut", "trees"), options),
        { ok: true, path: NodePath.join(drive, "trees") },
      );
      assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(drive, "trees")), []);
    }),
  );

  it.effect("reads the backup folder's state without ever creating it", () =>
    Effect.gen(function* () {
      const options = { homeDir: "/Users/me", platform: "darwin" as const };
      const folder = NodePath.join(scratch, "trees");
      assert.deepStrictEqual(yield* readBackupWorktreesStatus(" ", options), { state: "notSet" });
      assert.deepStrictEqual(yield* readBackupWorktreesStatus(unplugged, options), {
        state: "notConnected",
      });
      assert.isFalse(NodeFS.existsSync(NodePath.dirname(unplugged)));
      assert.deepStrictEqual(yield* readBackupWorktreesStatus(folder, options), {
        state: "missing",
      });
      assert.isFalse(NodeFS.existsSync(folder));
      const relative = yield* readBackupWorktreesStatus("trees", options);
      assert.strictEqual(relative.state, "unusable");

      NodeFS.mkdirSync(folder);
      const ready = yield* readBackupWorktreesStatus(folder, options);
      assert.strictEqual(ready.state, "ready");
      if (ready.state === "ready") assert.isAbove(ready.freeBytes ?? 0, 0);
      assert.deepStrictEqual(NodeFS.readdirSync(folder), []);
    }),
  );

  it.effect("scans a folder reached by two paths once", () =>
    Effect.gen(function* () {
      const [primary, backup, link] = ["primary", "backup", "link"].map((name) =>
        NodePath.join(scratch, name),
      ) as [string, string, string];
      NodeFS.mkdirSync(primary);
      NodeFS.mkdirSync(backup);
      NodeFS.symlinkSync(backup, link);
      assert.deepStrictEqual(yield* presentWorktreesDirs([primary, backup, link]), [
        primary,
        backup,
      ]);
    }),
  );

  it.effect("keeps the given folder order whichever check finishes first", () =>
    Effect.gen(function* () {
      // Three checked folders, not two: `backup` resumes before the check that
      // releases it is recorded, so only `link`, already done, can get ahead of it.
      const [primary, backup, link, spare] = ["primary", "backup", "link", "spare"].map((name) =>
        NodePath.join(scratch, name),
      ) as [string, string, string, string];
      for (const folder of [primary, backup, spare]) NodeFS.mkdirSync(folder);
      NodeFS.symlinkSync(backup, link);
      const gate = yield* Deferred.make<void>();
      const isPresent = (dir: string) =>
        Effect.gen(function* () {
          if (dir === backup) yield* Deferred.await(gate);
          if (dir === spare) yield* Deferred.succeed(gate, undefined);
          return true;
        });
      assert.deepStrictEqual(
        yield* presentWorktreesDirs([primary, backup, link, spare], undefined, isPresent),
        [primary, backup, spare],
      );
    }),
  );

  it.effect("knows when no worktree is left in a folder", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* holdsNoVibeWorktree(NodePath.join(scratch, "away")));
      NodeFS.mkdirSync(NodePath.join(scratch, "acme", "notes"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(scratch, "readme.txt"), "");
      assert.isTrue(yield* holdsNoVibeWorktree(scratch));
      NodeFS.mkdirSync(NodePath.join(scratch, "acme", "vibe-fix-1a2b3c4d"));
      assert.isFalse(yield* holdsNoVibeWorktree(scratch));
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
        assert.include(paused.pause.message, "D:\\.solla-worktrees");
        assert.include(paused.pause.message, "this board's worktree folder");
        assert.include(paused.pause.message, "107 GB");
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
        assert.notInclude(sameVolumePause.pause.message, "worktree folder to");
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

describe("room that other checkouts were promised", () => {
  const MiB = 1024 ** 2;
  const buffer = 256 * MiB;
  const reserve = 5 * GiB;
  let scratch: string;

  beforeEach(() => {
    clearSpacePromises();
    scratch = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-promise-test-")),
    );
  });

  afterEach(() => {
    clearSpacePromises();
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  });

  /** Drives are the first folder of a path. Every checkout there takes `checkout` bytes. */
  const makeDrives = (checkout: number, free: Record<string, number>) => {
    const driveIn = (directory: string) => directory.split("/")[1]!;
    const git = {
      run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
    };
    const readFree = (directory: string) => Effect.sync(() => free[driveIn(directory)] ?? null);
    const budget = makeWorktreeBudget(
      git,
      readFree,
      () => Effect.succeed({ ready: true, bytes: checkout, waited: false }),
      (directory) => Effect.succeed(driveIn(directory)),
    );
    const check = (directory: string, claim?: ReturnType<typeof openSpaceClaim>) =>
      budget({ root: "/repos/acme", directory, branch: "main", reserve, claim });
    return { budget, readFree, check };
  };

  it.effect("lets only one of two checkouts through when there is room for one", () =>
    Effect.gen(function* () {
      const { check } = makeDrives(23 * GiB, { ssd: 40 * GiB });
      const claims = [openSpaceClaim(), openSpaceClaim()];
      const pauses = yield* Effect.forEach(claims, (claim) => check("/ssd/trees", claim), {
        concurrency: "unbounded",
      });
      const winner = pauses.indexOf(null);
      assert.notStrictEqual(winner, -1);
      const pause = pauses[1 - winner];
      assert.strictEqual(pause?.kind, "space");
      assert.strictEqual(pause?.freeBytes, 40 * GiB);
      assert.strictEqual(pause?.promisedBytes, 23 * GiB + buffer);
      assert.include(
        pause?.message ?? "",
        "40.0 GB is free on the worktree drive, but another checkout that is still being created needs 23.3 GB of it.",
      );

      // Asking again keeps the room, and giving it back lets the other one in.
      assert.isNull(yield* check("/ssd/trees", claims[winner]));
      assert.isNotNull(yield* check("/ssd/trees", claims[1 - winner]));
      claims[winner]?.release();
      assert.isNull(yield* check("/ssd/trees", claims[1 - winner]));
    }),
  );

  it.effect("starts both when both fit, and never counts one drive against another", () =>
    Effect.gen(function* () {
      const { check } = makeDrives(23 * GiB, { ssd: 52 * GiB, usb: 29 * GiB });
      assert.isNull(yield* check("/ssd/trees", openSpaceClaim()));
      assert.isNull(yield* check("/usb/trees", openSpaceClaim()));
      assert.isNull(yield* check("/ssd/runs", openSpaceClaim()));
      assert.isNotNull(yield* check("/ssd/trees", openSpaceClaim()));
      assert.isNotNull(yield* check("/usb/trees", openSpaceClaim()));
    }),
  );

  it.effect("promises nothing to a poll, or to a checkout that does not fit", () =>
    Effect.gen(function* () {
      const { check } = makeDrives(23 * GiB, { ssd: 40 * GiB, usb: 20 * GiB });
      assert.isNull(yield* check("/ssd/trees"));
      assert.isNull(yield* check("/ssd/trees"));
      assert.strictEqual(listSpacePromises("ssd")(), 0);

      const claim = openSpaceClaim();
      const pause = yield* check("/usb/trees", claim);
      assert.strictEqual(listSpacePromises("usb")(), 0);
      // Nobody else is in the way here, so nobody is blamed.
      assert.isFalse("promisedBytes" in (pause ?? {}));
      assert.notInclude(pause?.message ?? "", "another checkout");
    }),
  );

  it.effect("waits when it cannot tell which drive a folder is on", () =>
    Effect.gen(function* () {
      const budget = makeWorktreeBudget(
        { run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }) },
        () => Effect.succeed(100 * GiB),
        () => Effect.succeed({ ready: true, bytes: MiB, waited: false }),
        () => Effect.succeed(null),
      );
      const pause = yield* budget({
        root: "/repos/acme",
        directory: "/ssd/trees",
        branch: "main",
        reserve,
      });
      assert.include(pause?.message ?? "", "cannot measure free space");
    }),
  );

  it.effect("no longer counts what the other checkout has written", () =>
    Effect.gen(function* () {
      const checkout = 8 * MiB;
      const forBoth = reserve + 2 * (checkout + buffer) + MiB;
      const free: Record<string, number> = { ssd: forBoth };
      const { check } = makeDrives(checkout, free);
      const first = openSpaceClaim();
      assert.isNull(yield* check("/ssd/trees", first));
      const tree = NodePath.join(scratch, "tree");
      first.writesTo(tree);
      // Git has not made the folder yet.
      free.ssd = forBoth - 2 * MiB;
      assert.isNotNull(yield* check("/ssd/trees"));

      NodeFS.mkdirSync(tree);
      NodeFS.writeFileSync(NodePath.join(tree, "level.bin"), Buffer.alloc(6 * MiB, 1));
      free.ssd = forBoth - 6 * MiB;
      yield* TestClock.adjust("10 seconds");
      assert.isNull(yield* check("/ssd/trees"));
      assert.isAtMost(listSpacePromises("ssd")(), checkout + buffer - 6 * MiB);
    }),
  );

  it.effect("writes nothing to the trace log while a poll waits for promised room", () =>
    Effect.gen(function* () {
      const { budget } = makeDrives(23 * GiB, { ssd: 40 * GiB });
      const other = openSpaceClaim();
      const ask = { root: "/repos/acme", directory: "/ssd/trees", branch: "main", reserve };
      assert.isNull(yield* budget({ ...ask, claim: other }));
      // A non-empty folder to measure, so every poll walks it and subtracts what is on disk.
      NodeFS.writeFileSync(NodePath.join(scratch, "partial.bin"), Buffer.alloc(64 * 1024, 1));
      const written = (yield* walkFolder({
        root: scratch,
        skip: [],
        known: [],
        measure: (yield* HostProcessPlatform) === "win32" ? "apparent" : "allocated",
      })).bytes;
      assert.isAbove(written, 0);
      other.writesTo(scratch);
      const { records, traced } = yield* recordServerTrace;
      for (let poll = 0; poll < 5; poll += 1) {
        const pause = yield* traced(budget({ ...ask, polling: true }));
        assert.strictEqual(pause?.promisedBytes, 23 * GiB + buffer - written);
        yield* TestClock.adjust("10 seconds");
      }
      assert.deepStrictEqual(
        records.map(({ name }) => name),
        [],
      );
    }),
  );

  it.effect("counts a checkout that ends while free space is being read", () =>
    Effect.gen(function* () {
      const other = openSpaceClaim();
      other.take("ssd", 23 * GiB + buffer);
      const readings = [40 * GiB, 17 * GiB];
      const budget = makeWorktreeBudget(
        { run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }) },
        // The first reading is from before the other checkout wrote its last files.
        () =>
          Effect.sync(() => {
            other.release();
            return readings.shift() ?? null;
          }),
        () => Effect.succeed({ ready: true, bytes: 23 * GiB, waited: false }),
        () => Effect.succeed("ssd"),
      );
      const pause = yield* budget({
        root: "/repos/acme",
        directory: "/ssd/trees",
        branch: "main",
        reserve,
        claim: openSpaceClaim(),
      });
      assert.strictEqual(pause?.freeBytes, 17 * GiB);
      assert.strictEqual(listSpacePromises("ssd")(), 0);
    }),
  );

  it.effect("gives the room back when a checkout is stopped or takes too long", () =>
    Effect.gen(function* () {
      const { check } = makeDrives(23 * GiB, { ssd: 40 * GiB });
      const checkoutThatHangs = Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const checkout = Effect.gen(function* () {
          assert.isNull(yield* check("/ssd/trees", yield* scopedSpaceClaim));
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }).pipe(Effect.scoped);
        return { checkout, started };
      });

      const stopped = yield* checkoutThatHangs;
      const fiber = yield* Effect.forkChild(stopped.checkout);
      yield* Deferred.await(stopped.started);
      assert.isNotNull(yield* check("/ssd/trees"));
      yield* Fiber.interrupt(fiber);
      assert.strictEqual(listSpacePromises("ssd")(), 0);

      const slow = yield* checkoutThatHangs;
      const timed = yield* Effect.forkChild(slow.checkout.pipe(Effect.timeoutOption("1 minute")));
      yield* Deferred.await(slow.started);
      assert.isNotNull(yield* check("/ssd/trees"));
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(timed);
      assert.isNull(yield* check("/ssd/trees"));
    }),
  );

  it.effect("waits for the backup drive when only another checkout is in the way there", () =>
    Effect.gen(function* () {
      const free = { ssd: 4 * GiB, usb: 40 * GiB };
      const { budget, readFree } = makeDrives(23 * GiB, free);
      const choose = selectWorktreeDestination({
        root: "/repos/acme",
        branch: "main",
        primaryWorktreesDir: "/ssd/trees",
        backupWorktreesDir: "/usb/trees",
        reserve,
        budget,
        readFree,
        probe: (path) => Effect.succeed({ usable: true, path, freeBytes: null }),
      });
      const pauseOf = Effect.map(choose, (it) => (it.ok ? null : it.pause));
      const other = openSpaceClaim();
      other.take("usb", 23 * GiB);
      for (const ssd of [4 * GiB, 5.1 * GiB]) {
        free.ssd = ssd;
        const pause = yield* pauseOf;
        assert.strictEqual(pause?.freeBytes, 40 * GiB);
        assert.strictEqual(pause?.promisedBytes, 23 * GiB);
        assert.include(pause?.message ?? "", "needs 23.0 GB of it");
        assert.include(
          pause?.message ?? "",
          `the default worktree drive is too full, with ${ssd === 4 * GiB ? "4.00" : "5.10"} GB free.`,
        );
      }

      // Without room on either drive nothing ends by itself, so the usual drive is named.
      free.usb = 6 * GiB;
      const full = yield* pauseOf;
      assert.strictEqual(full?.freeBytes, free.ssd);
      assert.isUndefined(full?.promisedBytes);

      // The default drive's own wait ends by itself too, and that drive comes first.
      free.usb = 40 * GiB;
      free.ssd = 41 * GiB;
      const here = openSpaceClaim();
      here.take("ssd", 20 * GiB);
      assert.strictEqual((yield* pauseOf)?.freeBytes, 41 * GiB);
      here.release();
      other.release();
      free.ssd = 4 * GiB;
      assert.isNull(yield* pauseOf);
    }),
  );

  it.effect("goes to the backup drive when other checkouts leave too little headroom", () =>
    Effect.gen(function* () {
      const { budget, readFree } = makeDrives(10 * GiB, { ssd: 40 * GiB, usb: 100 * GiB });
      const choose = (claim?: ReturnType<typeof openSpaceClaim>) =>
        selectWorktreeDestination({
          root: "/repos/acme",
          branch: "main",
          primaryWorktreesDir: "/ssd/trees",
          backupWorktreesDir: "/usb/trees",
          reserve,
          budget,
          readFree,
          probe: (path) => Effect.succeed({ usable: true, path, freeBytes: null }),
          ...(claim ? { claim } : {}),
        });
      const first = openSpaceClaim();
      const primary = yield* choose(first);
      assert.isTrue(primary.ok && !primary.overflowed);
      assert.strictEqual(listSpacePromises("ssd")(), 10 * GiB + buffer);

      // 40 GB are free, but 10 of them are taken: 29.8 is above the limit of 25, 19.5 is not.
      const second = openSpaceClaim();
      assert.isTrue(yield* Effect.map(choose(second), (it) => it.ok && !it.overflowed));
      const third = openSpaceClaim();
      const backup = yield* choose(third);
      assert.isTrue(backup.ok && backup.overflowed);
      // It fitted on both drives and holds room only where it goes.
      assert.strictEqual(listSpacePromises("ssd")(), 2 * (10 * GiB + buffer));
      assert.strictEqual(listSpacePromises("usb")(), 10 * GiB + buffer);
      assert.strictEqual(backup.ok && backup.freeBytes, 100 * GiB);
    }),
  );
});

describe("a checkout that ran out of room", () => {
  it("recognises how Git reports a full drive", () => {
    for (const output of [
      "error: unable to write file assets/level.bin\nerror: unable to write file src/app.ts",
      "fatal: unable to write new index file",
      "error: unable to create file src/app.ts: No space left on device",
      "Smudge error: There is not enough space on the disk.",
    ])
      assert.isTrue(isCheckoutOutOfSpace(output), output);
    for (const output of [
      "",
      "fatal: invalid reference: abc1234",
      "error: unable to create file src/app.ts: Filename too long",
      "error: unable to read sha1 file of src/app.ts",
    ])
      assert.isFalse(isCheckoutOutOfSpace(output), output);
  });

  it("asks for clearly more room than there was", () => {
    const then = 10 * GiB;
    assert.isFalse(hasFreedSpace(then, then));
    assert.isFalse(hasFreedSpace(then, then + GiB - 1));
    assert.isTrue(hasFreedSpace(then, then + GiB));
    assert.isTrue(hasFreedSpace(0, GiB));
    assert.isFalse(hasFreedSpace(null, then));
    assert.isFalse(hasFreedSpace(then, null));
    assert.isFalse(hasFreedSpace(null, null));
  });
});

describe("a project's own worktree folder", () => {
  let scratch: string;

  beforeEach(() => {
    clearWorktreeRootProbeCache();
    clearCheckoutSizes();
    scratch = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-project-folder-test-")),
    );
  });

  afterEach(() => {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  });

  const windows = {
    homeDir: "C:\\Users\\me",
    primaryWorktreesDir: "C:\\Users\\me\\.solla-code\\worktrees",
    stateDir: "C:\\Users\\me\\.solla-code\\userdata",
    baseDir: "C:\\Users\\me\\.solla-code",
    platform: "win32" as const,
    repositoryRoot: "D:\\Work\\Game",
  };

  it("accepts a separate folder on a Windows drive", () => {
    for (const [raw, path] of [
      ["D:\\Work\\.solla-worktrees", "D:\\Work\\.solla-worktrees"],
      ["  e:/trees/  ", "e:\\trees"],
      // Shares a prefix with the repository, but is not inside it.
      ["D:\\Work\\Game Trees", "D:\\Work\\Game Trees"],
    ] as const)
      assert.deepStrictEqual(resolveProjectWorktreesDir(raw, windows), { ok: true, path }, raw);
  });

  it("refuses Windows folders that would put worktrees somewhere unsafe", () => {
    for (const raw of [
      "D:\\", // the drive itself
      "D:trees", // relative to the drive's current folder
      "\\trees", // relative to the current drive
      "trees",
      "\\\\nas\\share\\trees",
      "D:\\Work\\Game",
      "d:\\work\\GAME\\trees", // inside the repository, in another letter case
      "D:\\Work", // <folder>\\<repository name> is the repository
      "D:/work/", // the same folder, spelled differently
      "C:\\Users\\me",
      "C:\\Users\\me\\.ssh\\trees",
      "c:\\users\\ME\\.solla-code\\worktrees\\mine",
      "D:\\Work\\trees\u0000",
    ]) {
      const resolved = resolveProjectWorktreesDir(raw, windows);
      assert.isFalse(resolved.ok, raw);
      if (!resolved.ok) assert.isNotEmpty(resolved.reason, raw);
    }
  });

  it("ignores letter case on macOS but not on Linux", () => {
    const check = (platform: NodeJS.Platform) =>
      resolveProjectWorktreesDir("/work/game/trees", {
        homeDir: "/home/me",
        platform,
        repositoryRoot: "/work/Game",
      }).ok;
    assert.isFalse(check("darwin"));
    assert.isTrue(check("linux"));
  });

  it("keeps every folder a project used in the managed list, once each", () => {
    assert.deepStrictEqual(
      allManagedWorktreesDirs(
        windows.primaryWorktreesDir,
        "E:\\spill",
        [
          { worktreesDir: "D:\\trees", formerWorktreesDirs: ["e:\\Spill", "F:\\old"] },
          { worktreesDir: "d:/Trees", formerWorktreesDirs: ["C:\\Users\\me"] },
          { worktreesDir: null, formerWorktreesDirs: [] },
        ],
        windows,
      ),
      [windows.primaryWorktreesDir, "E:\\spill", "D:\\trees", "F:\\old"],
    );
  });

  it.effect("creates a missing folder only while the setting is saved", () =>
    Effect.gen(function* () {
      const repositoryRoot = NodePath.join(scratch, "repo", "acme");
      const folder = NodePath.join(scratch, "trees");
      const options = { homeDir: "/Users/me", repositoryRoot };

      const missing = yield* checkProjectWorktreesDir(folder, options);
      assert.isFalse(missing.ok);
      if (!missing.ok) assert.include(missing.reason, "missing");
      assert.isFalse(NodeFS.existsSync(folder));

      const saved = yield* checkProjectWorktreesDir(folder, { ...options, create: true });
      assert.isTrue(saved.ok);
      assert.isTrue(NodeFS.existsSync(folder));

      // Another clone with the repository's name already lives there.
      NodeFS.mkdirSync(NodePath.join(folder, "acme", ".git"), { recursive: true });
      const occupied = yield* checkProjectWorktreesDir(folder, options);
      assert.isFalse(occupied.ok);
    }),
  );

  it.effect("refuses a link that leads back into the repository", () =>
    Effect.gen(function* () {
      const repositoryRoot = NodePath.join(scratch, "acme");
      NodeFS.mkdirSync(NodePath.join(repositoryRoot, "trees"), { recursive: true });
      const link = NodePath.join(scratch, "link");
      NodeFS.symlinkSync(NodePath.join(repositoryRoot, "trees"), link);
      const checked = yield* checkProjectWorktreesDir(link, {
        homeDir: "/Users/me",
        repositoryRoot,
      });
      assert.isFalse(checked.ok);
    }),
  );

  const fakeGit = (tree: string) => ({
    run: (_cwd: string, args: ReadonlyArray<string>) =>
      Effect.succeed({
        exitCode: 0,
        stdout: args[0] === "rev-parse" ? `${tree.repeat(40)}\n` : "4096\n",
        stderr: "",
      }),
  });

  it.effect("waits for its folder instead of using another drive", () =>
    Effect.gen(function* () {
      const folder = NodePath.join(scratch, "trees");
      const measured: Array<string> = [];
      let free = 1 * GiB;
      const choose = selectProjectWorktreeDestination({
        root: "/repos/acme",
        branch: "main",
        folder,
        reserve: 5 * GiB,
        budget: makeWorktreeBudget(fakeGit("d"), (directory) =>
          Effect.sync(() => {
            measured.push(directory);
            return free;
          }),
        ),
        resolveOptions: { homeDir: "/Users/me" },
      });

      const missing = yield* choose;
      assert.isFalse(missing.ok);
      if (!missing.ok) {
        assert.strictEqual(missing.pause.kind, "folder");
        assert.include(missing.pause.message, folder);
      }
      assert.isFalse(NodeFS.existsSync(folder));
      assert.deepStrictEqual(measured, []);

      NodeFS.mkdirSync(folder);
      const full = yield* choose;
      assert.isFalse(full.ok);
      if (!full.ok) {
        assert.strictEqual(full.pause.kind, "space");
        assert.strictEqual(full.pause.freeBytes, 1 * GiB);
        assert.isAbove(full.pause.neededBytes ?? 0, 5 * GiB);
      }

      free = 50 * GiB;
      const ready = yield* choose;
      assert.isTrue(ready.ok);
      if (ready.ok) assert.strictEqual(ready.worktreesDir, folder);
      assert.deepStrictEqual([...new Set(measured)], [NodePath.join(folder, "acme")]);
    }),
  );
});

describe("the size of a new checkout", () => {
  let scratch: string;

  beforeEach(() => {
    clearCheckoutSizes();
    scratch = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-checkout-size-test-")),
    );
  });

  afterEach(() => {
    clearCheckoutSizes();
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  });

  const git = {
    run: (cwd: string, args: ReadonlyArray<string>) =>
      Effect.sync(() => {
        const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      }),
  };

  it.effect("counts content that Git only stores a pointer to, and leaves out ignored files", () =>
    Effect.gen(function* () {
      // The same mechanism Git LFS uses: the repository stores a pointer and
      // the filter writes the real content into each checkout.
      const real = 3 * 1024 ** 2;
      for (const args of [
        ["init", "--quiet", "--initial-branch=main"],
        ["config", "user.name", "Test"],
        ["config", "user.email", "work@example.com"],
        ["config", "commit.gpgsign", "false"],
        ["config", "filter.big.clean", "echo pointer"],
        ["config", "filter.big.smudge", `head -c ${real} /dev/zero`],
      ])
        yield* git.run(scratch, args);
      NodeFS.writeFileSync(
        NodePath.join(scratch, ".gitattributes"),
        "*.bin filter=big diff=big -text\n",
      );
      NodeFS.writeFileSync(NodePath.join(scratch, ".gitignore"), "cache/\n");
      NodeFS.writeFileSync(NodePath.join(scratch, "asset.bin"), Buffer.alloc(real));
      NodeFS.mkdirSync(NodePath.join(scratch, "cache"));
      NodeFS.writeFileSync(NodePath.join(scratch, "cache", "build"), Buffer.alloc(9 * 1024 ** 2));
      yield* git.run(scratch, ["add", "."]);
      const committed = yield* git.run(scratch, ["commit", "--quiet", "-m", "assets"]);
      assert.strictEqual(committed.exitCode, 0, committed.stderr);

      const budget = makeWorktreeBudget(git, () => Effect.succeed(1));
      const pause = yield* budget({
        root: scratch,
        directory: scratch,
        branch: "main",
        reserve: 1,
      });
      const checkout = (pause?.neededBytes ?? 0) - 1 - 256 * 1024 ** 2;
      assert.isAtLeast(checkout, real);
      assert.isBelow(checkout, real + 64 * 1024);
    }),
  );

  it.effect("waits for a slow first measurement, then reuses it", () =>
    Effect.gen(function* () {
      const root = NodePath.join(scratch, "slow");
      NodeFS.mkdirSync(root);
      NodeFS.writeFileSync(NodePath.join(root, "a.txt"), "a");
      const release = yield* Deferred.make<void>();
      const measured = yield* Deferred.make<void>();
      let listings = 0;
      const measure = makeCheckoutMeasure(
        {
          run: () =>
            Effect.sync(() => {
              listings += 1;
            }).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({ exitCode: 0, stdout: "a.txt\0gone.txt\0", stderr: "" }),
            ),
        },
        { inlineWait: 0, onFirstMeasured: Deferred.succeed(measured, undefined) },
      );
      assert.deepStrictEqual(yield* measure(root), { ready: false });
      assert.deepStrictEqual(yield* measure(root), { ready: false });
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(measured);
      const ready = yield* measure(root);
      assert.isTrue(ready.ready);
      if (ready.ready) assert.strictEqual(ready.bytes, 4096);
      assert.strictEqual(listings, 1);
    }),
  );

  it.effect("knows a repository's size however its path is written", () =>
    Effect.gen(function* () {
      const root = NodePath.join(scratch, "linked-target");
      const link = NodePath.join(scratch, "linked");
      NodeFS.mkdirSync(root);
      NodeFS.writeFileSync(NodePath.join(root, "a.txt"), "a");
      NodeFS.symlinkSync(root, link, "junction");
      let listings = 0;
      const git = {
        run: () =>
          Effect.sync(() => {
            listings += 1;
            return { exitCode: 0, stdout: "a.txt\0", stderr: "" };
          }),
      };
      // Two callers of their own, like the scheduler and the verification runner.
      assert.deepStrictEqual(yield* makeCheckoutMeasure(git)(link), {
        ready: true,
        bytes: 4096,
        waited: true,
      });
      assert.deepStrictEqual(yield* makeCheckoutMeasure(git)(NodeFS.realpathSync.native(root)), {
        ready: true,
        bytes: 4096,
        waited: false,
      });
      assert.strictEqual(listings, 1);
    }),
  );
});

describe("polling the size of a new checkout", () => {
  let scratch: string;
  let root: string;

  const run = (cwd: string, ...args: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
    return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  const git = (...args: ReadonlyArray<string>) => {
    const result = run(root, ...args);
    assert.strictEqual(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };
  const commitFile = (name: string, bytes: number) => {
    NodeFS.writeFileSync(NodePath.join(root, name), Buffer.alloc(bytes, name));
    git("add", ".");
    git("commit", "--quiet", "-m", name);
  };
  /** Files written a moment ago have no stamp, so age them instead of waiting. */
  const settle = () => {
    for (const name of ["packed-refs", "refs/replace"]) {
      const path = NodePath.join(root, ".git", name);
      if (NodeFS.existsSync(path)) NodeFS.utimesSync(path, 1_700_000_000, 1_700_000_000);
    }
  };

  /** A budget that counts how often it asks Git what a name points at. */
  const counted = () => {
    const seen = { revParses: 0 };
    const budget = makeWorktreeBudget(
      {
        run: (cwd, args) =>
          Effect.sync(() => {
            if (args[0] === "rev-parse") seen.revParses += 1;
            return run(cwd, ...args);
          }),
      },
      () => Effect.succeed(1),
      () => Effect.succeed({ ready: true, bytes: null, waited: false }),
    );
    const checkout = (
      branch = "main",
      options: { readonly at?: string; readonly polling?: boolean; readonly strict?: boolean } = {},
    ) =>
      budget({
        root: options.at ?? root,
        directory: scratch,
        branch,
        reserve: 1,
        polling: options.polling ?? true,
        strict: options.strict ?? false,
      }).pipe(Effect.map((pause) => (pause?.neededBytes ?? 0) - 1 - 256 * 1024 ** 2));
    return { seen, checkout };
  };

  beforeEach(() => {
    scratch = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-polled-size-test-")),
    );
    root = NodePath.join(scratch, "repo");
    NodeFS.mkdirSync(root);
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.name", "Test");
    git("config", "user.email", "work@example.com");
    git("config", "commit.gpgsign", "false");
    commitFile("a", 4096);
  });

  afterEach(() => {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  });

  it.effect("asks Git once while the branch stays put, and again once it moved", () =>
    Effect.gen(function* () {
      const { seen, checkout } = counted();
      for (let poll = 0; poll < 20; poll++) assert.strictEqual(yield* checkout(), 4096);
      assert.strictEqual(seen.revParses, 1);
      commitFile("b", 3 * 4096);
      for (let poll = 0; poll < 20; poll++) assert.strictEqual(yield* checkout(), 4 * 4096);
      assert.strictEqual(seen.revParses, 2);
      // Two branches do not share an answer.
      git("branch", "older", "main~1");
      assert.strictEqual(yield* checkout("older"), 4096);
      assert.strictEqual(yield* checkout(), 4 * 4096);
    }),
  );

  it.effect("notices a branch that Git packed, and one that moved after that", () =>
    Effect.gen(function* () {
      const { seen, checkout } = counted();
      git("pack-refs", "--all");
      assert.isFalse(NodeFS.existsSync(NodePath.join(root, ".git/refs/heads/main")));
      // Just written, so it could still change unseen: every poll asks.
      yield* checkout();
      yield* checkout();
      assert.strictEqual(seen.revParses, 2);
      settle();
      yield* checkout();
      yield* checkout();
      assert.strictEqual(seen.revParses, 3);
      commitFile("b", 4096);
      assert.strictEqual(yield* checkout(), 2 * 4096);
      git("pack-refs", "--all");
      git("update-ref", "refs/heads/main", "main~1");
      git("pack-refs", "--all");
      settle();
      assert.strictEqual(yield* checkout(), 4096);
    }),
  );

  it.effect("notices a tag that hides the branch, and its removal", () =>
    Effect.gen(function* () {
      const { checkout } = counted();
      commitFile("b", 4096);
      assert.strictEqual(yield* checkout(), 2 * 4096);
      git("tag", "main", "main~1");
      assert.strictEqual(yield* checkout(), 4096);
      git("tag", "--delete", "main");
      assert.strictEqual(yield* checkout(), 2 * 4096);
    }),
  );

  it.effect("notices a replaced commit, which strict estimates ignore", () =>
    Effect.gen(function* () {
      const { checkout } = counted();
      commitFile("b", 4096);
      assert.strictEqual(yield* checkout(), 2 * 4096);
      git("replace", "main", "main~1");
      assert.strictEqual(yield* checkout(), 4096);
      settle();
      assert.strictEqual(yield* checkout(), 4096);
    }),
  );

  it.effect("works from a linked worktree, whose branches live in the main repository", () =>
    Effect.gen(function* () {
      const linked = NodePath.join(scratch, "linked");
      git("worktree", "add", "--quiet", "-b", "side", linked);
      const { seen, checkout } = counted();
      for (const branch of ["main", "side"]) {
        yield* checkout(branch, { at: linked });
        yield* checkout(branch, { at: linked });
      }
      assert.strictEqual(seen.revParses, 2);
      commitFile("b", 4096);
      assert.strictEqual(yield* checkout("main", { at: linked }), 2 * 4096);
      assert.strictEqual(yield* checkout("side", { at: linked }), 4096);
      assert.strictEqual(seen.revParses, 3);
    }),
  );

  it.effect("always asks Git for a retry or a real checkout", () =>
    Effect.gen(function* () {
      const { seen, checkout } = counted();
      yield* checkout();
      yield* checkout("main", { polling: false });
      yield* checkout("main", { polling: false });
      assert.strictEqual(seen.revParses, 3);
    }),
  );

  it.effect("waits a minute before it asks about a missing branch again, unless one appears", () =>
    Effect.gen(function* () {
      const { seen, checkout } = counted();
      yield* checkout("gone", { strict: true });
      yield* checkout("gone", { strict: true });
      assert.strictEqual(seen.revParses, 1);
      yield* TestClock.adjust(POLLED_GIT_RETRY_MS);
      yield* checkout("gone", { strict: true });
      assert.strictEqual(seen.revParses, 2);
      git("branch", "gone");
      yield* checkout("gone", { strict: true });
      yield* checkout("gone", { strict: true });
      assert.strictEqual(seen.revParses, 3);
    }),
  );

  it.effect("has no stamp for anything but a plain ref in a repository it can read", () =>
    Effect.gen(function* () {
      const refused =
        "|HEAD|@|@{-1}|main~1|main^|main@{1}|main:a|:/a|-x|a..b|a//b|/main|main/|../config|.hidden|a b|a\\b|a*";
      for (const name of refused.split("|")) assert.isNull(yield* refStamp(root, name), name);
      const commit = git("rev-parse", "main");
      for (const name of ["main", "refs/heads/main", "vibe/fix-1a2b", commit])
        assert.isNotNull(yield* refStamp(root, name), name);
      // Git resolves these through another ref, or finds the repository in a folder above.
      git("symbolic-ref", "refs/heads/alias", "refs/heads/main");
      assert.isNull(yield* refStamp(root, "alias"));
      const folder = NodePath.join(root, "folder");
      NodeFS.mkdirSync(folder);
      assert.isNull(yield* refStamp(folder, "main"));
      NodeFS.mkdirSync(NodePath.join(folder, ".git"));
      assert.isNull(yield* refStamp(folder, "main"));
      const { seen, checkout } = counted();
      yield* checkout("main~0");
      yield* checkout("main~0");
      assert.strictEqual(seen.revParses, 2);
    }),
  );

  it.effect("does not keep an answer when the branch moved while Git ran", () =>
    Effect.gen(function* () {
      const answers = makeStampedAnswers<string>(() => Number.POSITIVE_INFINITY);
      const ask = (during: Effect.Effect<void>) =>
        answers(
          "main",
          refStamp(root, "main"),
          Effect.sync(() => git("rev-parse", "main")).pipe(Effect.tap(() => during)),
        );
      const first = yield* ask(Effect.sync(() => commitFile("b", 4096)));
      const second = yield* ask(Effect.void);
      assert.notStrictEqual(second, first);
      assert.strictEqual(second, git("rev-parse", "main"));
    }),
  );

  it.effect("knows when a checkout is relinked or gone", () =>
    Effect.gen(function* () {
      const linked = NodePath.join(scratch, "linked");
      git("worktree", "add", "--quiet", "-b", "side", linked);
      const before = yield* checkoutLinkStamp(linked);
      assert.isNotNull(before);
      commitFile("b", 4096);
      assert.strictEqual(yield* checkoutLinkStamp(linked), before);
      NodeFS.writeFileSync(NodePath.join(linked, ".git"), `gitdir: ${root}/.git\n`);
      const relinked = yield* checkoutLinkStamp(linked);
      assert.isNotNull(relinked);
      assert.notStrictEqual(relinked, before);
      NodeFS.rmSync(linked, { recursive: true });
      assert.isNull(yield* checkoutLinkStamp(linked));
    }),
  );
});

describe("isDriveShort", () => {
  it("takes more room to end than to start, and a failed reading changes nothing", () => {
    const gib = 1024 ** 3;
    assert.isTrue(isDriveShort(20 * gib - 1, false));
    assert.isFalse(isDriveShort(20 * gib, false));
    assert.isTrue(isDriveShort(22 * gib - 1, true));
    assert.isFalse(isDriveShort(22 * gib, true));
    assert.isTrue(isDriveShort(null, true));
    assert.isFalse(isDriveShort(null, false));
  });
});

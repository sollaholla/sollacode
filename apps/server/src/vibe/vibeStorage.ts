// @effect-diagnostics nodeBuiltinImport:off - Probe the actual Git checkout destination.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { NonNegativeInt, type VibeStorageCleanupResult } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { walkFolder } from "../project/ProjectFolderUsage.ts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { VibeGitRunner } from "./vibeGit.ts";

// All boards in the server share a managed worktrees root. Keep admission,
// checkout and retirement in one lane even for aliases and nested mounts.
// Never wait for this permit while holding the board mutation lock.
const disk = Semaphore.makeUnsafe(1);
export const withWorktreeDisk = Semaphore.withPermits(disk, 1);

export const worktreeDiskDirectory = (worktreesDir: string, root: string) =>
  NodePath.join(worktreesDir, NodePath.basename(root));

const GiB = 1024 ** 3;
const formatGiB = (bytes: number) => `${(bytes / GiB).toFixed(2)} GiB`;

// A missing repo bucket inherits its parent's volume. An unreadable mount or
// dangling symlink is different: never substitute the source repository.
export const destinationFreeBytes = (directory: string) =>
  Effect.tryPromise(async () => {
    let path = NodePath.resolve(directory);
    for (;;) {
      try {
        await NodeFSP.lstat(path);
        break;
      } catch (error) {
        const parent = NodePath.dirname(path);
        if (
          parent === path ||
          !(error instanceof Error && "code" in error && error.code === "ENOENT")
        )
          throw error;
        path = parent;
      }
    }
    const stats = await NodeFSP.statfs(path);
    const free = stats.bavail * stats.bsize;
    return Number.isFinite(free) && free >= 0 && stats.bsize > 0 ? free : null;
  }).pipe(
    Effect.timeout(Duration.seconds(15)),
    Effect.orElseSucceed(() => null),
  );

// Leave room to finish writes and avoid restarting a large build as soon as it stops.
export function builderDiskPause(free: number | null, reserve: number, running: boolean) {
  if (reserve === 0) return null;
  if (free === null)
    return running
      ? null
      : "Paused because Vibe cannot measure builder disk space. Vibe will retry automatically.";
  if (free >= (running ? reserve * 0.6 : reserve)) return null;
  return `Paused with ${formatGiB(free)} free. Vibe will retry automatically at ${formatGiB(reserve)} free. The workspace is preserved.`;
}

export function makeWorktreeBudget(
  git: Pick<VibeGitRunner, "run">,
  readFree = destinationFreeBytes,
) {
  // Cache immutable trees only. No walks of existing checkouts or dependencies.
  const sizes = new Map<string, number>();
  // An oversized tree or an unavailable object must not trigger another full
  // listing on each scheduler wake. Manual Retry always bypasses this delay.
  const failedUntil = new Map<string, number>();
  const estimate = Effect.fn("Vibe.estimateCheckout")(function* (
    root: string,
    branch: string,
    strict: boolean,
    polling: boolean,
  ) {
    const options = strict
      ? { timeoutMs: 30000, env: { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" } }
      : undefined;
    const rev = yield* git.run(
      root,
      ["rev-parse", "--verify", "--end-of-options", `${branch}^{tree}`],
      options,
    );
    const tree = rev.stdout.trim();
    if (rev.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tree)) return null;
    const key = strict ? "strict:" + tree : tree;
    const cached = sizes.get(key);
    if (cached !== undefined) return cached;
    if (strict && polling && (failedUntil.get(key) ?? 0) > (yield* Clock.currentTimeMillis))
      return null;
    const failed = Effect.gen(function* () {
      if (strict) {
        if (failedUntil.size >= 64) failedUntil.clear();
        failedUntil.set(key, (yield* Clock.currentTimeMillis) + 60000);
      }
      return null;
    });
    const listing = yield* git
      .run(root, ["ls-tree", "-r", "--format=%(objectsize)", tree], {
        ...options,
        maxOutputBytes: 8 * 1024 ** 2,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (
      !listing ||
      listing.exitCode !== 0 ||
      listing.stdoutTruncated ||
      (strict && listing.stdout.length > 8 * 1024 ** 2)
    )
      return yield* failed;
    let bytes = 0;
    let count = 0;
    const output = listing.stdout.trimEnd();
    for (let offset = 0; offset < output.length; ) {
      const end = output.indexOf("\n", offset);
      const size = output.slice(offset, end < 0 ? output.length : end);
      offset = end < 0 ? output.length : end + 1;
      if (strict) {
        if (++count > 500000 || !/^\d+$/u.test(size)) return yield* failed;
        if (count % 8192 === 0) yield* Effect.yieldNow;
      }
      if (size === "") continue;
      if (size === "-") {
        bytes += GiB;
        continue;
      }
      const length = Number(size);
      if (!Number.isSafeInteger(length) || length < 0) return yield* failed;
      bytes += Math.max(1, Math.ceil(length / 4096)) * 4096;
      if (strict && !Number.isSafeInteger(bytes)) return yield* failed;
    }
    if (sizes.size >= 64) sizes.clear();
    failedUntil.delete(key);
    sizes.set(key, bytes);
    return bytes;
  });

  return Effect.fn("Vibe.checkWorktreeBudget")(function* (input: {
    root: string;
    directory: string;
    branch: string;
    reserve: number;
    strict?: boolean;
    polling?: boolean;
  }) {
    if (input.reserve === 0) return null;
    const resume = "Vibe will retry automatically when space is available.";
    const free = yield* readFree(input.directory);
    if (free === null)
      return `Paused because Vibe cannot measure free space on the worktree volume. Check its mount and permissions. ${resume}`;
    const buffer = GiB / 4;
    if (!input.strict && free < input.reserve + buffer) {
      return `Paused with ${formatGiB(free)} free. Vibe needs ${formatGiB(input.reserve)} in reserve plus checkout space and a 256 MiB working buffer. ${resume}`;
    }
    const bytes = yield* estimate(input.root, input.branch, !!input.strict, !!input.polling).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (input.strict && bytes === null)
      return "Cannot safely estimate checkout size. Check Git objects, submodules and tree size, then Retry.";
    // Older Git versions and oversized listings get a conservative allowance.
    const required = input.reserve + buffer + (bytes ?? GiB);
    const latest = yield* readFree(input.directory);
    if (latest !== null && latest >= required) return null;
    return `Paused because ${latest === null ? "free space is unknown" : `only ${formatGiB(latest)} is free`} on the worktree volume. Free up space for ${formatGiB(required)} including the checkout, working buffer and reserve. ${resume}`;
  });
}

// Keep potentially expensive walks out of the checkout semaphore. All clients
// share two workers and a single deadline per inspection.
const walkers = Semaphore.makeUnsafe(2);
type UsageRow = NonNullable<VibeStorageCleanupResult["usage"]>[number];
export const measureWorktrees = Effect.fn("Vibe.measureWorktrees")(function* (
  directory: string,
  rows: ReadonlyArray<Omit<UsageRow, "bytes">>,
) {
  const platform = yield* HostProcessPlatform;
  const free = yield* destinationFreeBytes(directory);
  const entries = rows.slice(0, 128);
  const measured = new Map<string, number>();
  yield* Effect.forEach(
    entries,
    ({ worktreePath }) =>
      walkFolder({
        root: worktreePath,
        skip: [],
        known: [],
        measure: platform === "win32" ? "apparent" : "allocated",
      }).pipe(
        Effect.tap(({ bytes, unreadable }) =>
          Effect.sync(() => {
            if (!unreadable && Number.isSafeInteger(bytes) && bytes >= 0)
              measured.set(worktreePath, bytes);
          }),
        ),
        Effect.ignore,
        Semaphore.withPermits(walkers, 1),
      ),
    { concurrency: 2, discard: true },
  ).pipe(Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.void }));
  return {
    freeBytes: free === null ? null : NonNegativeInt.make(free),
    usageTruncated: rows.length > entries.length,
    usage: entries
      .map((entry): UsageRow => {
        const bytes = measured.get(entry.worktreePath);
        return { ...entry, bytes: bytes === undefined ? null : NonNegativeInt.make(bytes) };
      })
      .sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1)),
  };
});

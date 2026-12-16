// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";

import * as ServerConfig from "./config.ts";

/**
 * The desktop app points the backend's `NODE_COMPILE_CACHE` at
 * `<Solla home>/caches/node-compile-cache` (see `DesktopBackendConfiguration`).
 * Node keeps one `<version>-<arch>-<V8 tag>-<uid>` folder per runtime under it
 * and never evicts entries, so this module bounds it from the server side.
 */
export const NODE_COMPILE_CACHE_DIR_SEGMENTS = ["caches", "node-compile-cache"] as const;

/**
 * Size limit for the running runtime's cache folder. The server bundle's own
 * cache is a few tens of MB; anything far beyond that is foreign writes or
 * churn, and the cache is fully regenerable, so it is wiped rather than trimmed.
 */
export const NODE_COMPILE_CACHE_MAX_BYTES = 256 * 1024 * 1024;

/** Kept off the cold-start path: removing a large stale folder is a lot of I/O. */
const NODE_COMPILE_CACHE_SWEEP_DELAY = Duration.minutes(1);

/** Folders being removed are renamed to this prefix first, so removal is never half-visible. */
const TOMBSTONE_PREFIX = ".pruning-";

export interface NodeCompileCachePruneResult {
  readonly removedEntries: number;
  /** Entries that could not be renamed or removed (in use on Windows, raced). Retried next start. */
  readonly skippedEntries: number;
  /** Bytes in the active folder when it was measured, capped at just past the limit. */
  readonly activeBytes: number;
  readonly wipedActive: boolean;
}

export class NodeCompileCachePruneError extends Schema.TaggedErrorClass<NodeCompileCachePruneError>()(
  "NodeCompileCachePruneError",
  {
    cacheRoot: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Node compile cache pruning failed for ${this.cacheRoot}.`;
  }
}

export function nodeCompileCacheRoot(baseDir: string): string {
  return NodePath.join(baseDir, ...NODE_COMPILE_CACHE_DIR_SEGMENTS);
}

function errorCode(cause: unknown): string | undefined {
  return typeof cause === "object" && cause !== null && "code" in cause
    ? String((cause as { readonly code?: unknown }).code)
    : undefined;
}

function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const a = NodePath.resolve(left);
  const b = NodePath.resolve(right);
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

let tombstoneSequence = 0;

/** Names read per pass, and unlinks in flight at once, while emptying a folder. */
const REMOVE_BATCH_SIZE = 512;
const REMOVE_CONCURRENCY = 2;

/**
 * Deletes `target` without following links. A folder is emptied a small batch
 * at a time: one recursive `rm` of a 350k-file folder queues every unlink on
 * libuv's four-thread pool and stalls the server's other file I/O for seconds.
 */
async function removeTree(target: string): Promise<void> {
  let stats;
  try {
    stats = await NodeFSP.lstat(target);
  } catch (cause) {
    if (errorCode(cause) === "ENOENT") return;
    throw cause;
  }
  if (!stats.isDirectory()) {
    await NodeFSP.rm(target, { force: true });
    return;
  }
  for (;;) {
    // Re-read from the start each pass: deleting while iterating can skip names.
    const names: Array<string> = [];
    const directory = await NodeFSP.opendir(target, { bufferSize: 64 });
    try {
      for await (const entry of directory) {
        names.push(entry.name);
        if (names.length >= REMOVE_BATCH_SIZE) break;
      }
    } finally {
      await directory.close().catch(() => undefined);
    }
    if (names.length === 0) break;
    for (let index = 0; index < names.length; index += REMOVE_CONCURRENCY) {
      await Promise.all(
        names
          .slice(index, index + REMOVE_CONCURRENCY)
          .map((name) => removeTree(NodePath.join(target, name))),
      );
    }
  }
  await NodeFSP.rmdir(target);
}

/**
 * Renames `name` inside `root` to a tombstone, then deletes the tombstone.
 * The rename is atomic, so a server starting concurrently sees either the old
 * folder or none at all. Never follows links: `rm` removes a link, not its target.
 */
async function removeEntry(root: string, name: string): Promise<boolean> {
  let target = NodePath.join(root, name);
  if (!name.startsWith(TOMBSTONE_PREFIX)) {
    const tombstone = NodePath.join(
      root,
      `${TOMBSTONE_PREFIX}${name}-${process.pid}-${tombstoneSequence++}`,
    );
    try {
      await NodeFSP.rename(target, tombstone);
    } catch (cause) {
      // ENOENT: another server already took it. EPERM/EBUSY: open on Windows.
      if (errorCode(cause) === "ENOENT") return true;
      return false;
    }
    target = tombstone;
  }
  try {
    await removeTree(target);
    return true;
  } catch {
    // The tombstone is swept on a later start.
    return false;
  }
}

/** Sums regular-file sizes in `dir`, stopping as soon as the total passes `limit`. */
async function measureUpTo(dir: string, limit: number): Promise<number> {
  let total = 0;
  let directory;
  try {
    directory = await NodeFSP.opendir(dir, { bufferSize: 64 });
  } catch (cause) {
    if (errorCode(cause) === "ENOENT") return 0;
    throw cause;
  }
  try {
    for await (const entry of directory) {
      if (!entry.isFile()) continue;
      try {
        total += (await NodeFSP.lstat(NodePath.join(dir, entry.name))).size;
      } catch (cause) {
        if (errorCode(cause) !== "ENOENT") throw cause;
      }
      if (total > limit) return total;
    }
  } finally {
    await directory.close().catch(() => undefined);
  }
  return total;
}

/**
 * Removes every entry of `cacheRoot` except the running runtime's folder
 * (`activeDir`), then wipes that folder if it holds more than `maxBytes`.
 *
 * Does nothing unless `activeDir` sits directly inside `cacheRoot`: the server
 * prunes only a cache it is using, at the path Solla itself configures. A wiped
 * active folder is recreated empty so this process's exit flush still lands.
 */
export async function pruneNodeCompileCache(input: {
  readonly cacheRoot: string;
  readonly activeDir: string | undefined;
  readonly maxBytes: number;
  readonly platform: NodeJS.Platform;
}): Promise<NodeCompileCachePruneResult | null> {
  const platform = input.platform;
  if (
    input.activeDir === undefined ||
    !samePath(NodePath.dirname(input.activeDir), input.cacheRoot, platform)
  ) {
    return null;
  }
  const activeName = NodePath.basename(input.activeDir);

  let entries: ReadonlyArray<string>;
  try {
    entries = await NodeFSP.readdir(input.cacheRoot);
  } catch (cause) {
    if (errorCode(cause) === "ENOENT") {
      return { removedEntries: 0, skippedEntries: 0, activeBytes: 0, wipedActive: false };
    }
    throw cause;
  }

  let removedEntries = 0;
  let skippedEntries = 0;
  for (const name of entries) {
    const isActive =
      platform === "win32" ? name.toLowerCase() === activeName.toLowerCase() : name === activeName;
    if (isActive) continue;
    if (await removeEntry(input.cacheRoot, name)) removedEntries += 1;
    else skippedEntries += 1;
  }

  const activeBytes = await measureUpTo(input.activeDir, input.maxBytes);
  let wipedActive = false;
  if (activeBytes > input.maxBytes) {
    wipedActive = await removeEntry(input.cacheRoot, activeName);
    if (wipedActive) await NodeFSP.mkdir(input.activeDir, { recursive: true });
    else skippedEntries += 1;
  }

  return { removedEntries, skippedEntries, activeBytes, wipedActive };
}

/** One sweep a minute after startup. Only the server writes the cache now, so it grows only across updates. */
export const startNodeCompileCacheRetention = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcessPlatform;
  const cacheRoot = nodeCompileCacheRoot(config.baseDir);
  yield* Effect.sleep(NODE_COMPILE_CACHE_SWEEP_DELAY);
  const activeDir = NodeModule.getCompileCacheDir();
  const result = yield* Effect.tryPromise({
    try: () =>
      pruneNodeCompileCache({
        cacheRoot,
        activeDir,
        maxBytes: NODE_COMPILE_CACHE_MAX_BYTES,
        platform,
      }),
    catch: (cause) => new NodeCompileCachePruneError({ cacheRoot, cause }),
  });
  if (result === null && activeDir !== undefined) {
    // A cache set up outside Solla (or a path-form mismatch) is left alone;
    // say so, or an unbounded cache would go unnoticed.
    yield* Effect.logInfo("node compile cache is outside the Solla cache folder; not pruned", {
      cacheRoot,
      activeDir,
    });
  }
  if (
    result !== null &&
    (result.removedEntries > 0 || result.skippedEntries > 0 || result.wipedActive)
  ) {
    yield* Effect.logInfo("node compile cache pruned", { cacheRoot, ...result });
  }
}).pipe(
  Effect.catch((error) =>
    Effect.logWarning("node compile cache pruning failed", {
      cacheRoot: error.cacheRoot,
      cause: error.cause,
    }),
  ),
);

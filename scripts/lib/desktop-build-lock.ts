// @effect-diagnostics nodeBuiltinImport:off - A cross-process lock between build scripts run by plain node.
// @effect-diagnostics globalDate:off - Lock ages are wall-clock times shared with other processes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

/**
 * Serializes the one part of a desktop build that writes shared files.
 *
 * `vp run build:desktop` writes `apps/desktop/dist-electron`,
 * `apps/server/dist` and `apps/web/dist` inside the checkout, and the brand
 * step then rewrites `apps/server/dist/client`. Every build copies those into
 * its own temporary stage, and from there on (electron-builder, signing, the
 * installer) it works only in that stage and its own output directory. So two
 * builds — a Mac zip and a Windows installer, say — can run at once if only
 * the build-and-copy phase is taken in turns. This lock is that turn.
 *
 * A directory is the lock because `mkdir` is atomic. Its `owner.json` names
 * the holder, so a lock left behind by a build that died is taken over: when
 * that process is gone, or the lock is older than any real build phase.
 */

export interface DesktopBuildLockOwner {
  readonly pid: number;
  readonly host: string;
  readonly platform: string;
  readonly startedAt: string;
}

export class DesktopBuildLockTimeoutError extends Data.TaggedError("DesktopBuildLockTimeoutError")<{
  readonly lockDir: string;
  readonly holder: DesktopBuildLockOwner | null;
  readonly waitedMs: number;
}> {
  override get message(): string {
    const holder = this.holder
      ? `pid ${this.holder.pid} (${this.holder.platform}, since ${this.holder.startedAt})`
      : "an unknown build";
    return `Timed out after ${Math.round(this.waitedMs / 1000)}s waiting for ${holder} to finish its build phase. Remove ${this.lockDir} if no build is running.`;
  }
}

export interface DesktopBuildLockOptions {
  readonly lockDir: string;
  readonly platform: string;
  /** A lock older than this is a build that died without letting go. */
  readonly staleAfterMs?: number;
  readonly pollMs?: number;
  readonly timeoutMs?: number;
  readonly pid?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly now?: () => number;
}

export const DESKTOP_BUILD_LOCK_DIRNAME = ".desktop-build.lock";
const OWNER_FILE = "owner.json";
const DEFAULT_STALE_AFTER_MS = 20 * 60 * 1000;
const DEFAULT_POLL_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

/** The lock every desktop build in one checkout shares. */
export function desktopBuildLockDir(repoRoot: string): string {
  return NodePath.join(repoRoot, "release", DESKTOP_BUILD_LOCK_DIRNAME);
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOwner(lockDir: string): DesktopBuildLockOwner | null {
  try {
    const parsed: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(lockDir, OWNER_FILE), "utf8"),
    );
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      typeof (parsed as DesktopBuildLockOwner).pid === "number" &&
      typeof (parsed as DesktopBuildLockOwner).startedAt === "string"
    ) {
      return parsed as DesktopBuildLockOwner;
    }
  } catch {
    // Missing or half-written: the holder may be between mkdir and writing it.
  }
  return null;
}

function lockAgeMs(lockDir: string, owner: DesktopBuildLockOwner | null, now: number): number {
  const startedAt = owner ? Date.parse(owner.startedAt) : Number.NaN;
  if (Number.isFinite(startedAt)) return now - startedAt;
  try {
    return now - NodeFS.statSync(lockDir).mtimeMs;
  } catch {
    return 0;
  }
}

type AttemptResult =
  | { readonly _tag: "Acquired"; readonly owner: DesktopBuildLockOwner }
  | { readonly _tag: "Held"; readonly holder: DesktopBuildLockOwner | null };

/** One try at the lock, taking over a lock its holder abandoned. */
export function tryAcquireDesktopBuildLock(options: DesktopBuildLockOptions): AttemptResult {
  const now = options.now ?? Date.now;
  const alive = options.isProcessAlive ?? isProcessAlive;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const owner: DesktopBuildLockOwner = {
    pid: options.pid ?? process.pid,
    host: NodeOS.hostname(),
    platform: options.platform,
    startedAt: new Date(now()).toISOString(),
  };
  NodeFS.mkdirSync(NodePath.dirname(options.lockDir), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      NodeFS.mkdirSync(options.lockDir);
      NodeFS.writeFileSync(NodePath.join(options.lockDir, OWNER_FILE), JSON.stringify(owner));
      return { _tag: "Acquired", owner };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = readOwner(options.lockDir);
    const abandoned =
      (holder !== null && holder.host === owner.host && !alive(holder.pid)) ||
      lockAgeMs(options.lockDir, holder, now()) > staleAfterMs;
    if (!abandoned) return { _tag: "Held", holder };
    if (!takeOverAbandonedLock(options.lockDir, holder, owner.pid)) {
      return { _tag: "Held", holder: readOwner(options.lockDir) };
    }
  }
  return { _tag: "Held", holder: readOwner(options.lockDir) };
}

function sameOwner(
  left: DesktopBuildLockOwner | null,
  right: DesktopBuildLockOwner | null,
): boolean {
  if (left === null || right === null) return left === right;
  return left.pid === right.pid && left.startedAt === right.startedAt && left.host === right.host;
}

/**
 * Moves an abandoned lock out of the way. A rename is atomic, so when two
 * builds both find the same lock abandoned only one moves it; and a build that
 * moved a lock someone else had just taken (between its look and its move)
 * puts it back instead of deleting a live lock.
 */
function takeOverAbandonedLock(
  lockDir: string,
  abandoned: DesktopBuildLockOwner | null,
  pid: number,
): boolean {
  const tombstone = `${lockDir}.stale-${pid}-${Date.now()}`;
  try {
    NodeFS.renameSync(lockDir, tombstone);
  } catch (error) {
    // Already moved by another build: look again.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  if (!sameOwner(readOwner(tombstone), abandoned)) {
    try {
      NodeFS.renameSync(tombstone, lockDir);
      return false;
    } catch {
      // Someone holds a newer lock already; the moved one is not needed.
    }
  }
  NodeFS.rmSync(tombstone, { recursive: true, force: true });
  return true;
}

/** Lets go, unless a later build already took the lock over as abandoned. */
export function releaseDesktopBuildLock(lockDir: string, owner: DesktopBuildLockOwner): void {
  const holder = readOwner(lockDir);
  if (holder === null || (holder.pid === owner.pid && holder.startedAt === owner.startedAt)) {
    NodeFS.rmSync(lockDir, { recursive: true, force: true });
  }
}

/**
 * Holds the desktop build lock for the enclosing scope, waiting for another
 * build's build phase to finish first.
 */
export const desktopBuildLock = (options: DesktopBuildLockOptions) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const now = options.now ?? Date.now;
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
      const waitStarted = now();
      let announced = false;
      while (true) {
        const result = yield* Effect.sync(() => tryAcquireDesktopBuildLock(options));
        if (result._tag === "Acquired") return result.owner;
        if (!announced) {
          announced = true;
          const holder = result.holder;
          yield* Effect.log(
            `[desktop-artifact] Waiting for another build's build phase to finish (${
              holder ? `pid ${holder.pid}, ${holder.platform}` : "starting"
            })...`,
          );
        }
        const waitedMs = now() - waitStarted;
        if (waitedMs > timeoutMs) {
          return yield* new DesktopBuildLockTimeoutError({
            lockDir: options.lockDir,
            holder: result.holder,
            waitedMs,
          });
        }
        yield* Effect.sleep(pollMs);
      }
    }),
    (owner) => Effect.sync(() => releaseDesktopBuildLock(options.lockDir, owner)),
  );

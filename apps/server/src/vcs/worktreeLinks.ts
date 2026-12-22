// @effect-diagnostics nodeBuiltinImport:off - Finds and unlinks folder links with plain Node file calls.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { abortsWindowsPath } from "../pathSecurity.ts";

/**
 * Git for Windows treats a directory junction as an ordinary folder, so
 * `git worktree remove` empties whatever a junction inside the worktree points
 * at, such as the main checkout's packages. Everything here takes those links
 * out of the way first and puts them back when the worktree stays.
 */

/** A folder link taken out of a worktree, and where it pointed. */
export interface WorktreeLink {
  readonly path: string;
  readonly target: string;
}

/** Why a worktree was kept: its folder links could not all be found and detached. */
export class WorktreeLinksError extends Schema.TaggedErrorClass<WorktreeLinksError>()(
  "WorktreeLinksError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export const isWorktreeLinksError = Schema.is(WorktreeLinksError);

/** Deletes one folder link without touching its target. Tests replace it with a link that will not go away. */
export const UnlinkFolderLink = Context.Reference<(path: string) => Promise<void>>(
  "@t3tools/server/vcs/worktreeLinks/UnlinkFolderLink",
  { defaultValue: () => NodeFSP.unlink },
);

/** Matches the time limit of Vibe's Git commands: the scan can run under the board's lock. */
const DETACH_TIMEOUT_MS = 120_000;
const FOLDERS_AT_ONCE = 16;

const errorCode = (cause: unknown) => (cause as NodeJS.ErrnoException | null)?.code ?? "unknown";

const isInside = (folder: string, target: string) => {
  const relative = NodePath.relative(folder, target);
  return !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

/**
 * The folder links under `worktree` that lead out of it. Relative links are
 * left out: a junction always stores an absolute target, and Git unlinks real
 * symlinks itself. So are links to files, and links back into the worktree,
 * which only lead to what is being deleted anyway.
 */
async function findOutsideLinks(
  worktree: string,
  signal: AbortSignal,
): Promise<ReadonlyArray<WorktreeLink>> {
  const kept = (path: string, problem: string, cause?: unknown) =>
    new WorktreeLinksError({
      detail: `Could not check ${NodePath.relative(worktree, path) || "the worktree folder"} for folder links (${problem}), so the worktree was kept.`,
      ...(cause === undefined ? {} : { cause }),
    });
  const roots = [worktree, await NodeFSP.realpath(worktree)];
  const links: Array<WorktreeLink> = [];

  const inspectLink = async (path: string) => {
    let target: string;
    try {
      target = await NodeFSP.readlink(path);
    } catch (cause) {
      if (errorCode(cause) === "ENOENT") return;
      // Not a link Node can read, such as a mounted volume. Git would enter it.
      const isFolder = await NodeFSP.lstat(path).then(
        (stat) => stat.isDirectory() || stat.isSymbolicLink(),
        () => true,
      );
      if (isFolder) throw kept(path, errorCode(cause), cause);
      return;
    }
    if (!NodePath.isAbsolute(target) || roots.some((root) => isInside(root, target))) return;
    const isFile = await NodeFSP.stat(path).then(
      (stat) => !stat.isDirectory(),
      () => false,
    );
    if (!isFile) links.push({ path, target });
  };

  const pending = [worktree];
  while (pending.length > 0) {
    signal.throwIfAborted();
    const found: Array<string> = [];
    await Promise.all(
      pending.splice(-FOLDERS_AT_ONCE).map(async (folder) => {
        const entries = await NodeFSP.readdir(folder, { withFileTypes: true }).catch((cause) => {
          // A program that is still closing down can delete a folder under us.
          if (folder !== worktree && errorCode(cause) === "ENOENT") return [];
          throw kept(folder, errorCode(cause), cause);
        });
        for (const entry of entries) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const path = NodePath.join(folder, entry.name);
          if (abortsWindowsPath(entry.name))
            throw kept(folder, "it holds a folder name that is not safe to open");
          if (entry.isDirectory()) pending.push(path);
          else found.push(path);
        }
      }),
    );
    while (found.length > 0) {
      signal.throwIfAborted();
      await Promise.all(found.splice(-FOLDERS_AT_ONCE).map(inspectLink));
    }
  }
  return links;
}

/**
 * Detaches every folder link leading out of `worktree` and returns them. Finds
 * them all before touching the first, and puts back what it detached when it
 * fails or is stopped, so a kept worktree is left as it was. Anything but a
 * linked Git worktree is left alone; Git refuses to remove those.
 */
export async function detachWorktreeLinks(
  worktree: string,
  options: {
    readonly signal: AbortSignal;
    readonly unlink: (path: string) => Promise<void>;
  },
): Promise<ReadonlyArray<WorktreeLink>> {
  const { signal, unlink } = options;
  const dotGit = await NodeFSP.lstat(NodePath.join(worktree, ".git")).catch((cause) => {
    if (["ENOENT", "ENOTDIR"].includes(errorCode(cause))) return null;
    throw cause;
  });
  if (!dotGit?.isFile()) return [];
  const links = await findOutsideLinks(worktree, signal);
  const detached: Array<WorktreeLink> = [];
  try {
    for (const link of links) {
      signal.throwIfAborted();
      try {
        // Never a recursive delete: `unlink` fails on a real folder, so a link
        // swapped for one cannot be emptied.
        await unlink(link.path);
      } catch (cause) {
        throw new WorktreeLinksError({
          detail: `Could not detach the folder link ${NodePath.relative(worktree, link.path)} (${errorCode(cause)}), so the worktree was kept.`,
          cause,
        });
      }
      detached.push(link);
    }
    signal.throwIfAborted();
  } catch (cause) {
    await restoreWorktreeLinks(detached);
    throw cause;
  }
  return detached;
}

/**
 * Puts detached links back and returns the ones it could not. A link whose
 * parent folder is gone, or whose place is taken, needs no restoring.
 */
export async function restoreWorktreeLinks(
  links: ReadonlyArray<WorktreeLink>,
): Promise<ReadonlyArray<WorktreeLink>> {
  const failed: Array<WorktreeLink> = [];
  for (const link of links) {
    try {
      // A junction needs no special rights but cannot point at a network share.
      await NodeFSP.symlink(
        link.target,
        link.path,
        link.target.startsWith("\\\\") ? "dir" : "junction",
      );
    } catch (cause) {
      if (!["ENOENT", "EEXIST"].includes(errorCode(cause))) failed.push(link);
    }
  }
  return failed;
}

/**
 * Runs `remove`, a `git worktree remove` of `worktree`, with the folder links
 * that lead out of the worktree detached first. `remove` does not run when a
 * link cannot be detached. When Git leaves the worktree in place, its links are
 * put back. On macOS and Linux this is just `remove`.
 */
export const withWorktreeLinksDetached = Effect.fn("withWorktreeLinksDetached")(function* <A, E, R>(
  worktree: string,
  remove: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | WorktreeLinksError, R> {
  if ((yield* HostProcessPlatform) !== "win32") return yield* remove;
  const unlink = yield* UnlinkFolderLink;
  return yield* Effect.acquireUseRelease(
    Effect.interruptible(
      Effect.tryPromise({
        try: (signal) =>
          detachWorktreeLinks(worktree, {
            unlink,
            signal: AbortSignal.any([signal, AbortSignal.timeout(DETACH_TIMEOUT_MS)]),
          }),
        catch: (cause) =>
          isWorktreeLinksError(cause)
            ? cause
            : new WorktreeLinksError({
                detail:
                  (cause as Error | null)?.name === "TimeoutError"
                    ? "Checking the worktree for folder links took too long, so the worktree was kept."
                    : `Could not check the worktree for folder links (${errorCode(cause)}), so the worktree was kept.`,
                cause,
              }),
      }),
    ),
    () => remove,
    (links) =>
      Effect.gen(function* () {
        if (links.length === 0) return;
        const kept = yield* Effect.promise(() =>
          NodeFSP.lstat(NodePath.join(worktree, ".git")).then(
            () => true,
            () => false,
          ),
        );
        if (!kept) return;
        const failed = yield* Effect.promise(() => restoreWorktreeLinks(links));
        if (failed.length > 0)
          yield* Effect.logWarning("git.worktree.links_not_restored", {
            worktree,
            count: failed.length,
            first: failed[0]!.path,
          });
      }),
  );
});

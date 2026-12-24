// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { sameVibeWorkspacePath } from "@t3tools/shared/vibe";

import { formatVibeDirectoryIdentity, sameVibeDirectoryIdentity } from "./fileIdentity.ts";
import { detectVibeWorkspace, type VibeGitRunner, type VibeWorkspaceDetection } from "./vibeGit.ts";

const VIBE_REPOSITORY_FS_TIMEOUT_MS = 15_000;

export const checkVibeRepository = Effect.fn("checkVibeRepository")(function* (
  git: VibeGitRunner,
  directory: string,
  isForbidden: (path: string) => boolean,
): Effect.fn.Return<VibeWorkspaceDetection> {
  const forbidden = {
    kind: "folder",
    reason: "Choose a Git repository in a workspace directory.",
    setupBlocked: true,
  } as const;
  if (isForbidden(directory)) return forbidden;
  const canonical = yield* Effect.tryPromise(() => NodeFSP.realpath(directory)).pipe(
    Effect.timeout(Duration.millis(VIBE_REPOSITORY_FS_TIMEOUT_MS)),
    Effect.result,
  );
  if (canonical._tag === "Failure") {
    return {
      kind: "folder",
      reason: "That folder does not exist or cannot be accessed on this host.",
    };
  }
  if (isForbidden(canonical.success)) {
    return forbidden;
  }
  const stat = yield* Effect.tryPromise(() => NodeFSP.stat(canonical.success)).pipe(
    Effect.timeout(Duration.millis(VIBE_REPOSITORY_FS_TIMEOUT_MS)),
    Effect.result,
  );
  if (stat._tag === "Failure" || !stat.success.isDirectory()) {
    return { kind: "folder", reason: "Choose a directory inside a Git repository." };
  }
  const detection = yield* detectVibeWorkspace(git, canonical.success).pipe(
    Effect.orElseSucceed(
      (): VibeWorkspaceDetection => ({
        kind: "folder",
        reason:
          "Git could not check this directory. Check that Git is available and that you can access the repository.",
      }),
    ),
  );
  if (!detection.repositoryRoot) {
    return detection;
  }
  const canonicalRepoRoot = yield* Effect.tryPromise(() =>
    NodeFSP.realpath(detection.repositoryRoot!),
  ).pipe(
    Effect.timeout(Duration.millis(VIBE_REPOSITORY_FS_TIMEOUT_MS)),
    Effect.orElseSucceed(() => NodePath.resolve(detection.repositoryRoot!)),
  );
  if (isForbidden(detection.repositoryRoot) || isForbidden(canonicalRepoRoot)) {
    return forbidden;
  }
  return { ...detection, repositoryRoot: canonicalRepoRoot };
});

const skippedDirectories = new Set([
  "node_modules",
  "build",
  "dist",
  "out",
  "target",
  "coverage",
  "vendor",
]);

/** Read at most 32 directories, three levels down, without following symlinks. */
export async function findNestedVibeRepositories(root: string): Promise<ReadonlyArray<string>> {
  const pending = [{ directory: root, depth: 0 }];
  const candidates: string[] = [];
  for (let index = 0; index < pending.length && candidates.length < 12; index += 1) {
    const next = pending[index];
    if (!next) break;
    const { directory, depth } = next;
    const entries = await NodeFSP.opendir(directory).catch(() => null);
    if (!entries) continue;
    let count = 0;
    // Probe .git separately, including linked worktree gitfiles.
    const gitEntry = await NodeFSP.lstat(NodePath.join(directory, ".git")).catch(() => null);
    if (gitEntry?.isDirectory() || gitEntry?.isFile()) candidates.push(directory);
    try {
      for await (const entry of entries) {
        if (++count > 64 || depth >= 3 || pending.length >= 32) break;
        if (
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          !skippedDirectories.has(entry.name)
        ) {
          pending.push({ directory: NodePath.join(directory, entry.name), depth: depth + 1 });
        }
      }
    } catch {
      // The directory may disappear while the dialog is open.
    }
  }
  return candidates.sort();
}

/** Check existing parents as well so a missing file below an escaping symlink is rejected. */
export const validateVibeWorkflowContainment = Effect.fn("validateVibeWorkflowContainment")(
  function* (root: string, files: ReadonlyArray<string>) {
    return yield* Effect.tryPromise(async () => {
      const canonicalRoot = await NodeFSP.realpath(root);
      if (!(await NodeFSP.stat(canonicalRoot)).isDirectory()) {
        return "The working directory is unavailable on this host.";
      }
      for (const file of files) {
        let candidate = NodePath.join(canonicalRoot, file);
        while (candidate !== canonicalRoot) {
          try {
            await NodeFSP.lstat(candidate);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            candidate = NodePath.dirname(candidate);
            continue;
          }
          const canonical = await NodeFSP.realpath(candidate);
          const relative = NodePath.relative(canonicalRoot, canonical);
          if (
            relative === ".." ||
            relative.startsWith(`..${NodePath.sep}`) ||
            NodePath.isAbsolute(relative)
          ) {
            return `Workflow file path "${file}" resolves outside the working directory.`;
          }
          break;
        }
      }
      return null;
    }).pipe(
      Effect.timeout(Duration.millis(VIBE_REPOSITORY_FS_TIMEOUT_MS)),
      Effect.orElseSucceed(
        () => "Could not verify the workflow file paths in the working directory.",
      ),
    );
  },
);

/** Resolve a host directory without requiring it to be a Git checkout. */
export const resolveVibeDirectory = Effect.fn("resolveVibeDirectory")(function* (
  path: string,
  isForbidden: (path: string) => boolean,
) {
  if (isForbidden(path)) return null;
  return yield* Effect.tryPromise(async () => {
    const canonical = await NodeFSP.realpath(path);
    if (isForbidden(canonical) || !(await NodeFSP.stat(canonical)).isDirectory()) return null;
    return canonical;
  }).pipe(
    Effect.timeout(Duration.millis(VIBE_REPOSITORY_FS_TIMEOUT_MS)),
    Effect.orElseSucceed(() => null),
  );
});

/** How long a folder answer may be reused. Short, because one scheduler pass can take a minute. */
export const VIBE_DIRECTORY_REUSE_MS = 2_000;

/** Folders already resolved in one scheduler pass, by the path that was asked for. */
export type VibeResolvedDirectories = Map<
  string,
  { readonly at: number; readonly canonical: string }
>;

/**
 * `resolveVibeDirectory`, answered from `resolved` while its answer is fresh.
 * Give each scheduler pass its own map. Only folders that were found are kept,
 * so one that appears during the pass is seen by the next caller.
 */
export const resolveVibeDirectoryOnce = Effect.fnUntraced(function* (
  path: string,
  isForbidden: (path: string) => boolean,
  resolved: VibeResolvedDirectories | undefined,
) {
  if (resolved === undefined) return yield* resolveVibeDirectory(path, isForbidden);
  const now = yield* Clock.currentTimeMillis;
  const known = resolved.get(path);
  if (known && now - known.at < VIBE_DIRECTORY_REUSE_MS) return known.canonical;
  const canonical = yield* resolveVibeDirectory(path, isForbidden);
  if (canonical === null) resolved.delete(path);
  else resolved.set(path, { at: now, canonical });
  return canonical;
});

/**
 * Pin the approved directory and its Git metadata entry across scheduling and retries.
 * Compare a saved value with `sameVibeDirectoryIdentity`, since a restart can change it.
 */
export const vibeDirectoryIdentity = Effect.fn("vibeDirectoryIdentity")(function* (
  path: string,
  isForbidden: (path: string) => boolean,
) {
  const canonical = yield* resolveVibeDirectory(path, isForbidden);
  if (!canonical || !sameVibeWorkspacePath(canonical, path)) return null;
  return yield* Effect.tryPromise(async () => {
    const root = await NodeFSP.lstat(canonical, { bigint: true });
    if (!root.isDirectory()) return null;
    const dotGit = NodePath.join(canonical, ".git");
    const metadata = await NodeFSP.lstat(dotGit, { bigint: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      },
    );
    if (metadata?.isSymbolicLink()) return null;
    if (metadata?.isFile()) {
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
      const file = await NodeFSP.open(dotGit, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const opened = await file.stat({ bigint: true });
        if (!opened.isFile() || opened.dev !== metadata.dev || opened.ino !== metadata.ino)
          return null;
        const buffer = Buffer.alloc(4097);
        const { bytesRead } = await file.read(buffer);
        if (bytesRead >= buffer.length) return null;
        const gitdir = /^gitdir: ([^\r\n]+)/u.exec(
          buffer.subarray(0, bytesRead).toString("utf8"),
        )?.[1];
        if (!gitdir) return null;
        const target = await NodeFSP.realpath(NodePath.resolve(canonical, gitdir));
        const stat = await NodeFSP.stat(target, { bigint: true });
        if (!stat.isDirectory()) return null;
        return formatVibeDirectoryIdentity([root, metadata, stat]);
      } finally {
        await file.close();
      }
    }
    return formatVibeDirectoryIdentity(metadata ? [root, metadata] : [root]);
  }).pipe(
    Effect.timeout(Duration.millis(VIBE_REPOSITORY_FS_TIMEOUT_MS)),
    Effect.orElseSucceed(() => null),
  );
});

/** Confirm the approved directory still owns the workflow paths at execution time. */
export const validateVibeDeployExecution = Effect.fn("validateVibeDeployExecution")(function* (
  root: string,
  execution: { readonly identity: string; readonly workflowFiles: ReadonlyArray<string> },
  identityFor: (root: string) => Effect.Effect<string | null>,
) {
  const identityError =
    "The approved deploy directory has moved, changed identity, or is no longer allowed.";
  const identity = yield* identityFor(root);
  if (!identity || !sameVibeDirectoryIdentity(execution.identity, identity)) return identityError;
  const invalid = yield* validateVibeWorkflowContainment(root, execution.workflowFiles);
  if (invalid) return invalid;
  return (yield* identityFor(root)) === identity ? null : identityError;
});

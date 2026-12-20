// @effect-diagnostics nodeBuiltinImport:off - Guard Git metadata and hold the native index lock during initial import.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { makeKeyedSemaphore } from "../keyedSemaphore.ts";
import type { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import {
  normalizeWorktreePathKey,
  VibeGitError,
  type VibeGitRunner,
  type VibeWorkspaceDetection,
} from "./vibeGit.ts";
import { checkVibeRepository, resolveVibeDirectory } from "./vibeRepository.ts";
import { excludeVibeBaselinePath } from "./vibeWorktreeCaches.ts";

const isVibeGitError = Schema.is(VibeGitError);
const statEntry = (path: string) =>
  NodeFSP.lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });

// Even a malformed .git file or a repository beyond a discovery boundary
// means we cannot safely decide to create a nested repository.
async function hasMetadata(root: string) {
  for (let path = root; ; path = NodePath.dirname(path)) {
    if (await statEntry(NodePath.join(path, ".git"))) return true;
    if (NodePath.dirname(path) === path) return false;
  }
}

const setupError = (detail: string) =>
  new VibeGitError({ operation: "Preparing Vibe repository", detail });

const initializeBranch = Effect.fn("Vibe.initializeBranch")(function* (
  git: VibeGitRunner,
  root: string,
) {
  const metadata = NodePath.join(root, ".git");
  const index = NodePath.join(metadata, "index");
  const lock = index + ".lock";
  const direct = yield* Effect.tryPromise(
    async () =>
      (await statEntry(metadata))?.isDirectory() &&
      (await statEntry(NodePath.join(metadata, "HEAD")))?.isFile() &&
      (await statEntry(NodePath.join(metadata, "objects")))?.isDirectory() &&
      (await statEntry(NodePath.join(metadata, "refs")))?.isDirectory() &&
      !(await statEntry(NodePath.join(metadata, "commondir"))),
  );
  if (!direct) return yield* setupError("Check the project's Git metadata before retrying.");

  const run = Effect.fn("Vibe.bootstrapGit")(function* (
    args: string[],
    env?: NodeJS.ProcessEnv,
    stdin?: string,
  ) {
    const result = yield* git.run(root, args, {
      ...(env ? { env } : {}),
      ...(stdin !== undefined ? { stdin } : {}),
      timeoutMs: 30_000,
    });
    if (result.exitCode !== 0 || result.stdoutTruncated)
      return yield* setupError(
        "Git could not complete " +
          (args[0] === "-c" ? "the commit" : args[0]) +
          " for the initial snapshot. Check permissions and retry.",
      );
    return result.stdout;
  });
  const ref = (yield* run(["symbolic-ref", "--quiet", "HEAD"])).trim();
  if (
    !ref.startsWith("refs/heads/") ||
    (yield* run([
      "for-each-ref",
      "--count=1",
      "--format=%(refname)",
      "refs/heads",
      "refs/remotes",
      "refs/tags",
    ])).trim()
  ) {
    return yield* setupError("Select an existing Git branch before starting Vibe.");
  }
  // Avoid running local clean filters on previously untracked files.
  const filters = yield* git.run(root, [
    "config",
    "--local",
    "--includes",
    "--name-only",
    "--get-regexp",
    "^filter\\..*\\.(clean|process)$",
  ]);
  if (filters.exitCode !== 1)
    return yield* setupError(
      "Check the repository's Git filters before creating the first commit.",
    );

  // Work on an isolated index. The primary index can already hold staged
  // changes (including secrets). Never commit or reset those entries.
  let installed = false;
  const scratch = yield* Effect.acquireRelease(
    Effect.tryPromise(() => NodeFSP.mkdtemp(NodePath.join(metadata, "vibe-init-"))),
    (dir) =>
      Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })).pipe(
        Effect.ignoreCause({ log: true }),
      ),
  );
  const indexLock = yield* Effect.acquireRelease(
    Effect.tryPromise(() => NodeFSP.open(lock, "wx")),
    (handle) =>
      Effect.promise(async () => {
        await handle.close();
        if (!installed) await NodeFSP.rm(lock, { force: true });
      }).pipe(Effect.ignoreCause({ log: true })),
  );
  yield* Effect.tryPromise(() => indexLock.close());
  const temp = { GIT_INDEX_FILE: NodePath.join(scratch, "baseline") };
  const entries = yield* run([
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    ...[
      "node_modules",
      ".solla-cache",
      ".cache",
      "Library",
      "Temp",
      "dist",
      "build",
      "target",
      ".venv",
    ].map((dir) => "--exclude=" + dir + "/"),
  ]);
  const candidates = entries.split("\0").filter((path) => path && !excludeVibeBaselinePath(path));
  if (candidates.length > 50_000 || candidates.some((path) => path.includes("\uFFFD")))
    return yield* setupError(
      "Create the first Git commit manually for this large or unsupported file list.",
    );
  // Avoid recording device files, links outside the project or large local exports.
  const paths = yield* Effect.forEach(
    candidates,
    (name) =>
      Effect.tryPromise(async () => {
        const entry = await statEntry(NodePath.join(root, name));
        return entry?.isFile() && entry.size <= 100 * 1024 * 1024 ? name : null;
      }),
    { concurrency: 16 },
  ).pipe(Effect.map((files) => files.filter((file) => file !== null)));
  const empty = (yield* run(["write-tree"], temp)).trim();
  if (paths.length)
    yield* run(["update-index", "--add", "-z", "--stdin"], temp, paths.join("\0") + "\0");
  const tree = (yield* run(["write-tree"], temp)).trim();
  const existing = yield* Effect.tryPromise(() => statEntry(index));
  if (existing) {
    if (!existing.isFile()) return yield* setupError("Check the Git index before retrying.");
    yield* Effect.tryPromise(() => NodeFSP.copyFile(index, lock));
    yield* run(["read-tree", "-i", "-m", empty, tree], { GIT_INDEX_FILE: lock });
  } else {
    yield* Effect.tryPromise(() => NodeFSP.copyFile(temp.GIT_INDEX_FILE, lock));
  }
  const commit = (yield* run([
    "-c",
    "user.name=Solla Code",
    "-c",
    "user.email=t3code@users.noreply.github.com",
    "commit-tree",
    tree,
    "-m",
    "Initial Vibe snapshot",
  ])).trim();
  if ((yield* run(["symbolic-ref", "--quiet", "HEAD"])).trim() !== ref)
    return yield* setupError("The active branch changed. Retry on the selected branch.");
  // Create only. Never advance an existing branch, even if another
  // Git client committed during the import.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      yield* run(["-c", "core.hooksPath=" + scratch, "update-ref", "--no-deref", ref, commit, ""]);
      yield* Effect.tryPromise(() => NodeFSP.rename(lock, index));
      installed = true;
    }),
  );
}, Effect.scoped);

export const makeVibeRepositoryBootstrap = Effect.fn("makeVibeRepositoryBootstrap")(function* (
  git: VibeGitRunner,
  driver: Pick<GitVcsDriver["Service"], "initRepo">,
  forbidden: (path: string) => boolean,
) {
  const locks = yield* makeKeyedSemaphore<string>();
  return Effect.fn("ensureVibeRepository")(function* (
    directory: string,
  ): Effect.fn.Return<VibeWorkspaceDetection> {
    const root = yield* resolveVibeDirectory(directory, forbidden);
    if (!root) return yield* checkVibeRepository(git, directory, forbidden);
    return yield* locks
      .withPermit(
        normalizeWorktreePathKey(root),
        Effect.gen(function* () {
          let detection = yield* checkVibeRepository(git, root, forbidden);
          if (detection.kind === "folder" && detection.bootstrap === "missing") {
            if (yield* Effect.tryPromise(() => hasMetadata(root)))
              return yield* setupError("Check the existing Git metadata before retrying.");
            yield* driver.initRepo({ cwd: root });
            detection = yield* checkVibeRepository(git, root, forbidden);
          }
          if (
            detection.kind === "folder" &&
            detection.bootstrap === "unborn" &&
            detection.repositoryRoot === root
          ) {
            yield* initializeBranch(git, root);
            detection = yield* checkVibeRepository(git, root, forbidden);
          }
          if (detection.kind === "folder" && detection.bootstrap)
            return yield* setupError(
              "Open the repository root and check the initial branch before retrying.",
            );
          return detection;
        }),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.succeed({
            kind: "folder" as const,
            setupBlocked: true,
            reason:
              isVibeGitError(error) && error.operation === "Preparing Vibe repository"
                ? error.detail
                : "Could not initialize Git. Check write access and Git locks, then retry.",
          }),
        ),
      );
  });
});

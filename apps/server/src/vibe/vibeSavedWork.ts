/**
 * Keeps the work a queued item's Reset removes: its unmerged commits and uncommitted
 * files go into one hidden Git ref (`refs/vibe/reset/…`) before the checkout is deleted.
 */
import * as Effect from "effect/Effect";

import {
  brief,
  checkoutFingerprint,
  inspectIndexFlags,
  objectId,
  snapshotVibeCheckout,
  VibeGitError,
  type VibeGitRunner,
} from "./vibeGit.ts";

const SAVED_WORK_REF_PREFIX = "refs/vibe/reset/";
const SAVED_WORK_REF = /^refs\/vibe\/reset\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/u;

/** Vibe is the author: a missing Git identity must never stop work from being saved. */
const SAVED_WORK_IDENTITY = {
  GIT_AUTHOR_NAME: "Solla Code",
  GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
  GIT_COMMITTER_NAME: "Solla Code",
  GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
};

/** `attempt` must be unique: a ref an earlier attempt left behind is never overwritten. */
export const savedWorkRef = (itemId: string, attempt: string) =>
  `${SAVED_WORK_REF_PREFIX}${itemId.replace(/[^A-Za-z0-9_-]/gu, "-")}/${attempt}`;

const failure = (operation: string, detail: string) => new VibeGitError({ operation, detail });

const runForObjectId = (
  git: VibeGitRunner,
  cwd: string,
  args: ReadonlyArray<string>,
  operation: string,
  env?: NodeJS.ProcessEnv,
) =>
  git.run(cwd, args, env ? { env } : undefined).pipe(
    Effect.flatMap((result) => {
      const id = result.stdout.trim();
      return result.exitCode === 0 && objectId.test(id)
        ? Effect.succeed(id)
        : Effect.fail(failure(operation, brief(result)));
    }),
  );

/** What removing this checkout and its branch would lose, apart from ignored files. */
export const countUnsavedWork = Effect.fn("vibe.countUnsavedWork")(function* (
  git: VibeGitRunner,
  input: { readonly worktree: string; readonly baseBranch: string },
): Effect.fn.Return<
  { readonly uncommittedFiles: number; readonly unmergedCommits: number },
  VibeGitError
> {
  // Only the number of paths matters, so they are counted without being buffered.
  let uncommittedFiles = 0;
  const status = yield* git.run(
    input.worktree,
    [
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ],
    {
      env: { GIT_OPTIONAL_LOCKS: "0" },
      consumeStdout: (chunk) => {
        for (const byte of chunk) if (byte === 0) uncommittedFiles += 1;
      },
    },
  );
  if (status.exitCode !== 0) return yield* failure("Check checkout status", brief(status));
  const commits = yield* git.run(input.worktree, [
    "rev-list",
    "--count",
    `refs/heads/${input.baseBranch}..HEAD`,
  ]);
  const unmergedCommits = Number.parseInt(commits.stdout.trim(), 10);
  if (commits.exitCode !== 0 || !Number.isSafeInteger(unmergedCommits)) {
    return yield* failure("Count unmerged commits", brief(commits));
  }
  return { uncommittedFiles, unmergedCommits };
});

/** Paths `tree` records as nested repositories, where `base` does not record the same commit. */
const changedNestedRepositories = Effect.fn("vibe.changedNestedRepositories")(function* (
  git: VibeGitRunner,
  worktree: string,
  base: string,
  tree: string,
) {
  if (base === tree) return [];
  const paths: Array<string> = [];
  const decoder = new TextDecoder();
  let pending = "";
  let nested: boolean | null = null;
  const diff = yield* git.run(
    worktree,
    ["diff-tree", "-r", "-z", "--raw", "--no-renames", base, tree],
    {
      consumeStdout: (chunk) => {
        const fields = (pending + decoder.decode(chunk, { stream: true })).split("\0");
        pending = fields.pop() ?? "";
        // Records alternate ":<old mode> <new mode> <old id> <new id> <status>" and a path.
        for (const field of fields) {
          if (nested === null) nested = field.split(" ")[1] === "160000";
          else {
            if (nested) paths.push(field);
            nested = null;
          }
        }
      },
    },
  );
  if (diff.exitCode !== 0) return yield* failure("Check for nested repositories", brief(diff));
  return paths;
});

/**
 * Writes a checkout's unmerged commits and uncommitted files into Git as one commit,
 * without touching the checkout. Returns `commit: null` when there is nothing to save.
 * Fails rather than saving part of the work. The commit is not kept until
 * `writeSavedWorkRef` points a ref at it.
 */
export const captureUnsavedWork = Effect.fn("vibe.captureUnsavedWork")(function* (
  git: VibeGitRunner,
  input: { readonly worktree: string; readonly baseBranch: string; readonly title: string },
): Effect.fn.Return<
  { readonly fingerprint: string; readonly commit: string | null },
  VibeGitError
> {
  const { worktree } = input;
  const flags = yield* inspectIndexFlags(git, worktree);
  if (!flags.ok) return yield* failure("Save the item's work", flags.detail);

  const snapshot = yield* snapshotVibeCheckout(git, worktree, { persistObjects: true });
  const { head, indexTree, worktreeTree } = snapshot;
  const fingerprint = checkoutFingerprint(snapshot);
  const headTree = yield* runForObjectId(
    git,
    worktree,
    ["rev-parse", "--verify", `${head}^{tree}`],
    "Read the item's last commit",
  );
  const merged = yield* git.run(worktree, [
    "merge-base",
    "--is-ancestor",
    head,
    `refs/heads/${input.baseBranch}`,
  ]);
  if (merged.exitCode !== 0 && merged.exitCode !== 1) {
    return yield* failure("Compare with the target branch", brief(merged));
  }
  if (indexTree === headTree && worktreeTree === headTree) {
    return { fingerprint, commit: merged.exitCode === 0 ? null : head };
  }

  // Git records only a commit ID for a nested repository, so its files would be lost.
  const nested = new Set([
    ...(yield* changedNestedRepositories(git, worktree, headTree, worktreeTree)),
    ...(yield* changedNestedRepositories(git, worktree, headTree, indexTree)),
  ]);
  if (nested.size > 0) {
    const [first] = nested;
    return yield* failure(
      "Save the item's work",
      `The worktree contains another Git repository (${first}${nested.size > 1 ? ` and ${nested.size - 1} more` : ""}), and its files cannot be saved. Move or commit it first.`,
    );
  }

  const commitTree = (tree: string, parents: ReadonlyArray<string>, message: string) =>
    runForObjectId(
      git,
      worktree,
      ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", message],
      "Save the item's work",
      SAVED_WORK_IDENTITY,
    );
  // A staged version that differs from the file on disk would otherwise be lost.
  const staged =
    indexTree === headTree || indexTree === worktreeTree
      ? []
      : [yield* commitTree(indexTree, [head], `Staged changes: ${input.title}`)];
  const commit = yield* commitTree(
    worktreeTree,
    [head, ...staged],
    `Work saved before reset: ${input.title}`,
  );
  return { fingerprint, commit };
});

/** Keeps a captured commit under a new ref, and proves Git can read it back. */
export const writeSavedWorkRef = Effect.fn("vibe.writeSavedWorkRef")(function* (
  git: VibeGitRunner,
  input: { readonly root: string; readonly ref: string; readonly commit: string },
): Effect.fn.Return<void, VibeGitError> {
  if (!SAVED_WORK_REF.test(input.ref)) {
    return yield* failure("Save the item's work", "The saved work has an invalid name.");
  }
  const written = yield* git.run(input.root, [
    "update-ref",
    "--no-deref",
    input.ref,
    input.commit,
    "0".repeat(input.commit.length),
  ]);
  if (written.exitCode !== 0) return yield* failure("Save the item's work", brief(written));
  const stored = yield* runForObjectId(
    git,
    input.root,
    ["rev-parse", "--verify", `${input.ref}^{commit}`],
    "Check the saved work",
  );
  if (stored !== input.commit) {
    return yield* failure("Check the saved work", "Git returned a different commit.");
  }
});

/**
 * Deletes a saved-work ref, but only while it still points at the recorded commit.
 * Returns false when Git could not answer, so the caller keeps its record and retries.
 */
export const dropSavedWorkRef = (
  git: VibeGitRunner,
  input: { readonly root: string; readonly ref: string; readonly commit: string },
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (!SAVED_WORK_REF.test(input.ref)) return true;
    const current = yield* git.run(input.root, [
      "for-each-ref",
      "--format=%(objectname)",
      input.ref,
    ]);
    if (current.exitCode !== 0) return false;
    if (current.stdout.trim() !== input.commit) return true;
    const dropped = yield* git.run(input.root, [
      "update-ref",
      "--no-deref",
      "-d",
      input.ref,
      input.commit,
    ]);
    return dropped.exitCode === 0;
  }).pipe(Effect.orElseSucceed(() => false));

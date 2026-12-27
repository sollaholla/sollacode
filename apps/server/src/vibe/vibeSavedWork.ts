// @effect-diagnostics nodeBuiltinImport:off - Metadata fingerprints stat worktree paths directly.
/**
 * Inspects a queued item's unsaved work before Reset, computes a metadata fingerprint
 * for verifying the checkout does not change during deletion without writing to Git's
 * object store, and cleans up legacy `refs/vibe/reset/…` refs created by earlier versions.
 */
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { brief, objectId, VibeGitError, type VibeGitRunner } from "./vibeGit.ts";

const SAVED_WORK_REF = /^refs\/vibe\/reset\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/u;
const STAT_CONCURRENCY = 32;
const STAT_BATCH_SIZE = 256;

const failure = (operation: string, detail: string) => new VibeGitError({ operation, detail });

const runForObjectId = (
  git: VibeGitRunner,
  cwd: string,
  args: ReadonlyArray<string>,
  operation: string,
) =>
  git.run(cwd, args).pipe(
    Effect.flatMap((result) => {
      const id = result.stdout.trim();
      return result.exitCode === 0 && objectId.test(id)
        ? Effect.succeed(id)
        : Effect.fail(failure(operation, brief(result)));
    }),
  );

const formatPathSummary = (first: string, count: number) =>
  count === 1 ? first : `${first} and ${count - 1} more`;

const formatUnsavedWorkNote = (input: {
  readonly firstNested: string | null;
  readonly nestedCount: number;
  readonly firstConflict: string | null;
  readonly conflictCount: number;
}): string | null => {
  const { firstNested, nestedCount, firstConflict, conflictCount } = input;
  if (firstNested !== null && firstConflict !== null) {
    return `Contains ${nestedCount === 1 ? "another Git repository" : "nested Git repositories"} (${formatPathSummary(firstNested, nestedCount)}) and ${conflictCount === 1 ? "an unresolved merge conflict" : "unresolved merge conflicts"} (${formatPathSummary(firstConflict, conflictCount)}), which will also be deleted.`;
  }
  if (firstNested !== null) {
    return `Contains ${nestedCount === 1 ? "another Git repository" : "nested Git repositories"} (${formatPathSummary(firstNested, nestedCount)}), whose files and history will also be deleted.`;
  }
  if (firstConflict !== null) {
    return `Has ${conflictCount === 1 ? "an unresolved merge conflict" : "unresolved merge conflicts"} (${formatPathSummary(firstConflict, conflictCount)}), which will also be deleted.`;
  }
  return null;
};

/** Splits `spaces` ASCII space-separated header tokens off a porcelain v2 status record. */
const splitStatusHeader = (
  record: string,
  spaces: number,
): { readonly fields: ReadonlyArray<string>; readonly path: string } | null => {
  const fields: Array<string> = [];
  let start = 0;
  for (let index = 0; index < spaces; index += 1) {
    const space = record.indexOf(" ", start);
    if (space === -1) return null;
    fields.push(record.slice(start, space));
    start = space + 1;
  }
  const path = record.slice(start);
  return path.length > 0 ? { fields, path } : null;
};

const isMissingPathError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

const makeLimiter = (limit: number) => {
  let active = 0;
  const waiters: Array<() => void> = [];
  const release = () => {
    active -= 1;
    const next = waiters.shift();
    if (next) next();
  };
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      release();
    }
  };
};

const statSinglePath = async (
  abs: string,
): Promise<{ readonly token: string; readonly isDirectory: boolean }> => {
  let stat: NodeFS.BigIntStats;
  try {
    stat = await NodeFSP.lstat(abs, { bigint: true });
  } catch (error) {
    if (isMissingPathError(error)) return { token: "missing", isDirectory: false };
    throw error;
  }
  const base = `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  if (stat.isSymbolicLink()) {
    try {
      const target = await NodeFSP.readlink(abs);
      return { token: `L:${base}:${target.length}:${target}`, isDirectory: false };
    } catch (error) {
      if (isMissingPathError(error)) return { token: "missing", isDirectory: false };
      throw error;
    }
  }
  return { token: `${stat.isDirectory() ? "D" : "F"}:${base}`, isDirectory: stat.isDirectory() };
};

/** Hashes lstat metadata across a nested directory tree in sorted order without following symlinks. */
const hashDirectoryTree = async (
  dirPath: string,
  runLimited: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<string> => {
  const hash = NodeCrypto.createHash("sha256");
  const stack: Array<{ readonly abs: string; readonly rel: string }> = [{ abs: dirPath, rel: "" }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let names: Array<string>;
    try {
      names = await runLimited(() => NodeFSP.readdir(current.abs));
    } catch (error) {
      if (isMissingPathError(error)) {
        hash.update(`M\0${current.rel}\0`);
        continue;
      }
      throw error;
    }
    names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    const children = await Promise.all(
      names.map(async (name) => {
        const abs = NodePath.join(current.abs, name);
        const rel = current.rel.length > 0 ? `${current.rel}/${name}` : name;
        const info = await runLimited(() => statSinglePath(abs));
        return { abs, rel, info };
      }),
    );
    const subdirs: Array<{ readonly abs: string; readonly rel: string }> = [];
    for (const child of children) {
      hash.update(`E\0${child.rel}\0${child.info.token}\0`);
      if (child.info.isDirectory) {
        subdirs.push({ abs: child.abs, rel: child.rel });
      }
    }
    for (let index = subdirs.length - 1; index >= 0; index -= 1) {
      stack.push(subdirs[index]!);
    }
  }
  return `dir:${hash.digest("hex")}`;
};

interface WorktreeStatusScan {
  readonly uncommittedFiles: number;
  readonly unsavedWorkNote: string | null;
  readonly statusDigest: string | null;
  readonly paths: ReadonlyArray<string>;
}

const scanWorktreeStatus = Effect.fn("vibe.scanWorktreeStatus")(function* (
  git: VibeGitRunner,
  worktree: string,
  options: { readonly forFingerprint: boolean },
): Effect.fn.Return<WorktreeStatusScan, VibeGitError> {
  const statusHash = options.forFingerprint ? NodeCrypto.createHash("sha256") : null;
  const paths: Array<string> = [];
  const decoder = new TextDecoder();
  let pending = "";
  let expectOrigPath = false;
  let malformed = false;
  let uncommittedFiles = 0;
  let firstNested: string | null = null;
  let nestedCount = 0;
  let firstConflict: string | null = null;
  let conflictCount = 0;

  const noteNested = (rawPath: string) => {
    const clean = rawPath.replace(/\/+$/u, "");
    if (firstNested === null) firstNested = clean;
    nestedCount += 1;
  };
  const noteConflict = (path: string) => {
    if (firstConflict === null) firstConflict = path;
    conflictCount += 1;
  };

  const handleRecord = (record: string) => {
    if (malformed) return;
    if (expectOrigPath) {
      expectOrigPath = false;
      if (options.forFingerprint && record.length > 0) paths.push(record);
      return;
    }
    if (record.length === 0 || record.startsWith("# ") || record.startsWith("! ")) return;
    if (record.startsWith("1 ")) {
      const parsed = splitStatusHeader(record, 8);
      if (!parsed) {
        malformed = true;
        return;
      }
      uncommittedFiles += 1;
      const xy = parsed.fields[1]!;
      const indexMode = parsed.fields[4]!;
      const worktreeMode = parsed.fields[5]!;
      if (worktreeMode === "160000" || (xy[0] !== "." && indexMode === "160000")) {
        noteNested(parsed.path);
      }
      if (options.forFingerprint) paths.push(parsed.path);
      return;
    }
    if (record.startsWith("2 ")) {
      const parsed = splitStatusHeader(record, 9);
      if (!parsed) {
        malformed = true;
        return;
      }
      expectOrigPath = true;
      uncommittedFiles += 1;
      const xy = parsed.fields[1]!;
      const indexMode = parsed.fields[4]!;
      const worktreeMode = parsed.fields[5]!;
      if (worktreeMode === "160000" || (xy[0] !== "." && indexMode === "160000")) {
        noteNested(parsed.path);
      }
      if (options.forFingerprint) paths.push(parsed.path);
      return;
    }
    if (record.startsWith("u ")) {
      const parsed = splitStatusHeader(record, 10);
      if (!parsed) {
        malformed = true;
        return;
      }
      uncommittedFiles += 1;
      noteConflict(parsed.path);
      if (options.forFingerprint) paths.push(parsed.path);
      return;
    }
    if (record.startsWith("? ")) {
      const path = record.slice(2);
      if (path.length === 0) {
        malformed = true;
        return;
      }
      uncommittedFiles += 1;
      if (path.endsWith("/")) noteNested(path);
      if (options.forFingerprint) paths.push(path);
      return;
    }
    malformed = true;
  };

  const status = yield* git.run(
    worktree,
    [
      "status",
      "--porcelain=v2",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ],
    {
      env: { GIT_OPTIONAL_LOCKS: "0" },
      consumeStdout: (chunk) => {
        statusHash?.update(chunk);
        const parts = (pending + decoder.decode(chunk, { stream: true })).split("\0");
        pending = parts.pop() ?? "";
        for (const record of parts) handleRecord(record);
      },
    },
  );
  const trailing = pending + decoder.decode();
  if (
    status.exitCode !== 0 ||
    status.stdoutTruncated ||
    malformed ||
    expectOrigPath ||
    trailing.length > 0
  ) {
    return yield* failure(
      "Check checkout status",
      status.exitCode !== 0
        ? brief(status)
        : "Git status output was incomplete and could not be verified.",
    );
  }
  return {
    uncommittedFiles,
    unsavedWorkNote: formatUnsavedWorkNote({
      firstNested,
      nestedCount,
      firstConflict,
      conflictCount,
    }),
    statusDigest: statusHash ? statusHash.digest("hex") : null,
    paths,
  };
});

const hashWorktreeMetadata = Effect.fn("vibe.hashWorktreeMetadata")(function* (
  git: VibeGitRunner,
  worktree: string,
  scan: WorktreeStatusScan,
): Effect.fn.Return<{ readonly head: string; readonly fingerprint: string }, VibeGitError> {
  const head = yield* runForObjectId(
    git,
    worktree,
    ["rev-parse", "--verify", "HEAD"],
    "Read the item's last commit",
  );
  const fingerprint = yield* Effect.tryPromise({
    try: async () => {
      const hash = NodeCrypto.createHash("sha256");
      hash.update("vibe-reset-meta-v1\0");
      hash.update(head);
      hash.update("\0");
      hash.update(scan.statusDigest ?? "");
      hash.update("\0");

      const runLimited = makeLimiter(STAT_CONCURRENCY);
      for (let start = 0; start < scan.paths.length; start += STAT_BATCH_SIZE) {
        const batch = scan.paths.slice(start, start + STAT_BATCH_SIZE);
        const tokens = await Promise.all(
          batch.map(async (rawPath) => {
            const relPath = rawPath.replace(/\/+$/u, "");
            const abs = NodePath.join(worktree, relPath);
            const info = await runLimited(() => statSinglePath(abs));
            if (!info.isDirectory) return info.token;
            const subtree = await hashDirectoryTree(abs, runLimited);
            return `${info.token}:${subtree}`;
          }),
        );
        for (let index = 0; index < batch.length; index += 1) {
          hash.update(batch[index]!);
          hash.update("\0");
          hash.update(tokens[index]!);
          hash.update("\0");
        }
      }
      return `meta-v1:${hash.digest("hex")}`;
    },
    catch: (error) => failure("Inspect worktree metadata", String(error)),
  });
  return { head, fingerprint };
});

/**
 * Inspects what removing this checkout and its branch would lose, apart from ignored files,
 * and notes extra work such as nested Git repositories or unresolved merge conflicts.
 */
export const inspectUnsavedWork = Effect.fn("vibe.inspectUnsavedWork")(function* (
  git: VibeGitRunner,
  input: { readonly worktree: string; readonly baseBranch: string },
): Effect.fn.Return<
  {
    readonly uncommittedFiles: number;
    readonly unmergedCommits: number;
    readonly unsavedWorkNote: string | null;
  },
  VibeGitError
> {
  const scan = yield* scanWorktreeStatus(git, input.worktree, { forFingerprint: false });
  const commits = yield* git.run(input.worktree, [
    "rev-list",
    "--count",
    `refs/heads/${input.baseBranch}..HEAD`,
  ]);
  const unmergedCommits = Number.parseInt(commits.stdout.trim(), 10);
  if (commits.exitCode !== 0 || !Number.isSafeInteger(unmergedCommits)) {
    return yield* failure("Count unmerged commits", brief(commits));
  }
  return {
    uncommittedFiles: scan.uncommittedFiles,
    unmergedCommits,
    unsavedWorkNote: scan.unsavedWorkNote,
  };
});

/**
 * Computes a metadata-only fingerprint of a worktree without reading file contents or
 * touching Git's object store, for verifying the checkout did not change during reset.
 */
export const worktreeMetadataFingerprint = Effect.fn("vibe.worktreeMetadataFingerprint")(function* (
  git: VibeGitRunner,
  worktree: string,
): Effect.fn.Return<string, VibeGitError> {
  const scan = yield* scanWorktreeStatus(git, worktree, { forFingerprint: true });
  const { fingerprint } = yield* hashWorktreeMetadata(git, worktree, scan);
  return fingerprint;
});

/**
 * Prepares a reset: records the worktree's metadata fingerprint and whether it holds
 * any uncommitted files or unmerged commits, without touching Git's object store.
 */
export const prepareDiscardResetWork = Effect.fn("vibe.prepareDiscardResetWork")(function* (
  git: VibeGitRunner,
  input: { readonly worktree: string; readonly baseBranch: string },
): Effect.fn.Return<
  { readonly fingerprint: string; readonly hasUnsavedWork: boolean },
  VibeGitError
> {
  const scan = yield* scanWorktreeStatus(git, input.worktree, { forFingerprint: true });
  const { head, fingerprint } = yield* hashWorktreeMetadata(git, input.worktree, scan);
  if (scan.uncommittedFiles > 0) {
    return { fingerprint, hasUnsavedWork: true };
  }
  const merged = yield* git.run(input.worktree, [
    "merge-base",
    "--is-ancestor",
    head,
    `refs/heads/${input.baseBranch}`,
  ]);
  if (merged.exitCode !== 0 && merged.exitCode !== 1) {
    return yield* failure("Compare with the target branch", brief(merged));
  }
  return { fingerprint, hasUnsavedWork: merged.exitCode === 1 };
});

/**
 * Deletes a legacy saved-work ref left by an earlier version, only while it still points
 * at the recorded commit. Returns false when Git could not answer, so the caller retries.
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

import type * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import {
  GitCommandError,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewSource,
} from "@t3tools/contracts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import type { GitCommandExecutor } from "./execution.ts";
import {
  OUTPUT_TRUNCATED_MARKER,
  PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES,
  RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES,
  RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES,
  RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES,
  REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES,
  REVIEW_UNTRACKED_DIFF_MAX_OUTPUT_BYTES,
  REVIEW_UNTRACKED_MAX_FILES,
  WORKSPACE_FILES_MAX_OUTPUT_BYTES,
  assertSafeGitCliOperand,
  assertSafeGitRef,
  gitCommandContext,
  splitNullSeparatedGitStdoutPaths,
} from "./parsers.ts";
import type { GitStatusAndRemotes } from "./statusAndRemotes.ts";

export interface CommitAndDiffDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly crypto: Crypto.Crypto;
  readonly executor: GitCommandExecutor;
  readonly statusAndRemotes: GitStatusAndRemotes;
}

export function makeCommitAndDiff(deps: CommitAndDiffDeps) {
  const { fileSystem, path, crypto, executor, statusAndRemotes } = deps;
  const { executeGit, runGit, runGitStdout, runGitStdoutWithOptions } = executor;
  const {
    statusDetails,
    statusDetailsLocal,
    resolvePublishBranchName,
    resolveBaseBranchForNoUpstream,
    resolvePushRemoteName,
    remoteBranchExists,
    resolveCurrentUpstream,
  } = statusAndRemotes;

  const stageCommitChanges = Effect.fnUntraced(function* (
    cwd: string,
    filePaths?: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) {
    const config = env
      ? ["-c", "core.splitIndex=false", "-c", "splitIndex.sharedIndexExpire=never"]
      : [];
    if (filePaths && filePaths.length > 0) {
      if (env) {
        const head = yield* executeGit(
          "GitVcsDriver.prepareCommitContext.head",
          cwd,
          ["rev-parse", "--verify", "--quiet", "HEAD"],
          { allowNonZeroExit: true },
        );
        // Even with GIT_INDEX_FILE, reset clears the repository's merge state.
        yield* runGit(
          "GitVcsDriver.prepareCommitContext.readTree",
          cwd,
          [...config, "read-tree", ...(head.exitCode === 0 ? ["HEAD"] : ["--empty"])],
          { env },
        );
      } else {
        yield* runGit("GitVcsDriver.commit.reset", cwd, ["reset"]).pipe(
          Effect.catchTags({ GitCommandError: () => Effect.void }),
        );
      }
      yield* runGit(
        "GitVcsDriver.commit.addSelected",
        cwd,
        [...config, "--literal-pathspecs", "add", "-A", "--", ...filePaths],
        env ? { env } : {},
      );
    } else {
      yield* runGit(
        "GitVcsDriver.commit.addAll",
        cwd,
        [...config, "add", "-A"],
        env ? { env } : {},
      );
    }
  });

  const prepareCommitContext: GitVcsDriver.GitVcsDriver["Service"]["prepareCommitContext"] =
    Effect.fn("prepareCommitContext")(function* (cwd, filePaths, options) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const indexValue = yield* runGitStdout(
            "GitVcsDriver.prepareCommitContext.indexPath",
            cwd,
            ["rev-parse", "--git-path", "index"],
          );
          const indexPath = path.resolve(cwd, indexValue.trim());
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-commit-index-",
          });
          const tempIndexPath = path.join(directory, "index");
          const env = { GIT_INDEX_FILE: tempIndexPath } satisfies NodeJS.ProcessEnv;
          const config = [
            "-c",
            "core.splitIndex=false",
            "-c",
            "splitIndex.sharedIndexExpire=never",
          ];
          if (yield* fileSystem.exists(indexPath)) {
            const { mtime } = yield* fileSystem.stat(indexPath);
            yield* fileSystem.copyFile(indexPath, tempIndexPath);
            const indexTime = Option.isSome(mtime)
              ? Math.max(0, Math.floor(mtime.value.getTime() / 1000))
              : 0;
            yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
            yield* runGit(
              "GitVcsDriver.prepareCommitContext.expandSplitIndex",
              cwd,
              [...config, "update-index", "--no-split-index"],
              { env },
            );
          } else {
            yield* runGit(
              "GitVcsDriver.prepareCommitContext.emptyIndex",
              cwd,
              [...config, "read-tree", "--empty"],
              { env },
            );
          }
          yield* stageCommitChanges(cwd, filePaths, env);

          const stagedSummary = yield* runGitStdoutWithOptions(
            "GitVcsDriver.prepareCommitContext.stagedSummary",
            cwd,
            ["diff", "--no-ext-diff", "--no-textconv", "--cached", "--name-status"],
            { env },
          ).pipe(Effect.map((stdout) => stdout.trim()));
          if (stagedSummary.length === 0) {
            return null;
          }

          // A user-supplied message needs change detection, but no patch for generation.
          if (options?.includePatch === false) return { stagedSummary, stagedPatch: "" };

          const stagedPatch = yield* runGitStdoutWithOptions(
            "GitVcsDriver.prepareCommitContext.stagedPatch",
            cwd,
            ["diff", "--no-ext-diff", "--no-textconv", "--cached", "--patch", "--minimal"],
            {
              env,
              maxOutputBytes: PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES,
              appendTruncationMarker: true,
            },
          );

          return {
            stagedSummary,
            stagedPatch,
          };
        }),
      ).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.prepareCommitContext",
              command: "git",
              cwd,
              detail: "Failed to prepare the temporary commit index.",
              cause,
            }),
        }),
      );
    });

  const commit: GitVcsDriver.GitVcsDriver["Service"]["commit"] = Effect.fn("commit")(function* (
    cwd,
    subject,
    body,
    options?: GitVcsDriver.GitCommitOptions,
  ) {
    if (options?.stage !== undefined) {
      yield* stageCommitChanges(cwd, options.stage.filePaths);
    }
    const args = ["commit", "-m", subject];
    const trimmedBody = body.trim();
    if (trimmedBody.length > 0) {
      args.push("-m", trimmedBody);
    }
    const progress =
      options?.progress?.onOutputLine === undefined
        ? options?.progress
        : {
            ...options.progress,
            onStdoutLine: (line: string) =>
              options.progress?.onOutputLine?.({ stream: "stdout", text: line }) ?? Effect.void,
            onStderrLine: (line: string) =>
              options.progress?.onOutputLine?.({ stream: "stderr", text: line }) ?? Effect.void,
          };
    yield* executeGit("GitVcsDriver.commit.commit", cwd, args, {
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(progress ? { progress } : {}),
    }).pipe(Effect.asVoid);
    const commitSha = yield* runGitStdout("GitVcsDriver.commit.revParseHead", cwd, [
      "rev-parse",
      "HEAD",
    ]).pipe(Effect.map((stdout) => stdout.trim()));

    return { commitSha };
  });

  const pushCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pushCurrentBranch"] = Effect.fn(
    "pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options) {
    const details = yield* statusDetails(cwd);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push from detached HEAD.",
      });
    }

    const requestedRemoteName = options?.remoteName?.trim() || null;
    if (requestedRemoteName) {
      const safeRemoteName = yield* assertSafeGitRef(
        "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
        cwd,
        requestedRemoteName,
        "remoteName",
      );
      const publishBranch = yield* assertSafeGitRef(
        "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
        cwd,
        yield* resolvePublishBranchName(cwd, branch),
        "publishBranch",
      );
      yield* runGit(
        "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
        cwd,
        ["push", "-u", "--", safeRemoteName, `HEAD:refs/heads/${publishBranch}`],
        { timeoutMs: null },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${safeRemoteName}/${publishBranch}`,
        setUpstream: true,
      };
    }

    const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
    if (hasNoLocalDelta) {
      if (details.hasUpstream) {
        return {
          status: "skipped_up_to_date" as const,
          branch,
          ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
        };
      }

      const comparableBaseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (comparableBaseBranch) {
        const publishRemoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (!publishRemoteName) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }

        const hasRemoteBranch = yield* remoteBranchExists(cwd, publishRemoteName, branch).pipe(
          Effect.orElseSucceed(() => false),
        );
        if (hasRemoteBranch) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }
      }
    }

    if (!details.hasUpstream) {
      const publishRemoteName = yield* resolvePushRemoteName(cwd, branch);
      if (!publishRemoteName) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pushCurrentBranch",
            cwd,
            args: ["push"],
          }),
          detail: "Cannot push because no git remote is configured for this repository.",
        });
      }
      const safePublishRemoteName = yield* assertSafeGitRef(
        "GitVcsDriver.pushCurrentBranch.pushWithUpstream",
        cwd,
        publishRemoteName,
        "remoteName",
      );
      const publishBranch = yield* assertSafeGitRef(
        "GitVcsDriver.pushCurrentBranch.pushWithUpstream",
        cwd,
        yield* resolvePublishBranchName(cwd, branch),
        "publishBranch",
      );
      yield* runGit(
        "GitVcsDriver.pushCurrentBranch.pushWithUpstream",
        cwd,
        ["push", "-u", "--", safePublishRemoteName, `HEAD:refs/heads/${publishBranch}`],
        { timeoutMs: null },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${safePublishRemoteName}/${publishBranch}`,
        setUpstream: true,
      };
    }

    const currentUpstream = yield* resolveCurrentUpstream(cwd).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (currentUpstream) {
      // A branch tracking a differently named ref was cut from it, the way
      // `git checkout -b feature origin/dev` and our own worktree flow leave
      // it. That upstream is the branch's base, not its publish target, and
      // pushing HEAD onto it would write feature commits to a shared branch
      // (bare `git push` refuses this under push.default=simple). The one
      // same-repo tracking setup that legitimately differs is a git-mangled
      // alias such as local `upstream/effect-atom` for my-org/upstream's
      // `effect-atom`: the branch name ends in the upstream head while the
      // upstream ref ends in the branch name.
      const isAliasOfUpstreamHead =
        branch === currentUpstream.branchName ||
        (branch.endsWith(`/${currentUpstream.branchName}`) &&
          currentUpstream.upstreamRef.endsWith(`/${branch}`));
      if (!isAliasOfUpstreamHead) {
        const publishRemoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
          Effect.orElseSucceed(() => null),
        );
        const remoteName = yield* assertSafeGitRef(
          "GitVcsDriver.pushCurrentBranch.pushOwnBranch",
          cwd,
          publishRemoteName ?? currentUpstream.remoteName,
          "remoteName",
        );
        const publishBranch = yield* assertSafeGitRef(
          "GitVcsDriver.pushCurrentBranch.pushOwnBranch",
          cwd,
          yield* resolvePublishBranchName(cwd, branch),
          "publishBranch",
        );
        const safeBranch = yield* assertSafeGitRef(
          "GitVcsDriver.pushCurrentBranch.readMergeBase",
          cwd,
          branch,
          "branch",
        );
        // `-u` retargets the upstream to the published branch, so keep the
        // base recorded first; base resolution reads gh-merge-base before the
        // upstream ref.
        const configuredMergeBase = yield* runGitStdout(
          "GitVcsDriver.pushCurrentBranch.readMergeBase",
          cwd,
          ["config", "--get", "--", `branch.${safeBranch}.gh-merge-base`],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));
        if (configuredMergeBase.length === 0) {
          const safeUpstreamBranch = yield* assertSafeGitRef(
            "GitVcsDriver.pushCurrentBranch.recordMergeBase",
            cwd,
            currentUpstream.branchName,
            "upstreamBranch",
          );
          yield* runGit("GitVcsDriver.pushCurrentBranch.recordMergeBase", cwd, [
            "config",
            "--",
            `branch.${safeBranch}.gh-merge-base`,
            safeUpstreamBranch,
          ]);
        }
        yield* runGit(
          "GitVcsDriver.pushCurrentBranch.pushOwnBranch",
          cwd,
          ["push", "-u", "--", remoteName, `HEAD:refs/heads/${publishBranch}`],
          { timeoutMs: null },
        );
        return {
          status: "pushed" as const,
          branch,
          upstreamBranch: `${remoteName}/${publishBranch}`,
          setUpstream: true,
        };
      }

      const safeUpstreamRemote = yield* assertSafeGitRef(
        "GitVcsDriver.pushCurrentBranch.pushUpstream",
        cwd,
        currentUpstream.remoteName,
        "remoteName",
      );
      const safeUpstreamBranch = yield* assertSafeGitRef(
        "GitVcsDriver.pushCurrentBranch.pushUpstream",
        cwd,
        currentUpstream.branchName,
        "upstreamBranch",
      );
      yield* runGit(
        "GitVcsDriver.pushCurrentBranch.pushUpstream",
        cwd,
        ["push", "--", safeUpstreamRemote, `HEAD:refs/heads/${safeUpstreamBranch}`],
        { timeoutMs: null },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: currentUpstream.upstreamRef,
        setUpstream: false,
      };
    }

    yield* runGit("GitVcsDriver.pushCurrentBranch.push", cwd, ["push"], { timeoutMs: null });
    return {
      status: "pushed" as const,
      branch,
      ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
      setUpstream: false,
    };
  });

  const pullCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pullCurrentBranch"] = Effect.fn(
    "pullCurrentBranch",
  )(function* (cwd) {
    const details = yield* statusDetails(cwd);
    const refName = details.branch;
    if (!refName) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Cannot pull from detached HEAD.",
      });
    }
    if (!details.hasUpstream) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Current branch has no upstream configured. Push with upstream first.",
      });
    }
    const beforeSha = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.beforeSha",
      cwd,
      ["rev-parse", "HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    yield* executeGit("GitVcsDriver.pullCurrentBranch.pull", cwd, ["pull", "--ff-only"], {
      timeoutMs: 30_000,
      fallbackErrorDetail: "git pull failed",
    });
    const afterSha = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.afterSha",
      cwd,
      ["rev-parse", "HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));

    const refreshed = yield* statusDetails(cwd);
    return {
      status: beforeSha.length > 0 && beforeSha === afterSha ? "skipped_up_to_date" : "pulled",
      refName,
      upstreamRef: refreshed.upstreamRef,
    };
  });

  const readRangeContext: GitVcsDriver.GitVcsDriver["Service"]["readRangeContext"] = Effect.fn(
    "readRangeContext",
  )(function* (cwd, baseRef) {
    const safeBaseRef = yield* assertSafeGitRef(
      "GitVcsDriver.readRangeContext",
      cwd,
      baseRef,
      "baseRef",
    );
    const commitRange = `${safeBaseRef}..HEAD`;
    // PR diffs start at the common ancestor when the base branch has advanced.
    const diffRange = `${safeBaseRef}...HEAD`;
    const [commitSummary, diffSummary, diffPatch] = yield* Effect.all(
      [
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.log",
          cwd,
          ["log", "--no-ext-diff", "--no-textconv", "--oneline", commitRange, "--"],
          {
            maxOutputBytes: RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffStat",
          cwd,
          ["diff", "--no-ext-diff", "--no-textconv", "--stat", diffRange, "--"],
          {
            maxOutputBytes: RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffPatch",
          cwd,
          ["diff", "--no-ext-diff", "--no-textconv", "--patch", "--minimal", diffRange, "--"],
          {
            maxOutputBytes: RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
      ],
      { concurrency: "unbounded" },
    );

    return {
      commitSummary,
      diffSummary,
      diffPatch,
    };
  });

  const textEncoder = new TextEncoder();

  const readUntrackedReviewDiffs = Effect.fn("readUntrackedReviewDiffs")(function* (
    cwd: string,
    remainingBudgetBytes: number,
  ) {
    const topLevelResult = yield* executeGit(
      "GitVcsDriver.readUntrackedReviewDiffs.topLevel",
      cwd,
      ["rev-parse", "--show-toplevel"],
      { allowNonZeroExit: true },
    );
    const repoRoot = topLevelResult.exitCode === 0 ? topLevelResult.stdout.trim() || cwd : cwd;
    const untrackedResult = yield* executeGit(
      "GitVcsDriver.readUntrackedReviewDiffs.list",
      cwd,
      ["ls-files", "--others", "--exclude-standard", "--full-name", "-z"],
      {
        maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    );
    const untrackedPaths = splitNullSeparatedGitStdoutPaths(untrackedResult);
    if (untrackedPaths.length === 0) {
      return { diff: "", truncated: untrackedResult.stdoutTruncated };
    }
    if (remainingBudgetBytes <= 0) {
      return { diff: "", truncated: true };
    }

    const cappedPaths = untrackedPaths.slice(0, REVIEW_UNTRACKED_MAX_FILES);
    let truncated =
      untrackedResult.stdoutTruncated || untrackedPaths.length > REVIEW_UNTRACKED_MAX_FILES;
    const diffParts: Array<string> = [];
    let usedBytes = 0;

    const markerBytes = textEncoder.encode(OUTPUT_TRUNCATED_MARKER).byteLength;

    // Run sequentially against the shared remaining byte budget so repositories
    // with huge unignored build/vendor directories stop immediately once the
    // preview budget or file cap is reached instead of spawning unbounded diffs.
    for (const relativePath of cappedPaths) {
      const separatorBytes = diffParts.length > 0 ? 1 : 0;
      const availableBytes = remainingBudgetBytes - usedBytes - separatorBytes;
      const maxFileBytes = Math.min(
        REVIEW_UNTRACKED_DIFF_MAX_OUTPUT_BYTES,
        availableBytes - markerBytes,
      );
      if (maxFileBytes <= 0) {
        truncated = true;
        break;
      }

      const result = yield* executeGit(
        "GitVcsDriver.readUntrackedReviewDiffs.diff",
        repoRoot,
        [
          "-c",
          "core.quotepath=false",
          "diff",
          "--no-index",
          "--patch",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--minimal",
          "--",
          "/dev/null",
          relativePath,
        ],
        {
          allowNonZeroExit: true,
          maxOutputBytes: maxFileBytes,
          appendTruncationMarker: true,
        },
      );
      if (result.stdoutTruncated) {
        truncated = true;
      }
      const patchText = result.stdout.trimEnd();
      if (patchText.length > 0) {
        usedBytes += separatorBytes + textEncoder.encode(patchText).byteLength;
        diffParts.push(patchText);
      }
      if (result.stdoutTruncated || usedBytes >= remainingBudgetBytes) {
        if (usedBytes >= remainingBudgetBytes && diffParts.length < cappedPaths.length) {
          truncated = true;
        }
        break;
      }
    }

    return {
      diff: diffParts.join("\n"),
      truncated,
    };
  });

  const getReviewDiffPreview = Effect.fn("getReviewDiffPreview")(function* (
    input: ReviewDiffPreviewInput,
  ) {
    const requestedBaseRef =
      input.baseRef !== undefined
        ? yield* assertSafeGitRef(
            "GitVcsDriver.getReviewDiffPreview",
            input.cwd,
            input.baseRef,
            "baseRef",
          )
        : undefined;
    const details = yield* statusDetailsLocal(input.cwd);
    if (!details.isRepo) {
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [],
      };
    }

    const branch = details.branch;
    const resolvedBaseRef =
      requestedBaseRef ??
      (branch
        ? yield* resolveBaseBranchForNoUpstream(input.cwd, branch).pipe(
            Effect.orElseSucceed(() => null),
          )
        : null);
    const baseRef =
      resolvedBaseRef !== null
        ? yield* assertSafeGitRef(
            "GitVcsDriver.getReviewDiffPreview",
            input.cwd,
            resolvedBaseRef,
            "baseRef",
          )
        : null;

    const dirtyTrackedResult = yield* executeGit(
      "GitVcsDriver.getReviewDiffPreview.dirtyTracked",
      input.cwd,
      [
        "-c",
        "core.quotepath=false",
        "diff",
        "--patch",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--minimal",
        ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
        "HEAD",
        "--",
      ],
      {
        maxOutputBytes: REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    ).pipe(
      Effect.orElseSucceed(() => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      })),
    );
    const dirtyTrackedDiff = dirtyTrackedResult.stdout.trimEnd();
    const trackedByteLength = textEncoder.encode(dirtyTrackedDiff).byteLength;
    const untrackedBudgetBytes = Math.max(
      0,
      REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES -
        trackedByteLength -
        (dirtyTrackedDiff.length > 0 ? 1 : 0),
    );
    const dirtyUntracked = yield* readUntrackedReviewDiffs(input.cwd, untrackedBudgetBytes).pipe(
      Effect.orElseSucceed(() => ({ diff: "", truncated: false })),
    );
    const dirtyDiff = [dirtyTrackedDiff, dirtyUntracked.diff.trimEnd()]
      .filter((diff) => diff.length > 0)
      .join("\n");

    const baseResult =
      baseRef && branch
        ? yield* executeGit(
            "GitVcsDriver.getReviewDiffPreview.base",
            input.cwd,
            [
              "-c",
              "core.quotepath=false",
              "diff",
              "--patch",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--minimal",
              ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
              `${baseRef}...HEAD`,
              "--",
            ],
            {
              maxOutputBytes: REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES,
              appendTruncationMarker: true,
            },
          ).pipe(
            Effect.orElseSucceed(() => ({
              exitCode: 0,
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            })),
          )
        : null;
    const baseDiff = baseResult?.stdout ?? "";
    const hashDiff = (diff: string) =>
      crypto.digest("SHA-256", new TextEncoder().encode(diff)).pipe(
        Effect.map(Encoding.encodeHex),
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.getReviewDiffPreview.hash",
              command: "crypto.digest SHA-256",
              cwd: input.cwd,
              detail: "Failed to hash review diff.",
              cause,
            }),
        ),
      );
    const [dirtyDiffHash, baseDiffHash] = yield* Effect.all([
      hashDiff(dirtyDiff),
      hashDiff(baseDiff),
    ]);

    const sources: ReviewDiffPreviewSource[] = [
      {
        id: "working-tree",
        kind: "working-tree",
        title: "Dirty worktree",
        baseRef: "HEAD",
        headRef: null,
        diff: dirtyDiff,
        diffHash: dirtyDiffHash,
        truncated: dirtyTrackedResult.stdoutTruncated || dirtyUntracked.truncated,
      },
      {
        id: "branch-range",
        kind: "branch-range",
        title: baseRef ? `Against ${baseRef}` : "Against base branch",
        baseRef,
        headRef: branch ?? "HEAD",
        diff: baseDiff,
        diffHash: baseDiffHash,
        truncated: baseResult?.stdoutTruncated ?? false,
      },
    ];

    return {
      cwd: input.cwd,
      generatedAt: yield* DateTime.now,
      sources,
    };
  });

  const readConfigValue: GitVcsDriver.GitVcsDriver["Service"]["readConfigValue"] = (cwd, key) =>
    assertSafeGitCliOperand("GitVcsDriver.readConfigValue", cwd, key, "config key").pipe(
      Effect.flatMap((safeKey) =>
        runGitStdout("GitVcsDriver.readConfigValue", cwd, ["config", "--get", "--", safeKey], true),
      ),
      Effect.map((stdout) => stdout.trim()),
      Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
    );

  return {
    prepareCommitContext,
    commit,
    pushCurrentBranch,
    pullCurrentBranch,
    readRangeContext,
    getReviewDiffPreview,
    readConfigValue,
  };
}

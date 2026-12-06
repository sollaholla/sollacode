import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import { GitCommandError, type VcsDiscardFileInput } from "@t3tools/contracts";
import { parseRemoteRefWithRemoteNames } from "../../git/remoteRefs.ts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import type { GitCommandExecutor } from "./execution.ts";
import {
  STATUS_UPSTREAM_REFRESH_ENV,
  WORKTREE_ADD_TIMEOUT_MS,
  deriveLocalBranchNameFromRemoteRef,
  parseTrackingBranchByUpstreamRef,
  splitNullSeparatedGitStdoutPaths,
} from "./parsers.ts";
import type { GitStatusAndRemotes } from "./statusAndRemotes.ts";

export interface RefsAndWorktreesDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly worktreesDir: string;
  readonly executor: GitCommandExecutor;
  readonly statusAndRemotes: GitStatusAndRemotes;
}

export function makeRefsAndWorktrees(deps: RefsAndWorktreesDeps) {
  const { fileSystem, path, worktreesDir, executor, statusAndRemotes } = deps;
  const { executeGit, runGit, runGitStdout } = executor;
  const { branchExists, listRemoteNames, resolveAvailableBranchName, resolvePrimaryRemoteName } =
    statusAndRemotes;

  const createWorktree: GitVcsDriver.GitVcsDriver["Service"]["createWorktree"] = Effect.fn(
    "createWorktree",
  )(function* (input) {
    const targetBranch = input.newRefName ?? input.refName;
    const sanitizedBranch = targetBranch.replace(/\//g, "-");
    const repoName = path.basename(input.cwd);
    const worktreePath = input.path ?? path.join(worktreesDir, repoName, sanitizedBranch);
    const args = input.newRefName
      ? ["worktree", "add", "-b", input.newRefName, worktreePath, input.refName]
      : ["worktree", "add", worktreePath, input.refName];

    yield* executeGit("GitVcsDriver.createWorktree", input.cwd, args, {
      fallbackErrorDetail: "git worktree add failed",
      timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
    });

    // `git worktree add` leaves submodules empty, so a repo that keeps agent
    // skills, tooling or source in one gets a worktree that is quietly missing
    // them. Best-effort: the objects are usually already in the parent's
    // `.git/modules`, but a first-ever clone needs the network, and failing to
    // populate a submodule must not roll back the caller's thread.
    const hasSubmodules = yield* fileSystem
      .exists(path.join(worktreePath, ".gitmodules"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasSubmodules) {
      yield* runGit("GitVcsDriver.createWorktree.updateSubmodules", worktreePath, [
        "submodule",
        "update",
        "--init",
        "--recursive",
      ]).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("worktree submodule checkout failed; submodule paths are empty", {
            worktreePath,
            cause,
          }),
        ),
      );
    }

    if (input.newRefName && input.baseRefName) {
      const remoteNames = yield* listRemoteNames(input.cwd).pipe(Effect.orElseSucceed(() => []));
      const parsedBaseRef = parseRemoteRefWithRemoteNames(
        input.baseRefName,
        remoteNames.toSorted((left, right) => right.length - left.length),
      );
      const baseBranch = parsedBaseRef?.branchName ?? input.baseRefName;
      yield* runGit("GitVcsDriver.createWorktree.configureBaseRef", input.cwd, [
        "config",
        `branch.${input.newRefName}.gh-merge-base`,
        baseBranch,
      ]);
    }

    return {
      worktree: {
        path: worktreePath,
        refName: targetBranch,
      },
    };
  });

  const fetchPullRequestBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchPullRequestBranch"] =
    Effect.fn("fetchPullRequestBranch")(function* (input) {
      const remoteName = yield* resolvePrimaryRemoteName(input.cwd);
      yield* executeGit(
        "GitVcsDriver.fetchPullRequestBranch",
        input.cwd,
        [
          "fetch",
          "--quiet",
          "--no-tags",
          remoteName,
          `+refs/pull/${input.prNumber}/head:refs/heads/${input.branch}`,
        ],
        {
          fallbackErrorDetail: "git fetch pull request branch failed",
        },
      );
    });

  const fetchRemote: GitVcsDriver.GitVcsDriver["Service"]["fetchRemote"] = Effect.fn("fetchRemote")(
    function* (input) {
      yield* executeGit(
        "GitVcsDriver.fetchRemote",
        input.cwd,
        ["fetch", "--quiet", input.remoteName],
        {
          env: STATUS_UPSTREAM_REFRESH_ENV,
          fallbackErrorDetail: `git fetch ${input.remoteName} failed`,
        },
      );
    },
  );

  const resolveRemoteTrackingCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveRemoteTrackingCommit"] =
    Effect.fn("resolveRemoteTrackingCommit")(function* (input) {
      const remoteNames = yield* listRemoteNames(input.cwd);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(
        input.refName,
        remoteNames.toSorted((left, right) => right.length - left.length),
      );
      const remoteRefName =
        parsedRemoteRef?.remoteRef ?? `${input.fallbackRemoteName}/${input.refName}`;
      const commitSha = yield* runGitStdout("GitVcsDriver.resolveRemoteTrackingCommit", input.cwd, [
        "rev-parse",
        "--verify",
        `refs/remotes/${remoteRefName}^{commit}`,
      ]).pipe(Effect.map((stdout) => stdout.trim()));

      return { commitSha, remoteRefName };
    });

  const fetchRemoteBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteBranch"] = Effect.fn(
    "fetchRemoteBranch",
  )(function* (input) {
    yield* runGit("GitVcsDriver.fetchRemoteBranch.fetch", input.cwd, [
      "fetch",
      "--quiet",
      "--no-tags",
      input.remoteName,
      `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
    ]);

    const localBranchAlreadyExists = yield* branchExists(input.cwd, input.localBranch);
    const targetRef = `${input.remoteName}/${input.remoteBranch}`;
    yield* runGit(
      "GitVcsDriver.fetchRemoteBranch.materialize",
      input.cwd,
      localBranchAlreadyExists
        ? ["branch", "--force", input.localBranch, targetRef]
        : ["branch", input.localBranch, targetRef],
    );
  });

  const fetchRemoteTrackingBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteTrackingBranch"] =
    Effect.fn("fetchRemoteTrackingBranch")(function* (input) {
      yield* runGit("GitVcsDriver.fetchRemoteTrackingBranch", input.cwd, [
        "fetch",
        "--quiet",
        "--no-tags",
        input.remoteName,
        `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
      ]);
    });

  const setBranchUpstream: GitVcsDriver.GitVcsDriver["Service"]["setBranchUpstream"] = (input) =>
    runGit("GitVcsDriver.setBranchUpstream", input.cwd, [
      "branch",
      "--set-upstream-to",
      `${input.remoteName}/${input.remoteBranch}`,
      input.branch,
    ]);

  const removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"] = Effect.fn(
    "removeWorktree",
  )(function* (input) {
    const args = ["worktree", "remove"];
    if (input.force) {
      args.push("--force");
    }
    args.push(input.path);
    yield* executeGit("GitVcsDriver.removeWorktree", input.cwd, args, {
      timeoutMs: 15_000,
      fallbackErrorDetail: "git worktree remove failed",
    });
  });

  const renameBranch: GitVcsDriver.GitVcsDriver["Service"]["renameBranch"] = Effect.fn(
    "renameBranch",
  )(function* (input) {
    if (input.oldBranch === input.newBranch) {
      return { branch: input.newBranch };
    }
    const targetBranch = yield* resolveAvailableBranchName(input.cwd, input.newBranch);

    yield* executeGit(
      "GitVcsDriver.renameBranch",
      input.cwd,
      ["branch", "-m", "--", input.oldBranch, targetBranch],
      {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch rename failed",
      },
    );

    return { branch: targetBranch };
  });

  const switchRef: GitVcsDriver.GitVcsDriver["Service"]["switchRef"] = Effect.fn("switchRef")(
    function* (input) {
      const [localInputExists, remoteExists] = yield* Effect.all(
        [
          executeGit(
            "GitVcsDriver.switchRef.localInputExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/heads/${input.refName}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
          executeGit(
            "GitVcsDriver.switchRef.remoteExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/remotes/${input.refName}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
        ],
        { concurrency: "unbounded" },
      );

      const localTrackingBranch = remoteExists
        ? yield* executeGit(
            "GitVcsDriver.switchRef.localTrackingBranch",
            input.cwd,
            ["for-each-ref", "--format=%(refname:short)\t%(upstream:short)", "refs/heads"],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(
            Effect.map((result) =>
              result.exitCode === 0
                ? parseTrackingBranchByUpstreamRef(result.stdout, input.refName)
                : null,
            ),
          )
        : null;

      const localTrackedBranchCandidate = deriveLocalBranchNameFromRemoteRef(input.refName);
      const localTrackedBranchTargetExists =
        remoteExists && localTrackedBranchCandidate
          ? yield* executeGit(
              "GitVcsDriver.switchRef.localTrackedBranchTargetExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${localTrackedBranchCandidate}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(Effect.map((result) => result.exitCode === 0))
          : false;

      const checkoutArgs = localInputExists
        ? ["checkout", input.refName]
        : remoteExists && !localTrackingBranch && localTrackedBranchTargetExists
          ? ["checkout", input.refName]
          : remoteExists && !localTrackingBranch
            ? ["checkout", "--track", input.refName]
            : remoteExists && localTrackingBranch
              ? ["checkout", localTrackingBranch]
              : ["checkout", input.refName];

      // A stale ref must not turn into a path checkout that discards local edits.
      yield* executeGit("GitVcsDriver.switchRef.checkout", input.cwd, [...checkoutArgs, "--"], {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git checkout failed",
      });

      const refName = yield* runGitStdout("GitVcsDriver.switchRef.currentBranch", input.cwd, [
        "branch",
        "--show-current",
      ]).pipe(Effect.map((stdout) => stdout.trim() || null));

      return { refName };
    },
  );

  const createRef: GitVcsDriver.GitVcsDriver["Service"]["createRef"] = Effect.fn("createRef")(
    function* (input) {
      yield* executeGit("GitVcsDriver.createRef", input.cwd, ["branch", input.refName], {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch create failed",
      });
      if (input.switchRef) {
        yield* switchRef({ cwd: input.cwd, refName: input.refName });
      }

      return { refName: input.refName };
    },
  );

  const initRepo: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (input) =>
    executeGit("GitVcsDriver.initRepo", input.cwd, ["init"], {
      timeoutMs: 10_000,
      fallbackErrorDetail: "git init failed",
    }).pipe(Effect.asVoid);

  const listLocalBranchNames: GitVcsDriver.GitVcsDriver["Service"]["listLocalBranchNames"] = (
    cwd,
  ) =>
    runGitStdout("GitVcsDriver.listLocalBranchNames", cwd, [
      "branch",
      "--list",
      "--no-column",
      "--format=%(refname:short)",
    ]).pipe(
      Effect.map((stdout) => {
        const branchNames: Array<string> = [];
        for (const line of stdout.split("\n")) {
          const branchName = line.trim();
          if (branchName.length > 0) {
            branchNames.push(branchName);
          }
        }
        return branchNames;
      }),
    );

  const isGitMetadataSegment = (segment: string): boolean =>
    segment.replace(/[. ]+$/, "").toLowerCase() === ".git";

  const isWithinCanonicalDirectory = (candidate: string, root: string): boolean => {
    const rel = path.relative(root, candidate);
    return (
      rel === "" ||
      (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !path.isAbsolute(rel))
    );
  };

  const canonicalizeExistingAncestor = Effect.fn("GitVcsDriver.canonicalizeExistingAncestor")(
    function* (targetPath: string) {
      let current = path.resolve(targetPath);
      const pendingSegments: string[] = [];
      while (true) {
        const resolved = yield* fileSystem.realPath(current).pipe(
          Effect.map((real) => Option.some(real)),
          Effect.orElseSucceed(() => Option.none<string>()),
        );
        if (Option.isSome(resolved)) {
          return pendingSegments.length === 0
            ? resolved.value
            : path.join(resolved.value, ...pendingSegments.toReversed());
        }
        const parent = path.dirname(current);
        if (parent === current) {
          return path.resolve(targetPath);
        }
        pendingSegments.push(path.basename(current));
        current = parent;
      }
    },
  );

  const normalizeDiscardRelativePath = (
    operation: string,
    cwd: string,
    rawPath: string,
  ): Effect.Effect<string, GitCommandError> => {
    const normalized = rawPath
      .trim()
      .replaceAll("\\", "/")
      .replace(/^(?:\.\/)+/, "");
    const segments = normalized.split("/");
    const hasInvalidSegment =
      normalized.length === 0 ||
      normalized.includes("\0") ||
      normalized.includes("\r") ||
      normalized.includes("\n") ||
      normalized.startsWith("/") ||
      /^[a-zA-Z]:/.test(normalized) ||
      segments.some(
        (segment) =>
          segment.length === 0 ||
          segment === "." ||
          segment === ".." ||
          isGitMetadataSegment(segment),
      );
    if (hasInvalidSegment) {
      return Effect.fail(
        new GitCommandError({
          operation,
          command: "git discardFile",
          cwd,
          detail: `Refusing to discard invalid relative path '${rawPath}'.`,
        }),
      );
    }
    return Effect.succeed(normalized);
  };

  const assertDiscardPathConfinement = Effect.fn("GitVcsDriver.assertDiscardPathConfinement")(
    function* (input: {
      readonly operation: string;
      readonly cwd: string;
      readonly repoRoot: string;
      readonly realRepoRoot: string;
      readonly realBoundaryRoot: string;
      readonly cleanPath: string;
    }) {
      const targetAbs = path.resolve(input.repoRoot, input.cleanPath);
      const relFromRoot = path.relative(input.repoRoot, targetAbs).replaceAll("\\", "/");
      const relSegments = relFromRoot.split("/");
      if (
        relFromRoot.length === 0 ||
        relFromRoot === "." ||
        relFromRoot === ".." ||
        relFromRoot.startsWith("../") ||
        path.isAbsolute(relFromRoot) ||
        relSegments.some((segment) => isGitMetadataSegment(segment))
      ) {
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git discardFile",
          cwd: input.cwd,
          detail: `Path '${input.cleanPath}' escapes repository root.`,
        });
      }

      const canonicalParent = yield* canonicalizeExistingAncestor(path.dirname(targetAbs));
      const canonicalTarget = path.join(canonicalParent, path.basename(targetAbs));
      if (
        !isWithinCanonicalDirectory(canonicalTarget, input.realRepoRoot) ||
        !isWithinCanonicalDirectory(canonicalTarget, input.realBoundaryRoot)
      ) {
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git discardFile",
          cwd: input.cwd,
          detail: `Path '${input.cleanPath}' resolves outside the allowed workspace boundary.`,
        });
      }

      const canonicalRelSegments = path
        .relative(input.realRepoRoot, canonicalTarget)
        .replaceAll("\\", "/")
        .split("/");
      if (canonicalRelSegments.some((segment) => isGitMetadataSegment(segment))) {
        return yield* new GitCommandError({
          operation: input.operation,
          command: "git discardFile",
          cwd: input.cwd,
          detail: `Refusing to discard Git metadata path '${input.cleanPath}'.`,
        });
      }

      return { targetAbs };
    },
  );

  const discardSingleWorkingTreePath = Effect.fn("GitVcsDriver.discardSingleWorkingTreePath")(
    function* (input: {
      readonly cwd: string;
      readonly repoRoot: string;
      readonly realRepoRoot: string;
      readonly realBoundaryRoot: string;
      readonly cleanPath: string;
    }) {
      const operation = "GitVcsDriver.discardFile";
      const { cleanPath, repoRoot } = input;
      const { targetAbs } = yield* assertDiscardPathConfinement({
        operation,
        cwd: input.cwd,
        repoRoot,
        realRepoRoot: input.realRepoRoot,
        realBoundaryRoot: input.realBoundaryRoot,
        cleanPath,
      });

      const inHead = yield* executeGit(
        `${operation}.checkHead`,
        repoRoot,
        ["cat-file", "-t", `HEAD:${cleanPath}`],
        { allowNonZeroExit: true },
      );
      if (inHead.exitCode === 0) {
        const objectType = inHead.stdout.trim();
        if (objectType !== "blob") {
          return yield* new GitCommandError({
            operation,
            command: "git discardFile",
            cwd: input.cwd,
            detail: `Refusing to discard non-file Git object '${cleanPath}' (${objectType || "unknown"}).`,
          });
        }
        yield* executeGit(`${operation}.checkoutHead`, repoRoot, [
          "--literal-pathspecs",
          "checkout",
          "HEAD",
          "--",
          cleanPath,
        ]);
        return;
      }

      const inIndex = yield* executeGit(
        `${operation}.checkIndex`,
        repoRoot,
        ["--literal-pathspecs", "ls-files", "-z", "--error-unmatch", "--", cleanPath],
        { allowNonZeroExit: true },
      );
      if (inIndex.exitCode === 0) {
        const indexPaths = splitNullSeparatedGitStdoutPaths(inIndex);
        if (indexPaths.length === 0 || !indexPaths.every((entry) => entry === cleanPath)) {
          return yield* new GitCommandError({
            operation,
            command: "git discardFile",
            cwd: input.cwd,
            detail: `Refusing to discard directory or multi-file index target '${cleanPath}'.`,
          });
        }
        yield* executeGit(`${operation}.rmStaged`, repoRoot, [
          "--literal-pathspecs",
          "rm",
          "-f",
          "--",
          cleanPath,
        ]);
        return;
      }

      const isSymlink = yield* fileSystem.readLink(targetAbs).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!isSymlink) {
        const targetInfo = yield* fileSystem.stat(targetAbs).pipe(
          Effect.map((info) => Option.some(info)),
          Effect.orElseSucceed(() => Option.none()),
        );
        if (Option.isSome(targetInfo) && targetInfo.value.type === "Directory") {
          return yield* new GitCommandError({
            operation,
            command: "git discardFile",
            cwd: input.cwd,
            detail: `Refusing to discard directory '${cleanPath}'.`,
          });
        }
      }

      const untracked = yield* executeGit(
        `${operation}.checkUntracked`,
        repoRoot,
        [
          "--literal-pathspecs",
          "ls-files",
          "--others",
          "--exclude-standard",
          "-z",
          "--",
          cleanPath,
        ],
        { allowNonZeroExit: true },
      );
      const untrackedPaths = splitNullSeparatedGitStdoutPaths(untracked);
      if (untracked.exitCode === 0 && untrackedPaths.includes(cleanPath)) {
        // Re-verify canonical parent confinement immediately before unlink.
        yield* assertDiscardPathConfinement({
          operation,
          cwd: input.cwd,
          repoRoot,
          realRepoRoot: input.realRepoRoot,
          realBoundaryRoot: input.realBoundaryRoot,
          cleanPath,
        });
        yield* fileSystem.remove(targetAbs, { recursive: false, force: true }).pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                operation,
                command: "remove untracked file",
                cwd: repoRoot,
                detail: `Failed to remove untracked file '${cleanPath}'.`,
                cause,
              }),
          ),
        );
      }
    },
  );

  const discardFile: GitVcsDriver.GitVcsDriver["Service"]["discardFile"] = Effect.fn(
    "GitVcsDriver.discardFile",
  )(function* (input: VcsDiscardFileInput) {
    const operation = "GitVcsDriver.discardFile";
    // Validate and normalize both paths before performing any repository mutation.
    const cleanRelativePath = yield* normalizeDiscardRelativePath(
      operation,
      input.cwd,
      input.relativePath,
    );
    const cleanPreviousPath =
      input.previousPath !== undefined && input.previousPath !== input.relativePath
        ? yield* normalizeDiscardRelativePath(operation, input.cwd, input.previousPath)
        : undefined;

    const topLevelResult = yield* executeGit(`${operation}.topLevel`, input.cwd, [
      "rev-parse",
      "--show-toplevel",
    ]);
    const repoRoot = topLevelResult.stdout.trim();
    if (repoRoot.length === 0) {
      return yield* new GitCommandError({
        operation,
        command: "git rev-parse --show-toplevel",
        cwd: input.cwd,
        detail: "Unable to resolve repository root.",
      });
    }

    const [realRepoRoot, realCwd] = yield* Effect.all([
      canonicalizeExistingAncestor(repoRoot),
      canonicalizeExistingAncestor(input.cwd),
    ]);
    const realBoundaryRoot = isWithinCanonicalDirectory(realCwd, realRepoRoot)
      ? realCwd
      : realRepoRoot;

    // Verify confinement for both paths upfront so an invalid previousPath
    // never leaves relativePath partially mutated.
    yield* assertDiscardPathConfinement({
      operation,
      cwd: input.cwd,
      repoRoot,
      realRepoRoot,
      realBoundaryRoot,
      cleanPath: cleanRelativePath,
    });
    if (cleanPreviousPath !== undefined) {
      yield* assertDiscardPathConfinement({
        operation,
        cwd: input.cwd,
        repoRoot,
        realRepoRoot,
        realBoundaryRoot,
        cleanPath: cleanPreviousPath,
      });
    }

    yield* discardSingleWorkingTreePath({
      cwd: input.cwd,
      repoRoot,
      realRepoRoot,
      realBoundaryRoot,
      cleanPath: cleanRelativePath,
    });
    if (cleanPreviousPath !== undefined && cleanPreviousPath !== cleanRelativePath) {
      yield* discardSingleWorkingTreePath({
        cwd: input.cwd,
        repoRoot,
        realRepoRoot,
        realBoundaryRoot,
        cleanPath: cleanPreviousPath,
      });
    }
  });

  return {
    createWorktree,
    fetchPullRequestBranch,
    fetchRemote,
    resolveRemoteTrackingCommit,
    fetchRemoteBranch,
    fetchRemoteTrackingBranch,
    setBranchUpstream,
    removeWorktree,
    renameBranch,
    switchRef,
    createRef,
    initRepo,
    listLocalBranchNames,
    discardFile,
  };
}

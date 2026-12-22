import * as NodeOS from "node:os";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import { GitCommandError, type VcsDiscardFileInput } from "@t3tools/contracts";
import { parseRemoteRefWithRemoteNames } from "../../git/remoteRefs.ts";
import {
  canonicalizePathBestEffort,
  isGitMetadataSegment,
  isPathWithinCanonicalRoot,
} from "../../pathSecurity.ts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import type { GitCommandExecutor } from "./execution.ts";
import { describeWorktreeAddFailure } from "./failureDetail.ts";
import {
  STATUS_UPSTREAM_REFRESH_ENV,
  WORKTREE_ADD_TIMEOUT_MS,
  assertSafeGitRef,
  deriveLocalBranchNameFromRemoteRef,
  gitCommandContext,
  parseTrackingBranchByUpstreamRef,
  shouldEnableGitLongPaths,
  splitNullSeparatedGitStdoutPaths,
} from "./parsers.ts";
import type { GitStatusAndRemotes } from "./statusAndRemotes.ts";
import { withWorktreeLinksDetached } from "../worktreeLinks.ts";

export interface RefsAndWorktreesDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly worktreesDir: string;
  readonly executor: GitCommandExecutor;
  readonly statusAndRemotes: GitStatusAndRemotes;
}

export function makeRefsAndWorktrees(deps: RefsAndWorktreesDeps) {
  const { fileSystem, path, worktreesDir, executor, statusAndRemotes } = deps;
  const { executeGit, executeGitWithStableDiagnostics, runGit, runGitStdout } = executor;
  const { branchExists, listRemoteNames, resolveAvailableBranchName, resolvePrimaryRemoteName } =
    statusAndRemotes;

  const createWorktree: GitVcsDriver.GitVcsDriver["Service"]["createWorktree"] = Effect.fn(
    "createWorktree",
  )(function* (input) {
    const refName = yield* assertSafeGitRef(
      "GitVcsDriver.createWorktree",
      input.cwd,
      input.refName,
      "refName",
    );
    const newRefName =
      input.newRefName !== undefined
        ? yield* assertSafeGitRef(
            "GitVcsDriver.createWorktree",
            input.cwd,
            input.newRefName,
            "newRefName",
          )
        : undefined;
    const baseRefName =
      input.baseRefName !== undefined
        ? yield* assertSafeGitRef(
            "GitVcsDriver.createWorktree",
            input.cwd,
            input.baseRefName,
            "baseRefName",
          )
        : undefined;

    const targetBranch = newRefName ?? refName;
    const sanitizedBranch = targetBranch.replace(/[/\\]+/g, "-").replace(/^\.+/, "") || "worktree";
    const repoName = path.basename(input.cwd);
    const worktreePath = yield* Effect.gen(function* () {
      if (input.path !== null) {
        return input.path;
      }
      const repoWorktreesRoot = path.resolve(worktreesDir, repoName);
      const candidatePath = path.resolve(repoWorktreesRoot, sanitizedBranch);
      if (
        candidatePath === repoWorktreesRoot ||
        !isWithinCanonicalDirectory(candidatePath, repoWorktreesRoot)
      ) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.createWorktree",
            cwd: input.cwd,
            args: [],
          }),
          detail: `Derived worktree path '${candidatePath}' escapes the managed worktrees directory.`,
        });
      }
      return candidatePath;
    });
    const args = newRefName
      ? ["worktree", "add", "-b", newRefName, "--", worktreePath, refName]
      : ["worktree", "add", "--", worktreePath, refName];

    const platform = yield* HostProcessPlatform;
    if (platform === "win32") {
      const probe = yield* executeGit(
        "GitVcsDriver.createWorktree.readLongPaths",
        input.cwd,
        ["config", "--get", "core.longpaths"],
        { allowNonZeroExit: true },
      ).pipe(Effect.orElseSucceed(() => ({ exitCode: null, stdout: "" })));
      if (shouldEnableGitLongPaths(platform, probe)) {
        // Repository-local, so every later git command in the worktree sees it too.
        yield* runGit("GitVcsDriver.createWorktree.enableLongPaths", input.cwd, [
          "config",
          "--local",
          "core.longpaths",
          "true",
        ]).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("could not turn on core.longpaths before adding a worktree", {
              cause,
            }),
          ),
        );
      }
    }

    // `LC_ALL=C` keeps git's refusals in English so they classify on localised installs.
    yield* executeGitWithStableDiagnostics("GitVcsDriver.createWorktree", input.cwd, args, {
      fallbackErrorDetail: "git worktree add failed",
      describeFailure: (stderr) =>
        describeWorktreeAddFailure(stderr, {
          cwd: input.cwd,
          worktreePath,
          branch: targetBranch,
          homeDir: NodeOS.homedir(),
        }),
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

    if (newRefName && baseRefName) {
      const remoteNames = yield* listRemoteNames(input.cwd).pipe(Effect.orElseSucceed(() => []));
      const parsedBaseRef = parseRemoteRefWithRemoteNames(
        baseRefName,
        remoteNames.toSorted((left, right) => right.length - left.length),
      );
      const baseBranch = yield* assertSafeGitRef(
        "GitVcsDriver.createWorktree.configureBaseRef",
        input.cwd,
        parsedBaseRef?.branchName ?? baseRefName,
        "baseBranch",
      );
      yield* runGit("GitVcsDriver.createWorktree.configureBaseRef", input.cwd, [
        "config",
        "--",
        `branch.${newRefName}.gh-merge-base`,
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
      const branch = yield* assertSafeGitRef(
        "GitVcsDriver.fetchPullRequestBranch",
        input.cwd,
        input.branch,
        "branch",
      );
      const remoteName = yield* assertSafeGitRef(
        "GitVcsDriver.fetchPullRequestBranch",
        input.cwd,
        yield* resolvePrimaryRemoteName(input.cwd),
        "remoteName",
      );
      yield* executeGit(
        "GitVcsDriver.fetchPullRequestBranch",
        input.cwd,
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--",
          remoteName,
          `+refs/pull/${input.prNumber}/head:refs/heads/${branch}`,
        ],
        {
          fallbackErrorDetail: "git fetch pull request branch failed",
        },
      );
    });

  const fetchRemote: GitVcsDriver.GitVcsDriver["Service"]["fetchRemote"] = Effect.fn("fetchRemote")(
    function* (input) {
      const remoteName = yield* assertSafeGitRef(
        "GitVcsDriver.fetchRemote",
        input.cwd,
        input.remoteName,
        "remoteName",
      );
      yield* executeGit(
        "GitVcsDriver.fetchRemote",
        input.cwd,
        ["fetch", "--quiet", "--", remoteName],
        {
          env: STATUS_UPSTREAM_REFRESH_ENV,
          fallbackErrorDetail: `git fetch ${remoteName} failed`,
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
    const remoteName = yield* assertSafeGitRef(
      "GitVcsDriver.fetchRemoteBranch",
      input.cwd,
      input.remoteName,
      "remoteName",
    );
    const remoteBranch = yield* assertSafeGitRef(
      "GitVcsDriver.fetchRemoteBranch",
      input.cwd,
      input.remoteBranch,
      "remoteBranch",
    );
    const localBranch = yield* assertSafeGitRef(
      "GitVcsDriver.fetchRemoteBranch",
      input.cwd,
      input.localBranch,
      "localBranch",
    );
    yield* runGit("GitVcsDriver.fetchRemoteBranch.fetch", input.cwd, [
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      remoteName,
      `+refs/heads/${remoteBranch}:refs/remotes/${remoteName}/${remoteBranch}`,
    ]);

    const localBranchAlreadyExists = yield* branchExists(input.cwd, localBranch);
    const targetRef = `${remoteName}/${remoteBranch}`;
    yield* runGit(
      "GitVcsDriver.fetchRemoteBranch.materialize",
      input.cwd,
      localBranchAlreadyExists
        ? ["branch", "--force", "--", localBranch, targetRef]
        : ["branch", "--", localBranch, targetRef],
    );
  });

  const fetchRemoteTrackingBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteTrackingBranch"] =
    Effect.fn("fetchRemoteTrackingBranch")(function* (input) {
      const remoteName = yield* assertSafeGitRef(
        "GitVcsDriver.fetchRemoteTrackingBranch",
        input.cwd,
        input.remoteName,
        "remoteName",
      );
      const remoteBranch = yield* assertSafeGitRef(
        "GitVcsDriver.fetchRemoteTrackingBranch",
        input.cwd,
        input.remoteBranch,
        "remoteBranch",
      );
      yield* runGit("GitVcsDriver.fetchRemoteTrackingBranch", input.cwd, [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        remoteName,
        `+refs/heads/${remoteBranch}:refs/remotes/${remoteName}/${remoteBranch}`,
      ]);
    });

  const setBranchUpstream: GitVcsDriver.GitVcsDriver["Service"]["setBranchUpstream"] = Effect.fn(
    "setBranchUpstream",
  )(function* (input) {
    const remoteName = yield* assertSafeGitRef(
      "GitVcsDriver.setBranchUpstream",
      input.cwd,
      input.remoteName,
      "remoteName",
    );
    const remoteBranch = yield* assertSafeGitRef(
      "GitVcsDriver.setBranchUpstream",
      input.cwd,
      input.remoteBranch,
      "remoteBranch",
    );
    const branch = yield* assertSafeGitRef(
      "GitVcsDriver.setBranchUpstream",
      input.cwd,
      input.branch,
      "branch",
    );
    yield* runGit("GitVcsDriver.setBranchUpstream", input.cwd, [
      "branch",
      `--set-upstream-to=${remoteName}/${remoteBranch}`,
      "--",
      branch,
    ]);
  });

  const removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"] = Effect.fn(
    "removeWorktree",
  )(function* (input) {
    const args = ["worktree", "remove"];
    if (input.force) {
      args.push("--force");
    }
    args.push("--", input.path);
    const operation = "GitVcsDriver.removeWorktree";
    yield* withWorktreeLinksDetached(
      path.resolve(input.cwd, input.path),
      executeGit(operation, input.cwd, args, {
        timeoutMs: 15_000,
        fallbackErrorDetail: "git worktree remove failed",
      }),
    ).pipe(
      Effect.catchTag("WorktreeLinksError", ({ detail, cause }) =>
        Effect.fail(
          new GitCommandError({
            ...gitCommandContext({ operation, cwd: input.cwd, args }),
            detail,
            cause,
          }),
        ),
      ),
    );
  });

  const renameBranch: GitVcsDriver.GitVcsDriver["Service"]["renameBranch"] = Effect.fn(
    "renameBranch",
  )(function* (input) {
    const oldBranch = yield* assertSafeGitRef(
      "GitVcsDriver.renameBranch",
      input.cwd,
      input.oldBranch,
      "oldBranch",
    );
    const newBranch = yield* assertSafeGitRef(
      "GitVcsDriver.renameBranch",
      input.cwd,
      input.newBranch,
      "newBranch",
    );
    if (oldBranch === newBranch) {
      return { branch: newBranch };
    }
    const targetBranch = yield* resolveAvailableBranchName(input.cwd, newBranch);

    yield* executeGit(
      "GitVcsDriver.renameBranch",
      input.cwd,
      ["branch", "-m", "--", oldBranch, targetBranch],
      {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch rename failed",
      },
    );

    return { branch: targetBranch };
  });

  const switchRef: GitVcsDriver.GitVcsDriver["Service"]["switchRef"] = Effect.fn("switchRef")(
    function* (input) {
      const requestedRef = yield* assertSafeGitRef(
        "GitVcsDriver.switchRef",
        input.cwd,
        input.refName,
        "refName",
      );
      const [localInputExists, remoteExists] = yield* Effect.all(
        [
          executeGit(
            "GitVcsDriver.switchRef.localInputExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/heads/${requestedRef}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
          executeGit(
            "GitVcsDriver.switchRef.remoteExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/remotes/${requestedRef}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
        ],
        { concurrency: "unbounded" },
      );

      const rawLocalTrackingBranch = remoteExists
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
                ? parseTrackingBranchByUpstreamRef(result.stdout, requestedRef)
                : null,
            ),
          )
        : null;
      const localTrackingBranch =
        rawLocalTrackingBranch !== null
          ? yield* assertSafeGitRef(
              "GitVcsDriver.switchRef",
              input.cwd,
              rawLocalTrackingBranch,
              "localTrackingBranch",
            )
          : null;

      const localTrackedBranchCandidate = deriveLocalBranchNameFromRemoteRef(requestedRef);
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
        ? ["checkout", requestedRef]
        : remoteExists && !localTrackingBranch && localTrackedBranchTargetExists
          ? ["checkout", requestedRef]
          : remoteExists && !localTrackingBranch
            ? ["checkout", "--track", requestedRef]
            : remoteExists && localTrackingBranch
              ? ["checkout", localTrackingBranch]
              : ["checkout", requestedRef];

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
      const refName = yield* assertSafeGitRef(
        "GitVcsDriver.createRef",
        input.cwd,
        input.refName,
        "refName",
      );
      yield* executeGit("GitVcsDriver.createRef", input.cwd, ["branch", "--", refName], {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git branch create failed",
      });
      if (input.switchRef) {
        yield* switchRef({ cwd: input.cwd, refName });
      }

      return { refName };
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

  const isWithinCanonicalDirectory = isPathWithinCanonicalRoot;

  const canonicalizeExistingAncestor = (targetPath: string) =>
    canonicalizePathBestEffort(fileSystem, path, targetPath);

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

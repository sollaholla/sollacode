import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/unstable/process";

import { ServerConfig } from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeCommitAndDiff } from "./gitDriver/commitAndDiff.ts";
import { makeGitCommandExecutor } from "./gitDriver/execution.ts";
import { splitNullSeparatedGitStdoutPaths } from "./gitDriver/parsers.ts";
import { makeRefsAndWorktrees } from "./gitDriver/refsAndWorktrees.ts";
import { makeRepositoryCache } from "./gitDriver/repositoryCache.ts";
import { makeStatusAndRemotes } from "./gitDriver/statusAndRemotes.ts";

export { splitNullSeparatedGitStdoutPaths };

export const makeGitVcsDriverCore = Effect.fn("makeGitVcsDriverCore")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { worktreesDir } = yield* ServerConfig;
  const crypto = yield* Crypto.Crypto;

  const executor = makeGitCommandExecutor({
    fileSystem,
    path,
    commandSpawner,
  });

  const repoCache = yield* makeRepositoryCache({
    fileSystem,
    path,
    executor,
  });

  const statusAndRemotes = yield* makeStatusAndRemotes({
    fileSystem,
    path,
    executor,
    repoCache,
  });

  const commitAndDiff = makeCommitAndDiff({
    fileSystem,
    path,
    crypto,
    executor,
    statusAndRemotes,
  });

  const refsAndWorktrees = makeRefsAndWorktrees({
    fileSystem,
    path,
    worktreesDir,
    executor,
    statusAndRemotes,
  });

  const initRepoWithListRefsInvalidation: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (
    input,
  ) =>
    refsAndWorktrees
      .initRepo(input)
      .pipe(Effect.ensuring(repoCache.invalidateInitRepoCaches(input.cwd)));

  return GitVcsDriver.GitVcsDriver.of({
    execute: executor.execute,
    status: statusAndRemotes.status,
    statusDetails: statusAndRemotes.statusDetails,
    statusDetailsLocal: statusAndRemotes.statusDetailsLocal,
    statusDetailsRemote: statusAndRemotes.statusDetailsRemote,
    prepareCommitContext: commitAndDiff.prepareCommitContext,
    commit: (cwd, subject, body, options) =>
      repoCache.withListRefsInvalidation(cwd, commitAndDiff.commit(cwd, subject, body, options)),
    pushCurrentBranch: (cwd, fallbackBranch, options) =>
      repoCache.withListRefsInvalidation(
        cwd,
        commitAndDiff.pushCurrentBranch(cwd, fallbackBranch, options),
      ),
    pullCurrentBranch: (cwd) =>
      repoCache.withListRefsInvalidation(cwd, commitAndDiff.pullCurrentBranch(cwd)),
    readRangeContext: commitAndDiff.readRangeContext,
    getReviewDiffPreview: commitAndDiff.getReviewDiffPreview,
    readConfigValue: commitAndDiff.readConfigValue,
    listRefs: repoCache.listRefs,
    createWorktree: (input) =>
      repoCache.withListRefsInvalidation(input.cwd, refsAndWorktrees.createWorktree(input)),
    fetchPullRequestBranch: (input) =>
      repoCache.withListRefsInvalidation(input.cwd, refsAndWorktrees.fetchPullRequestBranch(input)),
    ensureRemote: (input) =>
      repoCache.withListRefsInvalidation(input.cwd, statusAndRemotes.ensureRemote(input)),
    findPrimaryRemoteName: statusAndRemotes.findPrimaryRemoteName,
    resolvePrimaryRemoteName: statusAndRemotes.resolvePrimaryRemoteName,
    resolveDefaultBranchName: statusAndRemotes.resolveDefaultBranchName,
    fetchRemote: (input) =>
      repoCache.withListRefsInvalidation(input.cwd, refsAndWorktrees.fetchRemote(input)),
    resolveRemoteTrackingCommit: refsAndWorktrees.resolveRemoteTrackingCommit,
    fetchRemoteBranch: (input) =>
      repoCache.withListRefsInvalidation(input.cwd, refsAndWorktrees.fetchRemoteBranch(input)),
    fetchRemoteTrackingBranch: (input) =>
      repoCache.withListRefsInvalidation(
        input.cwd,
        refsAndWorktrees.fetchRemoteTrackingBranch(input),
      ),
    setBranchUpstream: (input) =>
      repoCache.withListRefsInvalidation(input.cwd, refsAndWorktrees.setBranchUpstream(input)),
    removeWorktree: (input) =>
      repoCache.withListRefsInvalidation(input.cwd, refsAndWorktrees.removeWorktree(input)),
    renameBranch: (input) =>
      repoCache.withListRefsInvalidation(input.cwd, refsAndWorktrees.renameBranch(input)),
    createRef: (input) =>
      repoCache.withListRefsInvalidation(input.cwd, refsAndWorktrees.createRef(input)),
    switchRef: (input) =>
      repoCache.withListRefsInvalidation(input.cwd, refsAndWorktrees.switchRef(input)),
    discardFile: (input) =>
      repoCache.withStatusStaticInvalidation(input.cwd, refsAndWorktrees.discardFile(input)),
    initRepo: initRepoWithListRefsInvalidation,
    listLocalBranchNames: refsAndWorktrees.listLocalBranchNames,
  });
});

import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import { GitCommandError } from "@t3tools/contracts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import {
  parseRemoteNames,
  parseRemoteNamesInGitOrder,
  parseRemoteRefWithRemoteNames,
} from "../../git/remoteRefs.ts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import type { GitCommandExecutor } from "./execution.ts";
import {
  CURRENT_BRANCH_TRACKING_ARGS,
  DEFAULT_BASE_BRANCH_CANDIDATES,
  NON_REPOSITORY_REMOTE_STATUS_DETAILS,
  NON_REPOSITORY_STATUS_DETAILS,
  STATUS_UPSTREAM_REFRESH_ENV,
  assertSafeGitCliOperand,
  assertSafeGitRef,
  gitCommandContext,
  isMissingGitCwdError,
  isNonRepositoryGitStderr,
  isUnbornHeadStderr,
  parseBranchAb,
  parseCurrentBranchTracking,
  parseDefaultBranchFromRemoteHeadRef,
  parseNumstatEntries,
  parsePorcelainPath,
  parseRemoteFetchUrls,
  parseUpstreamRefByFirstSeparator,
  parseUpstreamRefWithRemoteNames,
  sanitizeRemoteName,
  type CurrentBranchTracking,
  type UpstreamDivergence,
} from "./parsers.ts";
import type { GitRepositoryCache } from "./repositoryCache.ts";

const STATUS_UPSTREAM_REFRESH_INTERVAL = Duration.seconds(15);
const STATUS_UPSTREAM_REFRESH_TIMEOUT = Duration.seconds(5);
const STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN = Duration.seconds(30);
const STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN = Duration.minutes(15);
const STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY = 2_048;

class StatusRemoteRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  remoteName: string;
}> {}

function statusUpstreamRefreshFailureCooldown(consecutiveFailures: number): Duration.Duration {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const cooldownMs =
    Duration.toMillis(STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(cooldownMs), STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN);
}

/**
 * Where a base-branch lookup reads the primary remote from. Status polls accept `cached`;
 * anything that acts on the answer, such as a push, needs `fresh`.
 */
type RemoteLookup = "fresh" | "cached";

export interface StatusAndRemotesDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly executor: GitCommandExecutor;
  readonly repoCache: GitRepositoryCache;
}

export const makeStatusAndRemotes = Effect.fnUntraced(function* (deps: StatusAndRemotesDeps) {
  const { fileSystem, path, executor, repoCache } = deps;
  const { executeGit, executeGitWithStableDiagnostics, runGit, runGitStdout } = executor;
  const {
    resolveRepositoryPaths,
    resolveGitCommonDir,
    readOriginDefaultBranch,
    getOriginExistsCached,
    getPrimaryRemoteNameCached,
  } = repoCache;

  const branchExists = (cwd: string, refName: string): Effect.Effect<boolean, GitCommandError> =>
    executeGit(
      "GitVcsDriver.branchExists",
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/heads/${refName}`],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const resolveAvailableBranchName = Effect.fn("resolveAvailableBranchName")(function* (
    cwd: string,
    desiredBranch: string,
  ) {
    const isDesiredTaken = yield* branchExists(cwd, desiredBranch);
    if (!isDesiredTaken) {
      return desiredBranch;
    }

    for (let suffix = 1; suffix <= 100; suffix += 1) {
      const candidate = `${desiredBranch}-${suffix}`;
      const isCandidateTaken = yield* branchExists(cwd, candidate);
      if (!isCandidateTaken) {
        return candidate;
      }
    }

    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.renameBranch",
        cwd,
        args: ["branch", "-m", "--", desiredBranch],
      }),
      detail: `Could not find an available branch name for '${desiredBranch}'.`,
    });
  });

  const readCurrentUpstreamRef = Effect.fn("readCurrentUpstreamRef")(function* (cwd: string) {
    const upstreamRef = yield* runGitStdout(
      "GitVcsDriver.resolveCurrentUpstream",
      cwd,
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));

    if (upstreamRef.length === 0 || upstreamRef === "@{upstream}") {
      return null;
    }
    return upstreamRef;
  });

  /** `knownUpstreamRef` skips the lookup when the caller already read it; null means none. */
  const resolveCurrentUpstream = Effect.fn("resolveCurrentUpstream")(function* (
    cwd: string,
    knownUpstreamRef?: string | null,
  ) {
    const upstreamRef =
      knownUpstreamRef === undefined ? yield* readCurrentUpstreamRef(cwd) : knownUpstreamRef;
    if (upstreamRef === null) {
      return null;
    }

    const remoteNames = yield* runGitStdout("GitVcsDriver.listRemoteNames", cwd, ["remote"]).pipe(
      Effect.map(parseRemoteNames),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    return (
      parseUpstreamRefWithRemoteNames(upstreamRef, remoteNames) ??
      parseUpstreamRefByFirstSeparator(upstreamRef)
    );
  });

  const fetchRemoteForStatus = (
    gitCommonDir: string,
    remoteName: string,
  ): Effect.Effect<void, GitCommandError> => {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    // `--no-auto-gc` (a synonym of `--no-auto-maintenance` that older Git also knows) keeps
    // this poll from starting `git gc --auto`. When that gc fails, for example on a repository
    // with missing objects, Git retries it on every fetch and leaves a full-size `tmp_pack_*`
    // behind each time, so a background poll could fill the disk.
    return assertSafeGitRef(
      "GitVcsDriver.fetchRemoteForStatus",
      fetchCwd,
      remoteName,
      "remoteName",
    ).pipe(
      Effect.flatMap((safeRemoteName) =>
        executeGit(
          "GitVcsDriver.fetchRemoteForStatus",
          fetchCwd,
          [
            "--git-dir",
            gitCommonDir,
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-auto-gc",
            "--",
            safeRemoteName,
          ],
          {
            env: STATUS_UPSTREAM_REFRESH_ENV,
            fallbackErrorDetail: "Background Git fetch exited with a non-zero status.",
            timeoutMs: Duration.toMillis(STATUS_UPSTREAM_REFRESH_TIMEOUT),
          },
        ),
      ),
      Effect.asVoid,
    );
  };

  const statusRemoteRefreshFailureCounts = new Map<string, number>();
  const statusRemoteRefreshFailureKey = (cacheKey: StatusRemoteRefreshCacheKey) =>
    `${cacheKey.gitCommonDir}\0${cacheKey.remoteName}`;
  const recordStatusRemoteRefreshFailure = (cacheKey: StatusRemoteRefreshCacheKey) => {
    const key = statusRemoteRefreshFailureKey(cacheKey);
    const nextCount = (statusRemoteRefreshFailureCounts.get(key) ?? 0) + 1;
    statusRemoteRefreshFailureCounts.delete(key);
    statusRemoteRefreshFailureCounts.set(key, nextCount);
    if (statusRemoteRefreshFailureCounts.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
      const oldestKey = statusRemoteRefreshFailureCounts.keys().next().value;
      if (oldestKey !== undefined) {
        statusRemoteRefreshFailureCounts.delete(oldestKey);
      }
    }
  };
  const clearStatusRemoteRefreshFailures = (cacheKey: StatusRemoteRefreshCacheKey) => {
    statusRemoteRefreshFailureCounts.delete(statusRemoteRefreshFailureKey(cacheKey));
  };
  const refreshStatusRemoteCacheEntry = Effect.fn("refreshStatusRemoteCacheEntry")(function* (
    cacheKey: StatusRemoteRefreshCacheKey,
  ) {
    return yield* fetchRemoteForStatus(cacheKey.gitCommonDir, cacheKey.remoteName).pipe(
      Effect.tap(() => Effect.sync(() => clearStatusRemoteRefreshFailures(cacheKey))),
      Effect.tapError(() => Effect.sync(() => recordStatusRemoteRefreshFailure(cacheKey))),
      Effect.as(true as const),
    );
  });

  const statusRemoteRefreshCache = yield* Cache.makeWith(refreshStatusRemoteCacheEntry, {
    capacity: STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
    // A failed background fetch is intentionally cached and exponentially
    // backed off. Status reads swallow this failure and use the last fetched
    // refs, so repeated thread mounts cannot turn a slow or unavailable remote
    // into a repository-wide Git subprocess storm.
    timeToLive: (exit, cacheKey) =>
      Exit.isSuccess(exit)
        ? STATUS_UPSTREAM_REFRESH_INTERVAL
        : statusUpstreamRefreshFailureCooldown(
            statusRemoteRefreshFailureCounts.get(statusRemoteRefreshFailureKey(cacheKey)) ?? 1,
          ),
  });

  /** Fetches `remoteName` unless a status read fetched it within the refresh interval. */
  const refreshStatusRemoteIfStale = Effect.fnUntraced(function* (cwd: string, remoteName: string) {
    const gitCommonDir = yield* resolveGitCommonDir(cwd);
    yield* Cache.get(
      statusRemoteRefreshCache,
      new StatusRemoteRefreshCacheKey({
        gitCommonDir,
        remoteName,
      }),
    );
  });

  const refreshStatusUpstreamIfStale = Effect.fn("refreshStatusUpstreamIfStale")(function* (
    cwd: string,
    knownUpstreamRef?: string | null,
  ) {
    const upstream = yield* resolveCurrentUpstream(cwd, knownUpstreamRef);
    if (!upstream) return;
    yield* refreshStatusRemoteIfStale(cwd, upstream.remoteName);
  });

  // A status read keeps the last fetched refs when its background fetch fails.
  const ignoreStatusRefreshFailure = (
    refresh: Effect.Effect<void, GitCommandError>,
  ): Effect.Effect<void> =>
    refresh.pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.void : Effect.fail(error),
      }),
      Effect.ignoreCause({ log: true }),
    );

  const resolveDefaultBranchName = (
    cwd: string,
    remoteName: string,
  ): Effect.Effect<string | null, GitCommandError> =>
    executeGit(
      "GitVcsDriver.resolveDefaultBranchName",
      cwd,
      ["symbolic-ref", `refs/remotes/${remoteName}/HEAD`],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        return parseDefaultBranchFromRemoteHeadRef(result.stdout, remoteName);
      }),
    );

  /** `resolveDefaultBranchName(cwd, "origin")`, read through `defaultBranchCache`. */
  const resolveOriginDefaultBranchName = Effect.fnUntraced(function* (cwd: string) {
    const repositoryPaths = yield* resolveRepositoryPaths(cwd).pipe(
      Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
    );
    return repositoryPaths === null
      ? yield* resolveDefaultBranchName(cwd, "origin")
      : yield* readOriginDefaultBranch(repositoryPaths.gitCommonDir);
  });

  const remoteBranchExists = (
    cwd: string,
    remoteName: string,
    refName: string,
  ): Effect.Effect<boolean, GitCommandError> =>
    executeGit(
      "GitVcsDriver.remoteBranchExists",
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/remotes/${remoteName}/${refName}`],
      {
        allowNonZeroExit: true,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const originRemoteExists = (cwd: string): Effect.Effect<boolean, GitCommandError> =>
    executeGit("GitVcsDriver.originRemoteExists", cwd, ["remote", "get-url", "origin"], {
      allowNonZeroExit: true,
    }).pipe(Effect.map((result) => result.exitCode === 0));

  const listRemoteNames = (cwd: string): Effect.Effect<ReadonlyArray<string>, GitCommandError> =>
    runGitStdout("GitVcsDriver.listRemoteNames", cwd, ["remote"]).pipe(
      Effect.map(parseRemoteNamesInGitOrder),
    );

  const resolvePublishBranchName = Effect.fn("resolvePublishBranchName")(function* (
    cwd: string,
    branchName: string,
  ) {
    const remoteNames = yield* listRemoteNames(cwd).pipe(Effect.orElseSucceed(() => []));
    const parsedRemoteRef = parseRemoteRefWithRemoteNames(branchName, remoteNames);
    return parsedRemoteRef?.branchName ?? branchName;
  });

  /**
   * The remote to treat as upstream, or null when the repository has none. A
   * local-only repository is normal, so it is an answer rather than an error.
   * Always asks Git; status polls use `findPrimaryRemoteNameForStatus`.
   */
  const findPrimaryRemoteName = Effect.fn("findPrimaryRemoteName")(function* (cwd: string) {
    if (yield* originRemoteExists(cwd)) {
      return "origin";
    }
    const [firstRemote] = yield* listRemoteNames(cwd);
    return firstRemote ?? null;
  });

  /** `findPrimaryRemoteName`, read through the status caches. */
  const findPrimaryRemoteNameForStatus = Effect.fnUntraced(function* (cwd: string) {
    const repositoryPaths = yield* resolveRepositoryPaths(cwd).pipe(
      Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
    );
    return repositoryPaths === null
      ? yield* findPrimaryRemoteName(cwd)
      : yield* getPrimaryRemoteNameCached(repositoryPaths.gitCommonDir);
  });

  const resolvePrimaryRemoteName = Effect.fn("resolvePrimaryRemoteName")(function* (cwd: string) {
    const remoteName = yield* findPrimaryRemoteName(cwd);
    if (remoteName !== null) {
      return remoteName;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.resolvePrimaryRemoteName",
        cwd,
        args: ["remote"],
      }),
      detail: "No git remote is configured for this repository.",
    });
  });

  const resolvePushRemoteName = Effect.fn("resolvePushRemoteName")(function* (
    cwd: string,
    refName: string,
  ) {
    const branchPushRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.branchPushRemote",
      cwd,
      ["config", "--get", `branch.${refName}.pushRemote`],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    if (branchPushRemote.length > 0) {
      return branchPushRemote;
    }

    const pushDefaultRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.remotePushDefault",
      cwd,
      ["config", "--get", "remote.pushDefault"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    if (pushDefaultRemote.length > 0) {
      return pushDefaultRemote;
    }

    return yield* findPrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
  });

  const ensureRemote: GitVcsDriver.GitVcsDriver["Service"]["ensureRemote"] = Effect.fn(
    "ensureRemote",
  )(function* (input) {
    const safeUrl = yield* assertSafeGitCliOperand(
      "GitVcsDriver.ensureRemote",
      input.cwd,
      input.url,
      "remote url",
    );
    const preferredName = yield* assertSafeGitRef(
      "GitVcsDriver.ensureRemote",
      input.cwd,
      sanitizeRemoteName(input.preferredName),
      "remoteName",
    );
    const normalizedTargetUrl = normalizeGitRemoteUrl(safeUrl);
    const remoteFetchUrls = yield* runGitStdout(
      "GitVcsDriver.ensureRemote.listRemoteUrls",
      input.cwd,
      ["remote", "-v"],
    ).pipe(Effect.map((stdout) => parseRemoteFetchUrls(stdout)));

    for (const [remoteName, remoteUrl] of remoteFetchUrls.entries()) {
      if (normalizeGitRemoteUrl(remoteUrl) === normalizedTargetUrl) {
        return remoteName;
      }
    }

    let remoteName = preferredName;
    let suffix = 1;
    while (remoteFetchUrls.has(remoteName)) {
      remoteName = `${preferredName}-${suffix}`;
      suffix += 1;
    }

    yield* runGit("GitVcsDriver.ensureRemote.add", input.cwd, [
      "remote",
      "add",
      "--",
      remoteName,
      safeUrl,
    ]);
    return remoteName;
  });

  const resolveBaseBranchForNoUpstream = Effect.fn("resolveBaseBranchForNoUpstream")(function* (
    cwd: string,
    refName: string,
    remoteLookup: RemoteLookup = "fresh",
  ) {
    const configuredBaseBranch = yield* runGitStdout(
      "GitVcsDriver.resolveBaseBranchForNoUpstream.config",
      cwd,
      ["config", "--get", "--", `branch.${refName}.gh-merge-base`],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));

    const primaryRemoteName = yield* (
      remoteLookup === "cached" ? findPrimaryRemoteNameForStatus(cwd) : findPrimaryRemoteName(cwd)
    ).pipe(Effect.orElseSucceed(() => null));
    const defaultBranch =
      primaryRemoteName === null
        ? null
        : primaryRemoteName === "origin"
          ? yield* resolveOriginDefaultBranchName(cwd)
          : yield* resolveDefaultBranchName(cwd, primaryRemoteName);
    const candidates = [
      configuredBaseBranch.length > 0 ? configuredBaseBranch : null,
      defaultBranch,
      ...DEFAULT_BASE_BRANCH_CANDIDATES,
    ];

    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }

      const remotePrefix =
        primaryRemoteName && primaryRemoteName !== "origin" ? `${primaryRemoteName}/` : null;
      const normalizedCandidate = candidate.startsWith("origin/")
        ? candidate.slice("origin/".length)
        : remotePrefix && candidate.startsWith(remotePrefix)
          ? candidate.slice(remotePrefix.length)
          : candidate;
      if (normalizedCandidate.length === 0 || normalizedCandidate === refName) {
        continue;
      }

      if (
        primaryRemoteName &&
        (yield* remoteBranchExists(cwd, primaryRemoteName, normalizedCandidate))
      ) {
        return `${primaryRemoteName}/${normalizedCandidate}`;
      }

      if (yield* branchExists(cwd, normalizedCandidate)) {
        return normalizedCandidate;
      }
    }

    return null;
  });

  const computeAheadCountAgainstBase = Effect.fn("computeAheadCountAgainstBase")(function* (
    cwd: string,
    refName: string,
    remoteLookup: RemoteLookup,
  ) {
    const baseRef = yield* resolveBaseBranchForNoUpstream(cwd, refName, remoteLookup);
    if (!baseRef) {
      return 0;
    }
    const safeBaseRef = yield* assertSafeGitRef(
      "GitVcsDriver.computeAheadCountAgainstBase",
      cwd,
      baseRef,
      "baseRef",
    ).pipe(Effect.orElseSucceed(() => null));
    if (!safeBaseRef) {
      return 0;
    }

    const result = yield* executeGit(
      "GitVcsDriver.computeAheadCountAgainstBase",
      cwd,
      ["rev-list", "--count", `${safeBaseRef}..HEAD`, "--"],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      return 0;
    }

    const parsed = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  });

  const readUpstreamDivergence = (
    cwd: string,
    upstreamRef: string,
  ): Effect.Effect<UpstreamDivergence | null, GitCommandError> =>
    assertSafeGitRef(
      "GitVcsDriver.statusDetailsRemote.divergence",
      cwd,
      upstreamRef,
      "upstreamRef",
    ).pipe(
      Effect.flatMap((safeUpstreamRef) =>
        executeGit(
          "GitVcsDriver.statusDetailsRemote.divergence",
          cwd,
          ["rev-list", "--left-right", "--count", `HEAD...${safeUpstreamRef}`, "--"],
          { allowNonZeroExit: true },
        ),
      ),
      Effect.map((divergence) => {
        // Non-zero exit means the tracking ref cannot be resolved (e.g. pruned/gone upstream or unborn HEAD).
        // Treat upstream as unavailable instead of falsely reporting 0 ahead / 0 behind ("up to date").
        if (divergence.exitCode !== 0) return null;
        const [aheadRaw, behindRaw] = divergence.stdout.trim().split(/\s+/);
        const parsedAhead = Number.parseInt(aheadRaw ?? "0", 10);
        const parsedBehind = Number.parseInt(behindRaw ?? "0", 10);
        return {
          upstreamRef,
          aheadCount: Number.isFinite(parsedAhead) ? Math.max(0, parsedAhead) : 0,
          behindCount: Number.isFinite(parsedBehind) ? Math.max(0, parsedBehind) : 0,
        };
      }),
    );

  /** The part of a remote status read that follows the branch and its upstream divergence. */
  const completeStatusDetailsRemote = Effect.fnUntraced(function* (
    cwd: string,
    branch: string | null,
    upstream: UpstreamDivergence | null,
  ) {
    const upstreamRef = upstream?.upstreamRef ?? null;
    const behindCount = upstream?.behindCount ?? 0;
    const aheadCount = upstream
      ? upstream.aheadCount
      : branch
        ? yield* computeAheadCountAgainstBase(cwd, branch, "cached").pipe(
            Effect.orElseSucceed(() => 0),
          )
        : 0;

    const defaultBranch = yield* resolveOriginDefaultBranchName(cwd);
    const isDefaultBranch =
      branch !== null &&
      (branch === defaultBranch ||
        (defaultBranch === null && (branch === "main" || branch === "master")));
    const aheadOfDefaultCount =
      branch && !isDefaultBranch
        ? upstreamRef === null
          ? aheadCount
          : yield* computeAheadCountAgainstBase(cwd, branch, "cached").pipe(
              Effect.orElseSucceed(() => 0),
            )
        : 0;

    return {
      isRepo: true,
      defaultBranch,
      isDefaultBranch,
      branch,
      upstreamRef,
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    } satisfies GitVcsDriver.GitRemoteStatusDetails;
  });

  const readStatusDetailsRemote = Effect.fn("readStatusDetailsRemote")(function* (
    cwd: string,
    knownUpstreamRef?: string | null,
  ) {
    const branchResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetailsRemote.branch",
      cwd,
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );

    if (branchResult === null) {
      return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
    }
    let branch: string | null;
    if (branchResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(branchResult.stderr)) {
        return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
      }
      if (!isUnbornHeadStderr(branchResult.stderr)) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.statusDetailsRemote.branch",
            cwd,
            args: ["rev-parse", "--abbrev-ref", "HEAD"],
          }),
          detail: "Git branch lookup failed.",
          exitCode: branchResult.exitCode,
          stdoutLength: branchResult.stdout.length,
          stderrLength: branchResult.stderr.length,
        });
      }

      const branchValue = yield* runGitStdout(
        "GitVcsDriver.statusDetailsRemote.unbornBranch",
        cwd,
        ["symbolic-ref", "--quiet", "--short", "HEAD"],
      );
      branch = branchValue.trim() || null;
    } else {
      const branchValue = branchResult.stdout.trim();
      branch = branchValue.length > 0 && branchValue !== "HEAD" ? branchValue : null;
    }
    // Only the ref string is needed here, so the remote list that splits a
    // remote name containing "/" from its branch is skipped: one git process
    // fewer on every status poll. A leading "/" is the case the split cannot
    // read, so that one still asks.
    const currentUpstreamRef =
      knownUpstreamRef === undefined ? yield* readCurrentUpstreamRef(cwd) : knownUpstreamRef;
    const upstreamRef =
      currentUpstreamRef === null
        ? null
        : (parseUpstreamRefByFirstSeparator(currentUpstreamRef)?.upstreamRef ??
          (yield* resolveCurrentUpstream(cwd, currentUpstreamRef))?.upstreamRef ??
          null);
    return yield* completeStatusDetailsRemote(
      cwd,
      branch,
      upstreamRef === null ? null : yield* readUpstreamDivergence(cwd, upstreamRef),
    );
  });

  /** Null when the one-process read cannot answer: the step-by-step reads then handle it. */
  const readCurrentBranchTracking = (cwd: string): Effect.Effect<CurrentBranchTracking | null> =>
    executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetailsRemote.tracking",
      cwd,
      CURRENT_BRANCH_TRACKING_ARGS,
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) =>
        result.exitCode === 0 ? parseCurrentBranchTracking(result.stdout) : null,
      ),
      Effect.orElseSucceed(() => null),
    );

  const readStatusDetailsLocal = Effect.fn("readStatusDetailsLocal")(function* (
    cwd: string,
    remoteLookup: RemoteLookup,
  ) {
    const indexResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetails.indexPath",
      cwd,
      ["rev-parse", "--git-path", "index"],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
    if (indexResult === null) return NON_REPOSITORY_STATUS_DETAILS;
    if (indexResult.exitCode === 0) {
      const lockPath = `${path.resolve(cwd, indexResult.stdout.trim())}.lock`;
      const lockError = new GitCommandError({
        operation: "GitVcsDriver.statusDetails.indexPath",
        command: "git",
        cwd,
        detail: "Git index is locked. Status will resume when the index lock is removed.",
      });
      // Status can succeed while locked, repeatedly running LFS clean filters without caching.
      if (
        yield* fileSystem.exists(lockPath).pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                ...lockError,
                detail: "Failed to check the Git index lock.",
                cause,
              }),
          ),
        )
      ) {
        return yield* lockError;
      }
    }
    const statusResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetails.status",
      cwd,
      ["status", "--porcelain=2", "--branch"],
      {
        allowNonZeroExit: true,
      },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );

    if (statusResult === null) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }

    if (statusResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(statusResult.stderr)) {
        return NON_REPOSITORY_STATUS_DETAILS;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.statusDetails.status",
          cwd,
          args: ["status", "--porcelain=2", "--branch"],
        }),
        detail: "Git status failed.",
        exitCode: statusResult.exitCode,
        stdoutLength: statusResult.stdout.length,
        stderrLength: statusResult.stderr.length,
      });
    }

    const repositoryPaths = yield* resolveRepositoryPaths(cwd).pipe(
      Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
    );
    const statusCacheKey = repositoryPaths?.gitCommonDir;
    const [numstatStdout, defaultBranch, hasPrimaryRemote] = yield* Effect.all(
      [
        // Plumbing, because porcelain `git diff` rewrites the index even with
        // GIT_OPTIONAL_LOCKS=0. -M keeps porcelain's rename detection.
        executeGitWithStableDiagnostics(
          "GitVcsDriver.statusDetails.numstat",
          cwd,
          ["diff-index", "-M", "--numstat", "HEAD", "--"],
          { allowNonZeroExit: true },
        ).pipe(
          Effect.flatMap((result) => {
            if (result.exitCode === 0) return Effect.succeed(result.stdout);
            if (isUnbornHeadStderr(result.stderr)) {
              return Effect.map(
                Effect.all([
                  runGitStdout("GitVcsDriver.statusDetails.numstat.unborn", cwd, [
                    "diff-files",
                    "--numstat",
                  ]),
                  runGitStdout("GitVcsDriver.statusDetails.numstat.unborn.staged", cwd, [
                    "diff",
                    "--cached",
                    "--numstat",
                  ]),
                ]),
                ([unstagedStdout, stagedStdout]) => {
                  const staged = parseNumstatEntries(stagedStdout);
                  const unstaged = parseNumstatEntries(unstagedStdout);
                  const map = new Map<string, { insertions: number; deletions: number }>();
                  for (const entry of [...staged, ...unstaged]) {
                    const existing = map.get(entry.path) ?? {
                      insertions: 0,
                      deletions: 0,
                    };
                    existing.insertions += entry.insertions;
                    existing.deletions += entry.deletions;
                    map.set(entry.path, existing);
                  }
                  return Array.from(map.entries())
                    .map(([p, s]) => `${s.insertions}\t${s.deletions}\t${p}`)
                    .join("\n");
                },
              );
            }
            return Effect.fail(
              new GitCommandError({
                ...gitCommandContext({
                  operation: "GitVcsDriver.statusDetails.numstat",
                  cwd,
                  args: ["diff-index", "-M", "--numstat", "HEAD", "--"],
                }),
                detail: "git diff-index HEAD --numstat failed.",
                exitCode: result.exitCode,
                stdoutLength: result.stdout.length,
                stderrLength: result.stderr.length,
              }),
            );
          }),
        ),
        statusCacheKey
          ? readOriginDefaultBranch(statusCacheKey).pipe(Effect.orElseSucceed(() => null))
          : resolveDefaultBranchName(cwd, "origin").pipe(Effect.orElseSucceed(() => null)),
        statusCacheKey
          ? getOriginExistsCached(statusCacheKey).pipe(Effect.orElseSucceed(() => false))
          : originRemoteExists(cwd).pipe(Effect.orElseSucceed(() => false)),
      ],
      { concurrency: "unbounded" },
    );
    const statusStdout = statusResult.stdout;

    let refName: string | null = null;
    let upstreamRef: string | null = null;
    let hasBranchAb = false;
    let aheadCount = 0;
    let behindCount = 0;
    let aheadOfDefaultCount = 0;
    let hasWorkingTreeChanges = false;
    const changedFilesWithoutNumstat = new Set<string>();

    for (const line of statusStdout.split(/\r?\n/g)) {
      if (line.startsWith("# branch.head ")) {
        const value = line.slice("# branch.head ".length).trim();
        refName = value.startsWith("(") ? null : value;
        continue;
      }
      if (line.startsWith("# branch.upstream ")) {
        const value = line.slice("# branch.upstream ".length).trim();
        upstreamRef = value.length > 0 ? value : null;
        continue;
      }
      if (line.startsWith("# branch.ab ")) {
        const value = line.slice("# branch.ab ".length).trim();
        const parsed = parseBranchAb(value);
        hasBranchAb = true;
        aheadCount = parsed.ahead;
        behindCount = parsed.behind;
        continue;
      }
      if (line.trim().length > 0 && !line.startsWith("#")) {
        hasWorkingTreeChanges = true;
        const pathValue = parsePorcelainPath(line);
        if (pathValue) changedFilesWithoutNumstat.add(pathValue);
      }
    }

    // When git reports `# branch.upstream` without `# branch.ab`, the remote-tracking ref
    // is gone/pruned (or HEAD is unborn). Clear upstreamRef so it is not misclassified as up to date.
    if (upstreamRef !== null && !hasBranchAb) {
      upstreamRef = null;
    }

    const fallbackAheadCount =
      !upstreamRef && refName
        ? yield* computeAheadCountAgainstBase(cwd, refName, remoteLookup).pipe(
            Effect.orElseSucceed(() => 0),
          )
        : null;

    if (fallbackAheadCount !== null) {
      aheadCount = fallbackAheadCount;
      behindCount = 0;
    }

    const isDefaultBranch =
      refName !== null &&
      (refName === defaultBranch ||
        (defaultBranch === null && (refName === "main" || refName === "master")));
    if (refName && !isDefaultBranch) {
      aheadOfDefaultCount =
        fallbackAheadCount !== null
          ? fallbackAheadCount
          : yield* computeAheadCountAgainstBase(cwd, refName, remoteLookup).pipe(
              Effect.orElseSucceed(() => 0),
            );
    }

    const numstatEntries = parseNumstatEntries(numstatStdout);
    const fileStatMap = new Map<string, { insertions: number; deletions: number }>();
    for (const entry of numstatEntries) {
      fileStatMap.set(entry.path, { insertions: entry.insertions, deletions: entry.deletions });
    }

    let insertions = 0;
    let deletions = 0;
    const files = Array.from(fileStatMap.entries())
      .map(([filePath, stat]) => {
        insertions += stat.insertions;
        deletions += stat.deletions;
        return { path: filePath, insertions: stat.insertions, deletions: stat.deletions };
      })
      .toSorted((a, b) => a.path.localeCompare(b.path));

    for (const filePath of changedFilesWithoutNumstat) {
      if (fileStatMap.has(filePath)) continue;
      files.push({ path: filePath, insertions: 0, deletions: 0 });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));

    return {
      isRepo: true,
      hasOriginRemote: hasPrimaryRemote,
      isDefaultBranch,
      branch: refName,
      upstreamRef,
      hasWorkingTreeChanges,
      workingTree: {
        files,
        insertions,
        deletions,
      },
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  const statusDetailsLocal: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsLocal"] = Effect.fn(
    "statusDetailsLocal",
  )(function* (cwd) {
    return yield* readStatusDetailsLocal(cwd, "cached");
  });

  const statusDetails: GitVcsDriver.GitVcsDriver["Service"]["statusDetails"] = Effect.fn(
    "statusDetails",
  )(function* (cwd) {
    yield* ignoreStatusRefreshFailure(refreshStatusUpstreamIfStale(cwd));
    return yield* readStatusDetailsLocal(cwd, "fresh");
  });

  const readStatusDetailsRemoteStepwise = Effect.fnUntraced(function* (
    cwd: string,
    options: GitVcsDriver.GitRemoteStatusOptions | undefined,
  ) {
    if (options?.refreshUpstream === false) {
      return yield* readStatusDetailsRemote(cwd);
    }
    // The fetch and the read both need the upstream ref, and fetching does
    // not change it, so it is read once. A failed read leaves each step to
    // read (and report) it on its own.
    const upstreamRef = yield* readCurrentUpstreamRef(cwd).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    yield* ignoreStatusRefreshFailure(refreshStatusUpstreamIfStale(cwd, upstreamRef));
    return yield* readStatusDetailsRemote(cwd, upstreamRef);
  });

  // Status polls run this for every open project, so the branch, its upstream, the
  // upstream's remote and the divergence come from one git process. An unborn HEAD,
  // a folder outside a repository or a missing cwd takes the step-by-step reads, which
  // report each of those.
  const statusDetailsRemote: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsRemote"] =
    Effect.fn("statusDetailsRemote")(function* (cwd, options) {
      const tracking = yield* readCurrentBranchTracking(cwd);
      if (tracking === null) {
        return yield* readStatusDetailsRemoteStepwise(cwd, options);
      }
      const upstream = tracking.upstream;
      if (upstream === null || upstream.remoteName === "." || options?.refreshUpstream === false) {
        return yield* completeStatusDetailsRemote(cwd, tracking.branch, upstream);
      }
      yield* ignoreStatusRefreshFailure(refreshStatusRemoteIfStale(cwd, upstream.remoteName));
      // Counted again because the fetch may have moved the upstream.
      return yield* completeStatusDetailsRemote(
        cwd,
        tracking.branch,
        yield* readUpstreamDivergence(cwd, upstream.upstreamRef),
      );
    });

  const status: GitVcsDriver.GitVcsDriver["Service"]["status"] = (input) =>
    statusDetails(input.cwd).pipe(
      Effect.map((details) => ({
        isRepo: details.isRepo,
        hasPrimaryRemote: details.hasOriginRemote,
        isDefaultRef: details.isDefaultBranch,
        refName: details.branch,
        hasWorkingTreeChanges: details.hasWorkingTreeChanges,
        workingTree: details.workingTree,
        hasUpstream: details.hasUpstream,
        aheadCount: details.aheadCount,
        behindCount: details.behindCount,
        aheadOfDefaultCount: details.aheadOfDefaultCount,
        pr: null,
      })),
    );

  return {
    branchExists,
    resolveAvailableBranchName,
    readCurrentUpstreamRef,
    resolveCurrentUpstream,
    resolveDefaultBranchName,
    resolveOriginDefaultBranchName,
    remoteBranchExists,
    originRemoteExists,
    listRemoteNames,
    resolvePublishBranchName,
    findPrimaryRemoteName,
    resolvePrimaryRemoteName,
    resolvePushRemoteName,
    ensureRemote,
    resolveBaseBranchForNoUpstream,
    computeAheadCountAgainstBase,
    statusDetailsLocal,
    statusDetails,
    statusDetailsRemote,
    status,
  };
});

export type GitStatusAndRemotes = Effect.Success<ReturnType<typeof makeStatusAndRemotes>>;

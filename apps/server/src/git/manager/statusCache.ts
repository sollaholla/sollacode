import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type {
  VcsStatusInput,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
} from "@t3tools/contracts";
import { mergeGitStatusParts } from "@t3tools/shared/git";

import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { isNotGitRepositoryError, prLookupFailureTtl, toStatusPr } from "./pullRequestHelpers.ts";
import type { PullRequestLookup } from "./pullRequestLookup.ts";
import {
  PR_LOOKUP_CACHE_CAPACITY,
  PR_LOOKUP_CACHE_TTL,
  STATUS_RESULT_CACHE_CAPACITY,
  STATUS_RESULT_CACHE_TTL,
  type GitManagerDeps,
  type LastKnownPr,
  type StatusPullRequestSummary,
} from "./types.ts";

const nonRepositoryStatusDetails = {
  isRepo: false,
  hasOriginRemote: false,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
} satisfies GitVcsDriver.GitStatusDetails;

export const makeStatusCache = Effect.fn("GitManager.makeStatusCache")(function* (
  deps: GitManagerDeps,
  prLookup: PullRequestLookup,
) {
  const { gitCore, canonicalizeExistingPath } = deps;
  const {
    resolveHostingProvider,
    resolveBranchHeadContext,
    isUnpublishedBranch,
    findLatestPrForHeadContext,
  } = prLookup;

  const normalizeStatusCacheKey = canonicalizeExistingPath;

  const readLocalStatus = Effect.fn("readLocalStatus")(function* (cwd: string) {
    const details = yield* gitCore
      .statusDetailsLocal(cwd)
      .pipe(
        Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(nonRepositoryStatusDetails)),
      );
    const hostingProvider = details.isRepo
      ? yield* resolveHostingProvider(cwd, details.branch)
      : null;

    return {
      isRepo: details.isRepo,
      ...(hostingProvider ? { sourceControlProvider: hostingProvider } : {}),
      hasPrimaryRemote: details.hasOriginRemote,
      isDefaultRef: details.isDefaultBranch,
      refName: details.branch,
      hasWorkingTreeChanges: details.hasWorkingTreeChanges,
      workingTree: details.workingTree,
    } satisfies VcsStatusLocalResult;
  });

  const localStatusResultCache = yield* Cache.makeWith(readLocalStatus, {
    capacity: STATUS_RESULT_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : Duration.zero),
  });

  const invalidateLocalStatusResultCache = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheKey) => Cache.invalidate(localStatusResultCache, cacheKey)),
    );

  // PR lookups hit the hosting provider's API (gh/glab/...), so they refresh
  // on their own, slower cadence: ahead/behind counts stay fresh on every
  // status poll while the PR association is re-fetched at most once per
  // PR_LOOKUP_CACHE_TTL per branch. Git actions and user-driven refreshes bump
  // the epoch (invalidateStatus) to bypass the cache immediately.
  const prLookupEpochByCwd = new Map<string, number>();
  const prLookupEpoch = (cwd: string) => prLookupEpochByCwd.get(cwd) ?? 0;
  const bumpPrLookupEpoch = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.map((cacheKey) => {
        prLookupEpochByCwd.set(cacheKey, prLookupEpoch(cacheKey) + 1);
      }),
    );

  // Cache keys are NUL-joined [cwd, branch, upstreamRef, defaultBranch, epoch] — none of the
  // segments can contain a NUL byte, and refs are never empty, so "" decodes
  // back to a null ref.
  const prLookupCacheKey = (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
    },
  ) =>
    [
      cwd,
      details.branch,
      details.upstreamRef ?? "",
      details.defaultBranch ?? "",
      String(prLookupEpoch(cwd)),
    ].join("\u0000");

  // Consecutive failures per cache key, so a branch that keeps failing waits
  // longer before the next attempt. Cleared as soon as a lookup succeeds.
  const prLookupFailureStreakByKey = new Map<string, number>();
  const nextPrLookupFailureTtl = (key: string) => {
    if (
      !prLookupFailureStreakByKey.has(key) &&
      prLookupFailureStreakByKey.size >= PR_LOOKUP_CACHE_CAPACITY
    ) {
      const oldestKey = prLookupFailureStreakByKey.keys().next().value;
      if (oldestKey !== undefined) {
        prLookupFailureStreakByKey.delete(oldestKey);
      }
    }
    const streak = (prLookupFailureStreakByKey.get(key) ?? 0) + 1;
    prLookupFailureStreakByKey.set(key, streak);
    return prLookupFailureTtl(streak);
  };

  const prLookupCache = yield* Cache.makeWith(
    (key: string) => {
      const [cwd = "", branch = "", upstreamRef = "", defaultBranch = ""] = key.split("\u0000");
      const details = {
        branch,
        upstreamRef: upstreamRef.length > 0 ? upstreamRef : null,
        defaultBranch: defaultBranch.length > 0 ? defaultBranch : null,
      };
      return Effect.gen(function* () {
        const headContext = yield* resolveBranchHeadContext(cwd, details);
        const upstreamHeadIsDefault =
          headContext.headBranch === details.defaultBranch ||
          (details.defaultBranch === null &&
            (headContext.headBranch === "main" || headContext.headBranch === "master"));
        // `git worktree add -b feature origin/main` makes the new local branch
        // track origin/main. That upstream is the branch's base, not its
        // published PR head. Looking up PRs for it can attach an old reverse
        // merge from main and auto-settle an unrelated feature thread.
        if (
          headContext.headBranch !== details.branch &&
          upstreamHeadIsDefault &&
          !headContext.isCrossRepository
        ) {
          return { latest: null, headContext };
        }
        // Only skip when the branch is untracked as well: anything carrying an
        // upstream keeps the old behaviour.
        if (details.upstreamRef === null && (yield* isUnpublishedBranch(cwd, headContext))) {
          return { latest: null, headContext };
        }
        const latest = yield* findLatestPrForHeadContext(cwd, headContext);
        return { latest, headContext };
      });
    },
    {
      capacity: PR_LOOKUP_CACHE_CAPACITY,
      timeToLive: (exit, key) => {
        if (Exit.isSuccess(exit)) {
          prLookupFailureStreakByKey.delete(key);
          return PR_LOOKUP_CACHE_TTL;
        }
        return nextPrLookupFailureTtl(key);
      },
    },
  );

  // A transient lookup failure (rate limit, network blip) must not clear an
  // already-known PR badge, so the last successful answer per branch sticks
  // around as the fallback. Keep the resolved head context with it so a
  // branch retargeted to another remote/fork cannot inherit the old badge.
  const lastKnownPrByBranchKey = new Map<string, LastKnownPr>();
  const rememberLastKnownPr = (branchKey: string, entry: LastKnownPr) => {
    if (
      !lastKnownPrByBranchKey.has(branchKey) &&
      lastKnownPrByBranchKey.size >= PR_LOOKUP_CACHE_CAPACITY
    ) {
      const oldestKey = lastKnownPrByBranchKey.keys().next().value;
      if (oldestKey !== undefined) {
        lastKnownPrByBranchKey.delete(oldestKey);
      }
    }
    lastKnownPrByBranchKey.set(branchKey, entry);
  };

  const resolveLastKnownPr = (
    branchKey: string,
    current: Pick<LastKnownPr, "upstreamRef" | "headBranch" | "remoteName" | "headRemoteUrlKey">,
  ): StatusPullRequestSummary | null => {
    const lastKnown = lastKnownPrByBranchKey.get(branchKey);
    if (!lastKnown) return null;
    if (lastKnown.headBranch !== current.headBranch) {
      return null;
    }

    // The normalized URL catches both remote-alias changes and an existing
    // alias being repointed. Both sides must be resolved before treating a
    // mismatch as real: `readConfigValueNullable` swallows any git-config
    // read failure into `null`, so a transient failure to resolve the
    // *current* remote URL must read as "unknown", not as "no remote" — the
    // latter would otherwise drop an already-known PR badge on every hiccup.
    if (lastKnown.headRemoteUrlKey !== null && current.headRemoteUrlKey !== null) {
      return lastKnown.headRemoteUrlKey === current.headRemoteUrlKey ? lastKnown.pr : null;
    }

    // If the remote URL can't be compared, fall back to the remote identity
    // encoded by tracked branches — same "both sides known" requirement, for
    // the same reason. A null-to-non-null transition (upstream/remoteName)
    // is allowed because that is the expected first-push case.
    if (
      lastKnown.upstreamRef !== null &&
      current.upstreamRef !== null &&
      lastKnown.remoteName !== null &&
      current.remoteName !== null
    ) {
      return lastKnown.remoteName === current.remoteName ? lastKnown.pr : null;
    }
    return lastKnown.pr;
  };

  const lookupStatusPr = Effect.fn("lookupStatusPr")(function* (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      isDefaultBranch: boolean;
    },
  ) {
    // Keyed by (cwd, branch) only: the upstream ref changing (e.g. a first
    // `push -u`) must not orphan the fallback value for the same branch.
    const branchKey = `${cwd}\u0000${details.branch}`;
    return yield* Cache.get(prLookupCache, prLookupCacheKey(cwd, details)).pipe(
      Effect.map(({ latest, headContext }) => {
        if (!latest) return { pr: null, headContext };
        // On the default branch, only surface open PRs.
        // Merged/closed matches are usually reverse-merge history, not the thread's PR context.
        if (details.isDefaultBranch && latest.state !== "open") {
          return { pr: null, headContext };
        }
        return { pr: toStatusPr(latest), headContext };
      }),
      Effect.tap(({ pr, headContext }) =>
        Effect.sync(() =>
          rememberLastKnownPr(branchKey, {
            pr,
            upstreamRef: details.upstreamRef,
            headBranch: headContext.headBranch,
            remoteName: headContext.remoteName,
            headRemoteUrlKey: headContext.headRemoteUrlKey,
          }),
        ),
      ),
      Effect.map(({ pr }) => pr),
      Effect.catch((error) =>
        Effect.logWarning("PR lookup failed; keeping last known PR state.").pipe(
          Effect.annotateLogs({
            operation: "lookupStatusPr",
            branch: details.branch,
            errorTag:
              typeof error === "object" && error !== null && "_tag" in error
                ? String(error._tag)
                : typeof error,
          }),
          Effect.andThen(resolveBranchHeadContext(cwd, details)),
          Effect.map((headContext) =>
            resolveLastKnownPr(branchKey, {
              upstreamRef: details.upstreamRef,
              headBranch: headContext.headBranch,
              remoteName: headContext.remoteName,
              headRemoteUrlKey: headContext.headRemoteUrlKey,
            }),
          ),
        ),
      ),
    );
  });

  const readRemoteStatus = Effect.fn("readRemoteStatus")(function* (
    cwd: string,
    options?: GitVcsDriver.GitRemoteStatusOptions,
  ) {
    const details = yield* gitCore
      .statusDetailsRemote(cwd, options)
      .pipe(Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(null)));
    if (details === null || !details.isRepo) {
      return null;
    }

    const pr =
      details.branch !== null
        ? yield* lookupStatusPr(cwd, {
            branch: details.branch,
            upstreamRef: details.upstreamRef,
            defaultBranch: details.defaultBranch,
            isDefaultBranch: details.isDefaultBranch,
          })
        : null;

    return {
      hasUpstream: details.hasUpstream,
      upstreamRef: details.upstreamRef,
      aheadCount: details.aheadCount,
      behindCount: details.behindCount,
      aheadOfDefaultCount: details.aheadOfDefaultCount,
      pr,
    } satisfies VcsStatusRemoteResult;
  });

  const remoteStatusResultCache = yield* Cache.makeWith((cwd: string) => readRemoteStatus(cwd), {
    capacity: STATUS_RESULT_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : Duration.zero),
  });

  const invalidateRemoteStatusResultCache = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheKey) => Cache.invalidate(remoteStatusResultCache, cacheKey)),
    );

  const localStatus = Effect.fn("localStatus")(function* (input: VcsStatusInput) {
    const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
    return yield* Cache.get(localStatusResultCache, cacheKey);
  });

  const remoteStatus = Effect.fn("remoteStatus")(function* (
    input: VcsStatusInput,
    options?: GitVcsDriver.GitRemoteStatusOptions,
  ) {
    const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
    if (options?.refreshUpstream === false) {
      return yield* readRemoteStatus(cacheKey, options);
    }
    return yield* Cache.get(remoteStatusResultCache, cacheKey);
  });

  const status = Effect.fn("status")(function* (input: VcsStatusInput) {
    const [local, remote] = yield* Effect.all([localStatus(input), remoteStatus(input)], {
      concurrency: "unbounded",
    });
    return mergeGitStatusParts(local, remote);
  });

  const invalidateLocalStatus = Effect.fn("invalidateLocalStatus")(function* (cwd: string) {
    yield* invalidateLocalStatusResultCache(cwd);
  });

  const invalidateRemoteStatus = Effect.fn("invalidateRemoteStatus")(function* (cwd: string) {
    yield* invalidateRemoteStatusResultCache(cwd);
  });

  const invalidateStatus = Effect.fn("invalidateStatus")(function* (cwd: string) {
    yield* invalidateLocalStatusResultCache(cwd);
    yield* invalidateRemoteStatusResultCache(cwd);
    // Full invalidation is the explicit-freshness path (git actions, user
    // refresh); it also bypasses the slow PR-lookup cache. The periodic
    // status poll only invalidates local/remote and keeps the PR cache warm.
    yield* bumpPrLookupEpoch(cwd);
  });

  return {
    localStatus,
    remoteStatus,
    status,
    invalidateLocalStatus,
    invalidateRemoteStatus,
    invalidateStatus,
  };
});

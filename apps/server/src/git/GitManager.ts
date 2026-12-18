import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import {
  GitManagerError,
  type GitManagerServiceError,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  type GitPullRequestRefInput,
  type GitResolvePullRequestResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
} from "@t3tools/contracts";

import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { matchesBranchHeadContext, prLookupFailureTtl } from "./manager/pullRequestHelpers.ts";
import { makePullRequestLookup } from "./manager/pullRequestLookup.ts";
import { makePullRequestThreadOperations } from "./manager/pullRequestThread.ts";
import { makeStackedActionRunner } from "./manager/stackedActions.ts";
import { makeStatusCache } from "./manager/statusCache.ts";
import type {
  GitActionProgressReporter,
  GitManagerDeps,
  GitRunStackedActionOptions,
} from "./manager/types.ts";

export { matchesBranchHeadContext, prLookupFailureTtl };
export type { GitActionProgressReporter, GitRunStackedActionOptions };

export class GitManager extends Context.Service<
  GitManager,
  {
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitVcsDriver.GitRemoteStatusOptions,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
  }
>()("t3/git/GitManager") {}

export const make = Effect.gen(function* () {
  const gitCore = yield* GitVcsDriver.GitVcsDriver;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projectSetupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const crypto = yield* Crypto.Crypto;
  const serverSettingsService = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const tempDir = process.env.TMPDIR ?? process.env.TEMP ?? process.env.TMP ?? "/tmp";

  const deps: GitManagerDeps = {
    gitCore,
    sourceControlProviders,
    textGeneration,
    providerRegistry,
    projectSetupScriptRunner,
    crypto,
    serverSettingsService,
    fileSystem,
    path,
    tempDir,
    sourceControlProvider: (cwd) => sourceControlProviders.resolve({ cwd }),
    canonicalizeExistingPath: (value) =>
      fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value)),
    randomUUIDv4: (cwd) =>
      crypto.randomUUIDv4.pipe(
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "randomUUIDv4",
              cwd,
              detail: "Failed to generate Git operation identifier.",
              cause,
            }),
        ),
      ),
  };

  const prLookup = makePullRequestLookup(deps);
  const {
    localStatus,
    remoteStatus,
    status,
    invalidateLocalStatus,
    invalidateRemoteStatus,
    invalidateStatus,
  } = yield* makeStatusCache(deps, prLookup);
  const { resolvePullRequest, preparePullRequestThread } = makePullRequestThreadOperations(
    deps,
    invalidateStatus,
  );
  const { runStackedAction } = makeStackedActionRunner(deps, prLookup, invalidateStatus);

  return GitManager.of({
    localStatus,
    remoteStatus,
    status,
    invalidateLocalStatus,
    invalidateRemoteStatus,
    invalidateStatus,
    resolvePullRequest,
    preparePullRequestThread,
    runStackedAction,
  });
});

export const layer = Layer.effect(GitManager, make);

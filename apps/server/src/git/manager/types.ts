import type * as Crypto from "effect/Crypto";
import type * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type {
  GitActionProgressEvent,
  GitManagerError,
  ModelSelection,
  SourceControlWritingStyleSettings,
} from "@t3tools/contracts";

import type * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import type * as ProviderRegistry from "../../provider/Services/ProviderRegistry.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import type * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import type * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

export interface GitActionProgressReporter {
  readonly publish: (event: GitActionProgressEvent) => Effect.Effect<void, never>;
}

export interface GitRunStackedActionOptions {
  readonly actionId?: string;
  readonly progressReporter?: GitActionProgressReporter;
}

export interface SourceControlTextGenerationSettings {
  readonly modelSelection: ModelSelection;
  readonly style: SourceControlWritingStyleSettings;
}

export const COMMIT_TIMEOUT_MS = 10 * 60_000;
export const MAX_PROGRESS_TEXT_LENGTH = 500;
export const SHORT_SHA_LENGTH = 7;
export const TOAST_DESCRIPTION_MAX = 72;
export const STATUS_RESULT_CACHE_TTL = Duration.seconds(1);
export const STATUS_RESULT_CACHE_CAPACITY = 2_048;
export const PR_LOOKUP_CACHE_TTL = Duration.minutes(2);
export const PR_LOOKUP_FAILURE_BASE_TTL = Duration.seconds(20);
export const PR_LOOKUP_FAILURE_MAX_TTL = Duration.minutes(15);
export const PR_LOOKUP_CACHE_CAPACITY = 2_048;

type StripProgressContext<T> = T extends unknown ? Omit<T, "actionId" | "cwd" | "action"> : never;
export type GitActionProgressPayload = StripProgressContext<GitActionProgressEvent>;
export type GitActionProgressEmitter = (
  event: GitActionProgressPayload,
) => Effect.Effect<void, never>;

export interface OpenPrInfo {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
}

export interface PullRequestHeadRemoteInfo {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}

export interface PullRequestInfo extends OpenPrInfo, PullRequestHeadRemoteInfo {
  state: "open" | "closed" | "merged";
  updatedAt: Option.Option<DateTime.Utc>;
}

export interface ResolvedPullRequest {
  number: number;
  title: string;
  url: string;
  baseBranch: string;
  headBranch: string;
  state: "open" | "closed" | "merged";
}

export interface BranchHeadContext {
  localBranch: string;
  headBranch: string;
  headSelectors: ReadonlyArray<string>;
  preferredHeadSelector: string;
  remoteName: string | null;
  headRemoteUrlKey: string | null;
  headRepositoryNameWithOwner: string | null;
  headRepositoryOwnerLogin: string | null;
  isCrossRepository: boolean;
}

export interface PullRequestHeadIdentity {
  readonly repositoryNameWithOwner: string | null;
  readonly ownerLogin: string | null;
}

export interface CommitAndBranchSuggestion {
  subject: string;
  body: string;
  branch?: string | undefined;
  commitMessage: string;
}

export interface StatusPullRequestSummary {
  number: number;
  title: string;
  url: string;
  baseRef: string;
  headRef: string;
  state: "open" | "closed" | "merged";
}

export interface LastKnownPr {
  readonly pr: StatusPullRequestSummary | null;
  readonly upstreamRef: string | null;
  readonly headBranch: string;
  readonly remoteName: string | null;
  readonly headRemoteUrlKey: string | null;
}

export interface GitManagerDeps {
  readonly gitCore: GitVcsDriver.GitVcsDriver["Service"];
  readonly sourceControlProviders: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"];
  readonly textGeneration: TextGeneration.TextGeneration["Service"];
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
  readonly projectSetupScriptRunner: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"];
  readonly crypto: Crypto.Crypto;
  readonly serverSettingsService: ServerSettings.ServerSettingsService["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly tempDir: string;
  readonly sourceControlProvider: (
    cwd: string,
  ) => ReturnType<
    SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]["resolve"]
  >;
  readonly canonicalizeExistingPath: (value: string) => Effect.Effect<string, never>;
  readonly randomUUIDv4: (cwd: string) => Effect.Effect<string, GitManagerError>;
}

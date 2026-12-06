import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Struct from "effect/Struct";

import {
  CheckpointRef,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
  TurnId,
} from "../baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "../providerInstance.ts";
import { ClientOrchestrationCommand } from "./commands.ts";
import { OrchestrationThreadStreamItem } from "./events.ts";
import {
  ModelSelection,
  OrchestrationCheckpointFile,
  OrchestrationCheckpointStatus,
  OrchestrationShellSnapshot,
  OrchestrationShellStreamItem,
  OrchestrationSubscribeShellInput,
  OrchestrationSubscribeThreadInput,
  ProviderApprovalDecision,
} from "./model.ts";

export const OrchestrationCommandReceiptStatus = Schema.Literals(["accepted", "rejected"]);
export type OrchestrationCommandReceiptStatus = typeof OrchestrationCommandReceiptStatus.Type;

export const TurnCountRange = Schema.Struct({
  fromTurnCount: NonNegativeInt,
  toTurnCount: NonNegativeInt,
}).check(
  Schema.makeFilter(
    (input) =>
      input.fromTurnCount <= input.toTurnCount ||
      new SchemaIssue.InvalidValue(Option.some(input.fromTurnCount), {
        message: "fromTurnCount must be less than or equal to toTurnCount",
      }),
    { identifier: "OrchestrationTurnDiffRange" },
  ),
);

export const ThreadTurnDiff = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    diff: Schema.String,
  }),
  { unsafePreserveChecks: true },
);

export const ProviderSessionRuntimeStatus = Schema.Literals([
  "starting",
  "running",
  "stopped",
  "error",
]);
export type ProviderSessionRuntimeStatus = typeof ProviderSessionRuntimeStatus.Type;

const ProjectionThreadTurnStatus = Schema.Literals([
  "running",
  "completed",
  "interrupted",
  "error",
]);
export type ProjectionThreadTurnStatus = typeof ProjectionThreadTurnStatus.Type;

const ProjectionCheckpointRow = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
  checkpointTurnCount: NonNegativeInt,
  checkpointRef: CheckpointRef,
  status: OrchestrationCheckpointStatus,
  files: Schema.Array(OrchestrationCheckpointFile),
  assistantMessageId: Schema.NullOr(MessageId),
  completedAt: IsoDateTime,
});
export type ProjectionCheckpointRow = typeof ProjectionCheckpointRow.Type;

export const ProjectionPendingApprovalStatus = Schema.Literals(["pending", "resolved"]);
export type ProjectionPendingApprovalStatus = typeof ProjectionPendingApprovalStatus.Type;

export const ProjectionPendingApprovalDecision = Schema.NullOr(ProviderApprovalDecision);
export type ProjectionPendingApprovalDecision = typeof ProjectionPendingApprovalDecision.Type;

export const DispatchResult = Schema.Struct({
  sequence: NonNegativeInt,
});
export type DispatchResult = typeof DispatchResult.Type;

export const OrchestrationGetTurnDiffInput = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
  }),
  { unsafePreserveChecks: true },
);
export type OrchestrationGetTurnDiffInput = typeof OrchestrationGetTurnDiffInput.Type;

export const OrchestrationGetTurnDiffResult = ThreadTurnDiff;
export type OrchestrationGetTurnDiffResult = typeof OrchestrationGetTurnDiffResult.Type;

export const OrchestrationGetFullThreadDiffInput = Schema.Struct({
  threadId: ThreadId,
  toTurnCount: NonNegativeInt,
  ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationGetFullThreadDiffInput = typeof OrchestrationGetFullThreadDiffInput.Type;

export const OrchestrationGetFullThreadDiffResult = ThreadTurnDiff;
export type OrchestrationGetFullThreadDiffResult = typeof OrchestrationGetFullThreadDiffResult.Type;

export const OrchestrationThreadSearchSource = Schema.Literals(["user", "assistant"]);
export type OrchestrationThreadSearchSource = typeof OrchestrationThreadSearchSource.Type;

// The server's SQLite client is synchronous and single-connection. Bound both
// scan input and response size so a search cannot monopolize that connection.
export const OrchestrationSearchThreadsInput = Schema.Struct({
  query: TrimmedString.check(Schema.isMinLength(2), Schema.isMaxLength(200)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type OrchestrationSearchThreadsInput = typeof OrchestrationSearchThreadsInput.Type;

export const OrchestrationThreadSearchMatch = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  snippet: Schema.String.check(Schema.isMaxLength(240)),
  messageCreatedAt: Schema.NullOr(IsoDateTime),
  /** Lets a client list a match whose thread is not in its sidebar, such as an archived chat. */
  threadTitle: Schema.optionalKey(Schema.String),
  archived: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationThreadSearchMatch = typeof OrchestrationThreadSearchMatch.Type;

export const OrchestrationSearchThreadsResult = Schema.Struct({
  matches: Schema.Array(OrchestrationThreadSearchMatch),
});
export type OrchestrationSearchThreadsResult = typeof OrchestrationSearchThreadsResult.Type;

/**
 * Tokens consumed by a set of turns, summed from each turn's provider-reported
 * usage. The counts are disjoint: together they are everything the models read
 * and wrote. `reasoningTokens` is the part of `outputTokens` spent reasoning.
 */
export const OrchestrationTokenUsageTotals = Schema.Struct({
  turns: NonNegativeInt,
  inputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheWriteTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
  /** Provider-reported prices: API rates, even when a subscription covers the work. */
  costUsd: Schema.Number,
});
export type OrchestrationTokenUsageTotals = typeof OrchestrationTokenUsageTotals.Type;

/** Whether a metric came directly from provider accounting, estimation, or a mix. */
export const OrchestrationUsageSource = Schema.Literals(["direct", "mixed", "estimated", "none"]);
export type OrchestrationUsageSource = typeof OrchestrationUsageSource.Type;

/** Whether ADE injection counts were measured at dispatch time, estimated from history, or mixed. */
export const OrchestrationAdeInjectionSource = Schema.Literals([
  "measured",
  "mixed",
  "estimated",
  "none",
]);
export type OrchestrationAdeInjectionSource = typeof OrchestrationAdeInjectionSource.Type;

/** App aspect where tokens were spent. Mutually exclusive so shares sum to 100%. */
export const OrchestrationUsageCategoryKey = Schema.Literals([
  "projectChats",
  "sideChats",
  "agents",
  "orchestrator",
  "automated",
]);
export type OrchestrationUsageCategoryKey = typeof OrchestrationUsageCategoryKey.Type;

/**
 * Input tokens spent on Solla's own ADE prompt and session injections.
 * These are a subset of input tokens, not added on top of total usage.
 */
export const OrchestrationAdeInjectionTotals = Schema.Struct({
  sessionPolicies: NonNegativeInt,
  agentAndSideChatContext: NonNegativeInt,
  hostToolsHints: NonNegativeInt,
  automatedPrompts: NonNegativeInt,
  totalTokens: NonNegativeInt,
  source: OrchestrationAdeInjectionSource,
});
export type OrchestrationAdeInjectionTotals = typeof OrchestrationAdeInjectionTotals.Type;

/**
 * Direct provider-reported vs estimated token & cache breakdown.
 * Keeps reported figures cleanly separated from estimates when a provider
 * omits turn usage or cache accounting.
 */
export const OrchestrationCacheUsageBreakdown = Schema.Struct({
  directInputTokens: NonNegativeInt,
  directCachedInputTokens: NonNegativeInt,
  directCacheWriteTokens: NonNegativeInt,
  directOutputTokens: NonNegativeInt,
  estimatedInputTokens: NonNegativeInt,
  estimatedCachedInputTokens: NonNegativeInt,
  estimatedCacheWriteTokens: NonNegativeInt,
  estimatedOutputTokens: NonNegativeInt,
  reportedTurns: NonNegativeInt,
  estimatedTurns: NonNegativeInt,
  source: OrchestrationUsageSource,
});
export type OrchestrationCacheUsageBreakdown = typeof OrchestrationCacheUsageBreakdown.Type;

export const OrchestrationUsageCategoryBreakdown = Schema.Struct({
  category: OrchestrationUsageCategoryKey,
  usage: OrchestrationTokenUsageTotals,
  /** Estimated total tokens from turns that had no provider usage report. */
  estimatedTokens: NonNegativeInt,
});
export type OrchestrationUsageCategoryBreakdown = typeof OrchestrationUsageCategoryBreakdown.Type;

export const OrchestrationProviderUsageAnalytics = Schema.Struct({
  provider: ProviderDriverKind,
  totals: OrchestrationTokenUsageTotals,
  cache: OrchestrationCacheUsageBreakdown,
  adeInjection: OrchestrationAdeInjectionTotals,
  byCategory: Schema.Array(OrchestrationUsageCategoryBreakdown),
});
export type OrchestrationProviderUsageAnalytics = typeof OrchestrationProviderUsageAnalytics.Type;

export const OrchestrationUsageAnalyticsWindow = Schema.Struct({
  totals: OrchestrationTokenUsageTotals,
  cache: OrchestrationCacheUsageBreakdown,
  adeInjection: OrchestrationAdeInjectionTotals,
  byCategory: Schema.Array(OrchestrationUsageCategoryBreakdown),
  /** Per-provider breakdown of totals, cache, ADE injections, and categories. Absent on older environments. */
  byProvider: Schema.optional(Schema.Array(OrchestrationProviderUsageAnalytics)),
});
export type OrchestrationUsageAnalyticsWindow = typeof OrchestrationUsageAnalyticsWindow.Type;

export const OrchestrationUsageAnalytics = Schema.Struct({
  allTime: OrchestrationUsageAnalyticsWindow,
  last30Days: OrchestrationUsageAnalyticsWindow,
});
export type OrchestrationUsageAnalytics = typeof OrchestrationUsageAnalytics.Type;

export const OrchestrationProjectProviderUsage = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  provider: ProviderDriverKind,
  usage: OrchestrationTokenUsageTotals,
});
export type OrchestrationProjectProviderUsage = typeof OrchestrationProjectProviderUsage.Type;

export const OrchestrationProjectDailyTokens = Schema.Struct({
  /** A UTC calendar day, `YYYY-MM-DD`. */
  day: TrimmedNonEmptyString,
  tokens: NonNegativeInt,
});
export type OrchestrationProjectDailyTokens = typeof OrchestrationProjectDailyTokens.Type;

export const OrchestrationProjectThreadStatistics = Schema.Struct({
  threadId: ThreadId,
  title: TrimmedNonEmptyString,
  archived: Schema.Boolean,
  lastActivityAt: IsoDateTime,
  turns: NonNegativeInt,
  /** Conversation history kept in the environment's database. */
  historyBytes: NonNegativeInt,
  /** Attachments and artifacts kept on the environment's disk. */
  fileBytes: NonNegativeInt,
  tokens: NonNegativeInt,
});
export type OrchestrationProjectThreadStatistics = typeof OrchestrationProjectThreadStatistics.Type;

export const OrchestrationProjectStorage = Schema.Struct({
  historyBytes: NonNegativeInt,
  attachmentBytes: NonNegativeInt,
  artifactBytes: NonNegativeInt,
  /** Threads working in a git worktree of their own. Their checkouts are not measured. */
  worktrees: NonNegativeInt,
});
export type OrchestrationProjectStorage = typeof OrchestrationProjectStorage.Type;

/** What one project holds and has used, for Settings → Projects. Deleted threads are left out. */
export const OrchestrationProjectStatistics = Schema.Struct({
  projectId: ProjectId,
  activeThreads: NonNegativeInt,
  archivedThreads: NonNegativeInt,
  turns: NonNegativeInt,
  messages: NonNegativeInt,
  lastActivityAt: Schema.NullOr(IsoDateTime),
  storage: OrchestrationProjectStorage,
  tokens: Schema.Struct({
    allTime: OrchestrationTokenUsageTotals,
    last30Days: OrchestrationTokenUsageTotals,
    /** Days of the last 30 with any usage, oldest first. */
    daily: Schema.Array(OrchestrationProjectDailyTokens),
    byProvider: Schema.Array(OrchestrationProjectProviderUsage),
  }),
  /** The largest live threads, at most 50; the counts above cover every one. */
  threads: Schema.Array(OrchestrationProjectThreadStatistics),
  /** Per-project category, cache, and ADE injection analytics. Absent on older environments. */
  analytics: Schema.optional(OrchestrationUsageAnalytics),
});
export type OrchestrationProjectStatistics = typeof OrchestrationProjectStatistics.Type;

/** One agent's share of the reserved Agents project: its main chat and its side chats. */
export const OrchestrationAgentStatistics = Schema.Struct({
  /** The agent's main chat, which names it across statistics and folder sizes. */
  threadId: ThreadId,
  name: TrimmedNonEmptyString,
  activeThreads: NonNegativeInt,
  archivedThreads: NonNegativeInt,
  lastActivityAt: Schema.NullOr(IsoDateTime),
  storage: OrchestrationProjectStorage,
  tokensLast30Days: OrchestrationTokenUsageTotals,
  /** All-time token totals for this agent. Absent on older environments. */
  tokensAllTime: Schema.optional(OrchestrationTokenUsageTotals),
  /** Per-agent category, cache, provider, and ADE analytics. Absent on older environments. */
  analytics: Schema.optional(OrchestrationUsageAnalytics),
});
export type OrchestrationAgentStatistics = typeof OrchestrationAgentStatistics.Type;

/**
 * Settings → Archive cleanup. The server deletes every chat archived at or
 * before `archivedBefore` — the newest archive time the person was shown — so
 * a chat archived after they looked is left alone.
 */
/**
 * Resumes paused chats one at a time, each only once the last has produced
 * output, and stops if the provider refuses again.
 */
export const OrchestrationResumePausedThreadsInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(200)),
  /** Moves each chat here first: the account the person just switched to. */
  modelSelection: Schema.optional(ModelSelection),
  /** A chat already resuming: the others wait for its first output. */
  afterThreadId: Schema.optional(ThreadId),
});
export type OrchestrationResumePausedThreadsInput =
  typeof OrchestrationResumePausedThreadsInput.Type;

export const OrchestrationResumePausedThreadsResult = Schema.Struct({
  queued: NonNegativeInt,
});

export const OrchestrationStopResumingThreadsResult = Schema.Struct({
  /** Whether a run was going. Chats it had not reached stay paused. */
  stopped: Schema.Boolean,
});

export const ARCHIVED_THREAD_DELETE_BATCH_SIZE = 256;
export const OrchestrationDeleteArchivedThreadsInput = Schema.Union([
  Schema.Struct({
    snapshotSequence: NonNegativeInt,
    threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(ARCHIVED_THREAD_DELETE_BATCH_SIZE)),
  }),
  Schema.Struct({ archivedBefore: IsoDateTime }),
]);
export type OrchestrationDeleteArchivedThreadsInput =
  typeof OrchestrationDeleteArchivedThreadsInput.Type;

export const OrchestrationDeleteArchivedThreadsResult = Schema.Struct({
  deleted: NonNegativeInt,
  /** Chats the server refused, such as one unarchived or already removed meanwhile. */
  skipped: NonNegativeInt,
});
export type OrchestrationDeleteArchivedThreadsResult =
  typeof OrchestrationDeleteArchivedThreadsResult.Type;

export const OrchestrationGetProjectStatisticsInput = Schema.Struct({});
export type OrchestrationGetProjectStatisticsInput =
  typeof OrchestrationGetProjectStatisticsInput.Type;

export const OrchestrationGetProjectStatisticsResult = Schema.Struct({
  generatedAt: IsoDateTime,
  /** When this environment recorded its first turn's usage; earlier turns are not counted. */
  tokenTrackingSince: Schema.NullOr(IsoDateTime),
  projects: Schema.Array(OrchestrationProjectStatistics),
  /** Absent from environments older than per-agent statistics. */
  agents: Schema.optional(Schema.Array(OrchestrationAgentStatistics)),
  /** Environment-wide category, cache, and ADE injection analytics. Absent on older environments. */
  analytics: Schema.optional(OrchestrationUsageAnalytics),
});
export type OrchestrationGetProjectStatisticsResult =
  typeof OrchestrationGetProjectStatisticsResult.Type;

/**
 * A project folder's size on disk, for Settings → Projects. A large folder
 * takes a while to walk, so it is measured in the background and kept; only
 * the folder's own volume is counted.
 */
export const OrchestrationProjectFolderUsage = Schema.Struct({
  projectId: ProjectId,
  /** Bytes its files take on disk, or null until first measured. */
  bytes: Schema.NullOr(NonNegativeInt),
  measuredAt: Schema.NullOr(IsoDateTime),
  /** A measurement is queued or under way; `bytes` is the last one until it ends. */
  measuring: Schema.Boolean,
  /** Folders inside left out, relative to it, because macOS asks before an app reads them. */
  skippedFolders: Schema.Array(Schema.String),
  /** Folders inside that couldn't be read, so `bytes` counts less than is there. */
  unreadableFolders: NonNegativeInt,
  /** Why it couldn't be measured, such as the folder no longer existing. */
  error: Schema.NullOr(Schema.String),
});
export type OrchestrationProjectFolderUsage = typeof OrchestrationProjectFolderUsage.Type;

/** Every live project's folder, sent again whenever a measurement starts or ends. */
export const OrchestrationProjectFolders = Schema.Struct({
  folders: Schema.Array(OrchestrationProjectFolderUsage),
  /** Each agent's own folder, by its main chat. Absent from older environments. */
  agents: Schema.optional(
    Schema.Array(Schema.Struct({ threadId: ThreadId, folder: OrchestrationProjectFolderUsage })),
  ),
});
export type OrchestrationProjectFolders = typeof OrchestrationProjectFolders.Type;

export const OrchestrationMeasureProjectFoldersInput = Schema.Struct({
  /** Measure these projects' folders again now, even if they were measured recently. */
  projectIds: Schema.Array(ProjectId).check(Schema.isMaxLength(1_000)),
});
export type OrchestrationMeasureProjectFoldersInput =
  typeof OrchestrationMeasureProjectFoldersInput.Type;

export const OrchestrationRpcSchemas = {
  dispatchCommand: {
    input: ClientOrchestrationCommand,
    output: DispatchResult,
  },
  getTurnDiff: {
    input: OrchestrationGetTurnDiffInput,
    output: OrchestrationGetTurnDiffResult,
  },
  getFullThreadDiff: {
    input: OrchestrationGetFullThreadDiffInput,
    output: OrchestrationGetFullThreadDiffResult,
  },
  searchThreads: {
    input: OrchestrationSearchThreadsInput,
    output: OrchestrationSearchThreadsResult,
  },
  getProjectStatistics: {
    input: OrchestrationGetProjectStatisticsInput,
    output: OrchestrationGetProjectStatisticsResult,
  },
  getArchivedShellSnapshot: {
    input: Schema.Struct({}),
    output: OrchestrationShellSnapshot,
  },
  deleteArchivedThreads: {
    input: OrchestrationDeleteArchivedThreadsInput,
    output: OrchestrationDeleteArchivedThreadsResult,
  },
  resumePausedThreads: {
    input: OrchestrationResumePausedThreadsInput,
    output: OrchestrationResumePausedThreadsResult,
  },
  stopResumingThreads: {
    input: Schema.Struct({}),
    output: OrchestrationStopResumingThreadsResult,
  },
  subscribeThread: {
    input: OrchestrationSubscribeThreadInput,
    output: OrchestrationThreadStreamItem,
  },
  subscribeShell: {
    input: OrchestrationSubscribeShellInput,
    output: OrchestrationShellStreamItem,
  },
} as const;

export class OrchestrationGetSnapshotError extends Schema.TaggedErrorClass<OrchestrationGetSnapshotError>()(
  "OrchestrationGetSnapshotError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationDispatchCommandError extends Schema.TaggedErrorClass<OrchestrationDispatchCommandError>()(
  "OrchestrationDispatchCommandError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetTurnDiffError extends Schema.TaggedErrorClass<OrchestrationGetTurnDiffError>()(
  "OrchestrationGetTurnDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetFullThreadDiffError extends Schema.TaggedErrorClass<OrchestrationGetFullThreadDiffError>()(
  "OrchestrationGetFullThreadDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationSearchThreadsError extends Schema.TaggedErrorClass<OrchestrationSearchThreadsError>()(
  "OrchestrationSearchThreadsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetProjectStatisticsError extends Schema.TaggedErrorClass<OrchestrationGetProjectStatisticsError>()(
  "OrchestrationGetProjectStatisticsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

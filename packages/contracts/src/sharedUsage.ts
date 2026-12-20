import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnId,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/**
 * Whether a shared-mode usage reading came directly from provider-reported token
 * telemetry (`observed`) or from a heuristic character/event fallback (`estimated`)
 * when the provider omitted token usage fields. Observed and estimated counts are
 * always tracked separately and never blended into one token counter.
 */
export const SharedUsageOrigin = Schema.Literals(["observed", "estimated"]);
export type SharedUsageOrigin = typeof SharedUsageOrigin.Type;

export const SHARED_USAGE_WEIGHTS = {
  uncachedInput: 1.0,
  cacheWrite: 1.25,
  cachedInput: 0.1,
  output: 4.0,
} as const;

export const SharedUsageBreakdown = Schema.Struct({
  /** Exact provider-invoked model turns/steers recorded by Solla. */
  modelCalls: NonNegativeInt,
  /** Observed cached prompt-read tokens reported by the provider. */
  cachedInputTokens: NonNegativeInt,
  /** Observed uncached prompt tokens reported by the provider. */
  uncachedInputTokens: NonNegativeInt,
  /** Observed prompt-cache creation tokens reported by the provider. */
  cacheWriteTokens: NonNegativeInt,
  /** Observed completion tokens reported by the provider. */
  outputTokens: NonNegativeInt,
  /** Observed reasoning tokens reported by the provider (subset of output where applicable). */
  reasoningTokens: NonNegativeInt,
  /** Shared-mode status check prompts sent by Solla. */
  statusPrompts: NonNegativeInt,
  /** Shared-mode recovery/missing-reply retries sent by Solla. */
  retries: NonNegativeInt,
  /** Context compactions observed or triggered on the shared host. */
  compactions: NonNegativeInt,
  /**
   * Weighted usage units computed strictly from observed provider tokens
   * (`1.0 * uncached + 1.25 * cacheWrite + 0.1 * cached + 4.0 * output`).
   * Never represents a percentage of subscription quota.
   */
  weightedUsage: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Fallback prompt token estimate recorded ONLY for calls where provider token usage was missing. */
  estimatedInputTokens: NonNegativeInt,
  /** Fallback output token estimate recorded ONLY for calls where provider token usage was missing. */
  estimatedOutputTokens: NonNegativeInt,
  /** Weighted usage units computed strictly from estimated fallback tokens (kept separate from `weightedUsage`). */
  estimatedWeightedUsage: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  /** `"observed"` when backed by provider token telemetry or zero fallback; `"estimated"` when fallback estimates are present. */
  origin: SharedUsageOrigin,
  /** Names of token/telemetry metrics the provider did not report for this slice. */
  unsupportedMetrics: Schema.Array(TrimmedNonEmptyString),
});
export type SharedUsageBreakdown = typeof SharedUsageBreakdown.Type;

export const SharedTaskUsageStatus = Schema.Literals([
  "active",
  "completed",
  "failed",
  "interrupted",
]);
export type SharedTaskUsageStatus = typeof SharedTaskUsageStatus.Type;

/**
 * Privacy-safe per-task attribution record. Stores ONLY opaque IDs, timestamps,
 * provider/model identifiers, and numeric counters — never prompt text, tool
 * payloads, file paths, or chat content.
 */
export const SharedTaskUsageSummary = Schema.Struct({
  taskKey: TrimmedNonEmptyString,
  chatId: ThreadId,
  requestId: TurnId,
  hostInstanceId: ProviderInstanceId,
  provider: ProviderDriverKind,
  model: Schema.optionalKey(TrimmedNonEmptyString),
  status: SharedTaskUsageStatus,
  startedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  usage: SharedUsageBreakdown,
});
export type SharedTaskUsageSummary = typeof SharedTaskUsageSummary.Type;

export const SharedUsageWindowKind = Schema.Literals(["rolling", "since-reset"]);
export type SharedUsageWindowKind = typeof SharedUsageWindowKind.Type;

export const SharedUsageWindowMetadata = Schema.Struct({
  kind: SharedUsageWindowKind,
  windowMinutes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  startedAt: IsoDateTime,
  resetsAt: Schema.NullOr(IsoDateTime),
});
export type SharedUsageWindowMetadata = typeof SharedUsageWindowMetadata.Type;

export const MIN_SHARED_USAGE_BUDGET_WINDOW_MINUTES = 5;
export const MAX_SHARED_USAGE_BUDGET_WINDOW_MINUTES = 1_440;
export const DEFAULT_SHARED_USAGE_BUDGET_WINDOW_MINUTES = 60;
export const MIN_SHARED_USAGE_SUSTAINED_BREACHES = 1;
export const MAX_SHARED_USAGE_SUSTAINED_BREACHES = 20;
export const DEFAULT_SHARED_USAGE_SUSTAINED_BREACHES = 2;
export const MIN_SHARED_USAGE_COOLDOWN_MINUTES = 1;
export const MAX_SHARED_USAGE_COOLDOWN_MINUTES = 1_440;
export const DEFAULT_SHARED_USAGE_COOLDOWN_MINUTES = 30;

export const SharedUsageBudgetWindowMinutes = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SHARED_USAGE_BUDGET_WINDOW_MINUTES,
    maximum: MAX_SHARED_USAGE_BUDGET_WINDOW_MINUTES,
  }),
);
export const SharedUsageSustainedBreaches = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SHARED_USAGE_SUSTAINED_BREACHES,
    maximum: MAX_SHARED_USAGE_SUSTAINED_BREACHES,
  }),
);
export const SharedUsageCooldownMinutes = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SHARED_USAGE_COOLDOWN_MINUTES,
    maximum: MAX_SHARED_USAGE_COOLDOWN_MINUTES,
  }),
);

/**
 * Optional owner-set advisory budget for Shared Mode. Disabled by default;
 * alerts are strictly informational and never alter selected models, concurrency,
 * approvals, or running work.
 */
export const SharedUsageBudgetConfig = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  windowMinutes: SharedUsageBudgetWindowMinutes.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHARED_USAGE_BUDGET_WINDOW_MINUTES)),
  ),
  maxWeightedUsage: Schema.NullOr(Schema.Number.check(Schema.isGreaterThan(0))).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  maxModelCalls: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  sustainedBreachesRequired: SharedUsageSustainedBreaches.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHARED_USAGE_SUSTAINED_BREACHES)),
  ),
  cooldownMinutes: SharedUsageCooldownMinutes.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHARED_USAGE_COOLDOWN_MINUTES)),
  ),
});
export type SharedUsageBudgetConfig = typeof SharedUsageBudgetConfig.Type;

export const DEFAULT_SHARED_USAGE_BUDGET_CONFIG: SharedUsageBudgetConfig = Schema.decodeSync(
  SharedUsageBudgetConfig,
)({});

export const SharedUsageBudgetConfigPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  windowMinutes: Schema.optionalKey(SharedUsageBudgetWindowMinutes),
  maxWeightedUsage: Schema.optionalKey(Schema.NullOr(Schema.Number.check(Schema.isGreaterThan(0)))),
  maxModelCalls: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  sustainedBreachesRequired: Schema.optionalKey(SharedUsageSustainedBreaches),
  cooldownMinutes: Schema.optionalKey(SharedUsageCooldownMinutes),
});
export type SharedUsageBudgetConfigPatch = typeof SharedUsageBudgetConfigPatch.Type;

export const SharedUsageAlertMetric = Schema.Literals(["weightedUsage", "modelCalls"]);
export type SharedUsageAlertMetric = typeof SharedUsageAlertMetric.Type;

export const SharedUsageAlert = Schema.Struct({
  alertId: TrimmedNonEmptyString,
  instanceId: ProviderInstanceId,
  provider: ProviderDriverKind,
  metric: SharedUsageAlertMetric,
  observedValue: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  thresholdValue: Schema.Number.check(Schema.isGreaterThan(0)),
  origin: SharedUsageOrigin,
  windowMinutes: SharedUsageBudgetWindowMinutes,
  consecutiveBreaches: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  triggeredAt: IsoDateTime,
  cooldownUntil: IsoDateTime,
  advisoryNote: TrimmedNonEmptyString,
});
export type SharedUsageAlert = typeof SharedUsageAlert.Type;

/**
 * Auditable host-level rollup satisfying the exact-once conservation invariant:
 * `attributedTasksTotal + sharedOverhead + unattributable === hostTotal`.
 */
export const SharedHostUsageSummary = Schema.Struct({
  instanceId: ProviderInstanceId,
  provider: ProviderDriverKind,
  model: Schema.optionalKey(TrimmedNonEmptyString),
  activeHostSessionId: Schema.NullOr(ThreadId),
  /** Increments on provider counter reset or host session rotation. */
  epoch: NonNegativeInt,
  window: SharedUsageWindowMetadata,
  completedTasks: NonNegativeInt,
  activeTasks: NonNegativeInt,
  /** Authoritative host total (`attributedTasksTotal + sharedOverhead + unattributable`). */
  hostTotal: SharedUsageBreakdown,
  /** Sum across all attributed tasks (active + completed) on this host. */
  attributedTasksTotal: SharedUsageBreakdown,
  /** Shared monitoring, recovery retries, compactions, and host protocol overhead accounted exactly once. */
  sharedOverhead: SharedUsageBreakdown,
  /** Host usage that could not be attributed to any task or known overhead event. */
  unattributable: SharedUsageBreakdown,
  /** Rolling-window usage evaluated against the optional owner budget. */
  windowUsage: SharedUsageBreakdown,
  /** Average observed weighted usage per completed task (`null` when 0 completed tasks). */
  weightedUsagePerCompletedTask: Schema.NullOr(
    Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
  /** Average estimated fallback weighted usage per completed task (`null` when 0 completed tasks or no fallback estimates). */
  estimatedWeightedUsagePerCompletedTask: Schema.NullOr(
    Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  ),
  unsupportedMetrics: Schema.Array(TrimmedNonEmptyString),
  updatedAt: IsoDateTime,
});
export type SharedHostUsageSummary = typeof SharedHostUsageSummary.Type;

export const SharedUsageSnapshot = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  generatedAt: IsoDateTime,
  budget: SharedUsageBudgetConfig,
  unitExplanation: TrimmedNonEmptyString,
  subscriptionQuotaDisclaimer: TrimmedNonEmptyString,
  hosts: Schema.Array(SharedHostUsageSummary),
  recentTasks: Schema.Array(SharedTaskUsageSummary),
  alerts: Schema.Array(SharedUsageAlert),
});
export type SharedUsageSnapshot = typeof SharedUsageSnapshot.Type;

export const SharedUsageResetInput = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
});
export type SharedUsageResetInput = typeof SharedUsageResetInput.Type;

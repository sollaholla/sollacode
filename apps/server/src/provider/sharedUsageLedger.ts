// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Synchronous ledger persists atomic JSON snapshots with an injectable clock.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
  IsoDateTime,
  NonNegativeInt,
  ProviderDriverKind,
  ProviderInstanceId,
  SHARED_USAGE_WEIGHTS,
  SharedUsageSnapshot,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
  type ProviderTurnUsage,
  type SharedHostUsageSummary,
  type SharedTaskUsageStatus,
  type SharedTaskUsageSummary,
  type SharedUsageAlert,
  type SharedUsageAlertMetric,
  type SharedUsageBreakdown,
  type SharedUsageBudgetConfig,
  type SharedUsageOrigin,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const SHARED_USAGE_UNIT_EXPLANATION =
  "Weighted usage combines observed tokens using fixed deterministic weights: 1.0× uncached input + 1.25× cache write + 0.1× cached input + 4.0× output. Fallback estimates (from byte length when a provider omits token counts) are reported separately and never added to observed token totals.";

export const SHARED_USAGE_SUBSCRIPTION_QUOTA_DISCLAIMER =
  "Token counts and weighted usage measure shared-host workload volume only. They never infer or replace provider subscription quota percentages or billing statements.";

const MAX_RECENT_TASKS_PER_HOST = 200;
const MAX_TURN_HISTORY_PER_HOST = 256;
const MAX_SEEN_EVENT_IDS_PER_HOST = 2048;
const MAX_WINDOW_SAMPLES_PER_HOST = 4096;
const MAX_ALERTS_PER_HOST = 32;
const WINDOW_RETENTION_MS = 24 * 60 * 60 * 1000;

export type SharedHostCallKind =
  | "request"
  | "follow_up"
  | "status_prompt"
  | "retry"
  | "event_wake"
  | "cancel";

interface MutableBreakdown {
  modelCalls: number;
  cachedInputTokens: number;
  uncachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  statusPrompts: number;
  retries: number;
  compactions: number;
  weightedUsage: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedWeightedUsage: number;
  observedFieldSeen: {
    cachedInputTokens: boolean;
    cacheWriteTokens: boolean;
    reasoningTokens: boolean;
    tokenUsage: boolean;
  };
}

interface MutableTaskEntry {
  readonly taskKey: string;
  readonly chatId: ThreadId;
  readonly requestId: TurnId;
  readonly hostInstanceId: ProviderInstanceId;
  readonly provider: ProviderDriverKind;
  model: string | undefined;
  status: SharedTaskUsageStatus;
  readonly startedAtMs: number;
  completedAtMs: number | null;
  readonly usage: MutableBreakdown;
  hasObservedTokens: boolean;
}

interface TurnTrackingEntry {
  readonly nativeTurnId: string;
  callKind: SharedHostCallKind;
  readonly participants: Set<string>;
  promptBytes: number;
  replyBytes: number;
  observedTokensApplied: {
    uncachedInputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    reasoningTokens: number;
  };
  estimatedApplied: boolean;
  completed: boolean;
}

interface CumulativeWatermark {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

interface WindowSample {
  readonly atMs: number;
  readonly modelCalls: number;
  readonly cachedInputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly statusPrompts: number;
  readonly retries: number;
  readonly compactions: number;
  readonly weightedUsage: number;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
  readonly estimatedWeightedUsage: number;
}

interface BudgetMetricState {
  consecutiveBreaches: number;
  cooldownUntilMs: number;
}

interface MutableHostState {
  readonly instanceId: ProviderInstanceId;
  readonly provider: ProviderDriverKind;
  model: string | undefined;
  activeHostSessionId: ThreadId | null;
  epoch: number;
  windowStartedAtMs: number;
  updatedAtMs: number;
  completedTasksCount: number;
  readonly tasks: Map<string, MutableTaskEntry>;
  readonly archivedTasksTotal: MutableBreakdown;
  readonly sharedOverhead: MutableBreakdown;
  readonly unattributable: MutableBreakdown;
  readonly turns: Map<string, TurnTrackingEntry>;
  readonly seenEventIds: Set<string>;
  readonly seenCompletedTurns: Set<string>;
  readonly windowSamples: Array<WindowSample>;
  cumulativeWatermark: CumulativeWatermark | null;
  readonly budgetState: Record<SharedUsageAlertMetric, BudgetMetricState>;
  readonly alerts: Array<SharedUsageAlert>;
}

const PersistedLedgerV1 = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  savedAt: IsoDateTime,
  hosts: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      provider: ProviderDriverKind,
      model: Schema.optionalKey(Schema.String),
      epoch: NonNegativeInt,
      windowStartedAtMs: Schema.Number,
      updatedAtMs: Schema.Number,
      completedTasksCount: NonNegativeInt,
      archivedTasksTotal: Schema.Struct({
        modelCalls: NonNegativeInt,
        cachedInputTokens: NonNegativeInt,
        uncachedInputTokens: NonNegativeInt,
        cacheWriteTokens: NonNegativeInt,
        outputTokens: NonNegativeInt,
        reasoningTokens: NonNegativeInt,
        statusPrompts: NonNegativeInt,
        retries: NonNegativeInt,
        compactions: NonNegativeInt,
        weightedUsage: Schema.Number,
        estimatedInputTokens: NonNegativeInt,
        estimatedOutputTokens: NonNegativeInt,
        estimatedWeightedUsage: Schema.Number,
        observedFieldSeen: Schema.optionalKey(
          Schema.Struct({
            cachedInputTokens: Schema.Boolean,
            cacheWriteTokens: Schema.Boolean,
            reasoningTokens: Schema.Boolean,
            tokenUsage: Schema.Boolean,
          }),
        ),
      }),
      sharedOverhead: Schema.Struct({
        modelCalls: NonNegativeInt,
        cachedInputTokens: NonNegativeInt,
        uncachedInputTokens: NonNegativeInt,
        cacheWriteTokens: NonNegativeInt,
        outputTokens: NonNegativeInt,
        reasoningTokens: NonNegativeInt,
        statusPrompts: NonNegativeInt,
        retries: NonNegativeInt,
        compactions: NonNegativeInt,
        weightedUsage: Schema.Number,
        estimatedInputTokens: NonNegativeInt,
        estimatedOutputTokens: NonNegativeInt,
        estimatedWeightedUsage: Schema.Number,
        observedFieldSeen: Schema.optionalKey(
          Schema.Struct({
            cachedInputTokens: Schema.Boolean,
            cacheWriteTokens: Schema.Boolean,
            reasoningTokens: Schema.Boolean,
            tokenUsage: Schema.Boolean,
          }),
        ),
      }),
      unattributable: Schema.Struct({
        modelCalls: NonNegativeInt,
        cachedInputTokens: NonNegativeInt,
        uncachedInputTokens: NonNegativeInt,
        cacheWriteTokens: NonNegativeInt,
        outputTokens: NonNegativeInt,
        reasoningTokens: NonNegativeInt,
        statusPrompts: NonNegativeInt,
        retries: NonNegativeInt,
        compactions: NonNegativeInt,
        weightedUsage: Schema.Number,
        estimatedInputTokens: NonNegativeInt,
        estimatedOutputTokens: NonNegativeInt,
        estimatedWeightedUsage: Schema.Number,
        observedFieldSeen: Schema.optionalKey(
          Schema.Struct({
            cachedInputTokens: Schema.Boolean,
            cacheWriteTokens: Schema.Boolean,
            reasoningTokens: Schema.Boolean,
            tokenUsage: Schema.Boolean,
          }),
        ),
      }),
      tasks: Schema.Array(
        Schema.Struct({
          taskKey: Schema.String,
          chatId: ThreadId,
          requestId: TurnId,
          model: Schema.optionalKey(Schema.String),
          status: Schema.Literals(["active", "completed", "failed", "interrupted"]),
          startedAtMs: Schema.Number,
          completedAtMs: Schema.NullOr(Schema.Number),
          usage: Schema.Struct({
            modelCalls: NonNegativeInt,
            cachedInputTokens: NonNegativeInt,
            uncachedInputTokens: NonNegativeInt,
            cacheWriteTokens: NonNegativeInt,
            outputTokens: NonNegativeInt,
            reasoningTokens: NonNegativeInt,
            statusPrompts: NonNegativeInt,
            retries: NonNegativeInt,
            compactions: NonNegativeInt,
            weightedUsage: Schema.Number,
            estimatedInputTokens: NonNegativeInt,
            estimatedOutputTokens: NonNegativeInt,
            estimatedWeightedUsage: Schema.Number,
            observedFieldSeen: Schema.optionalKey(
              Schema.Struct({
                cachedInputTokens: Schema.Boolean,
                cacheWriteTokens: Schema.Boolean,
                reasoningTokens: Schema.Boolean,
                tokenUsage: Schema.Boolean,
              }),
            ),
          }),
        }),
      ),
      windowSamples: Schema.Array(
        Schema.Struct({
          atMs: Schema.Number,
          modelCalls: NonNegativeInt,
          cachedInputTokens: NonNegativeInt,
          uncachedInputTokens: NonNegativeInt,
          cacheWriteTokens: NonNegativeInt,
          outputTokens: NonNegativeInt,
          reasoningTokens: NonNegativeInt,
          statusPrompts: NonNegativeInt,
          retries: NonNegativeInt,
          compactions: NonNegativeInt,
          weightedUsage: Schema.Number,
          estimatedInputTokens: NonNegativeInt,
          estimatedOutputTokens: NonNegativeInt,
          estimatedWeightedUsage: Schema.Number,
        }),
      ),
      budgetState: Schema.Struct({
        weightedUsage: Schema.Struct({
          consecutiveBreaches: NonNegativeInt,
          cooldownUntilMs: Schema.Number,
        }),
        modelCalls: Schema.Struct({
          consecutiveBreaches: NonNegativeInt,
          cooldownUntilMs: Schema.Number,
        }),
      }),
      alerts: Schema.Array(SharedUsageSnapshot.fields.alerts.value),
    }),
  ),
});

const decodePersistedLedger = Schema.decodeUnknownOption(Schema.fromJsonString(PersistedLedgerV1));
const encodePersistedLedger = Schema.encodeSync(Schema.fromJsonString(PersistedLedgerV1));

function nonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function roundWeight(value: number): number {
  return Math.round(Math.max(0, value) * 100) / 100;
}

export function computeWeightedUsage(input: {
  readonly uncachedInputTokens: number;
  readonly cacheWriteTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly outputTokens: number;
}): number {
  return roundWeight(
    nonNegInt(input.uncachedInputTokens) * SHARED_USAGE_WEIGHTS.uncachedInput +
      nonNegInt(input.cacheWriteTokens) * SHARED_USAGE_WEIGHTS.cacheWrite +
      nonNegInt(input.cachedInputTokens) * SHARED_USAGE_WEIGHTS.cachedInput +
      nonNegInt(input.outputTokens) * SHARED_USAGE_WEIGHTS.output,
  );
}

function createEmptyMutableBreakdown(): MutableBreakdown {
  return {
    modelCalls: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    statusPrompts: 0,
    retries: 0,
    compactions: 0,
    weightedUsage: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    estimatedWeightedUsage: 0,
    observedFieldSeen: {
      cachedInputTokens: false,
      cacheWriteTokens: false,
      reasoningTokens: false,
      tokenUsage: false,
    },
  };
}

function hydrateMutableBreakdown(raw: {
  readonly modelCalls: number;
  readonly cachedInputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly statusPrompts: number;
  readonly retries: number;
  readonly compactions: number;
  readonly weightedUsage: number;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
  readonly estimatedWeightedUsage: number;
  readonly observedFieldSeen?: {
    readonly cachedInputTokens: boolean;
    readonly cacheWriteTokens: boolean;
    readonly reasoningTokens: boolean;
    readonly tokenUsage: boolean;
  };
}): MutableBreakdown {
  return {
    modelCalls: nonNegInt(raw.modelCalls),
    cachedInputTokens: nonNegInt(raw.cachedInputTokens),
    uncachedInputTokens: nonNegInt(raw.uncachedInputTokens),
    cacheWriteTokens: nonNegInt(raw.cacheWriteTokens),
    outputTokens: nonNegInt(raw.outputTokens),
    reasoningTokens: nonNegInt(raw.reasoningTokens),
    statusPrompts: nonNegInt(raw.statusPrompts),
    retries: nonNegInt(raw.retries),
    compactions: nonNegInt(raw.compactions),
    weightedUsage: roundWeight(raw.weightedUsage),
    estimatedInputTokens: nonNegInt(raw.estimatedInputTokens),
    estimatedOutputTokens: nonNegInt(raw.estimatedOutputTokens),
    estimatedWeightedUsage: roundWeight(raw.estimatedWeightedUsage),
    observedFieldSeen: raw.observedFieldSeen
      ? { ...raw.observedFieldSeen }
      : {
          cachedInputTokens: raw.cachedInputTokens > 0,
          cacheWriteTokens: raw.cacheWriteTokens > 0,
          reasoningTokens: raw.reasoningTokens > 0,
          tokenUsage:
            raw.uncachedInputTokens > 0 ||
            raw.cachedInputTokens > 0 ||
            raw.cacheWriteTokens > 0 ||
            raw.outputTokens > 0,
        },
  };
}

function addIntoMutableBreakdown(target: MutableBreakdown, source: MutableBreakdown): void {
  target.modelCalls += source.modelCalls;
  target.cachedInputTokens += source.cachedInputTokens;
  target.uncachedInputTokens += source.uncachedInputTokens;
  target.cacheWriteTokens += source.cacheWriteTokens;
  target.outputTokens += source.outputTokens;
  target.reasoningTokens += source.reasoningTokens;
  target.statusPrompts += source.statusPrompts;
  target.retries += source.retries;
  target.compactions += source.compactions;
  target.weightedUsage = computeWeightedUsage({
    uncachedInputTokens: target.uncachedInputTokens,
    cacheWriteTokens: target.cacheWriteTokens,
    cachedInputTokens: target.cachedInputTokens,
    outputTokens: target.outputTokens,
  });
  target.estimatedInputTokens += source.estimatedInputTokens;
  target.estimatedOutputTokens += source.estimatedOutputTokens;
  target.estimatedWeightedUsage = computeWeightedUsage({
    uncachedInputTokens: target.estimatedInputTokens,
    outputTokens: target.estimatedOutputTokens,
  });
  target.observedFieldSeen.cachedInputTokens ||= source.observedFieldSeen.cachedInputTokens;
  target.observedFieldSeen.cacheWriteTokens ||= source.observedFieldSeen.cacheWriteTokens;
  target.observedFieldSeen.reasoningTokens ||= source.observedFieldSeen.reasoningTokens;
  target.observedFieldSeen.tokenUsage ||= source.observedFieldSeen.tokenUsage;
}

function computeUnsupportedMetrics(breakdown: MutableBreakdown): ReadonlyArray<string> {
  const unsupported: Array<string> = [];
  if (breakdown.estimatedInputTokens > 0 || breakdown.estimatedOutputTokens > 0) {
    unsupported.push("providerTokenUsage");
  }
  if (breakdown.observedFieldSeen.tokenUsage) {
    if (!breakdown.observedFieldSeen.cachedInputTokens) unsupported.push("cachedInputTokens");
    if (!breakdown.observedFieldSeen.cacheWriteTokens) unsupported.push("cacheWriteTokens");
    if (!breakdown.observedFieldSeen.reasoningTokens) unsupported.push("reasoningTokens");
  }
  return unsupported;
}

function toBreakdownDto(breakdown: MutableBreakdown): SharedUsageBreakdown {
  const hasEstimated = breakdown.estimatedWeightedUsage > 0;
  const origin: SharedUsageOrigin =
    hasEstimated && breakdown.weightedUsage === 0 ? "estimated" : "observed";
  return {
    modelCalls: NonNegativeInt.make(nonNegInt(breakdown.modelCalls)),
    cachedInputTokens: NonNegativeInt.make(nonNegInt(breakdown.cachedInputTokens)),
    uncachedInputTokens: NonNegativeInt.make(nonNegInt(breakdown.uncachedInputTokens)),
    cacheWriteTokens: NonNegativeInt.make(nonNegInt(breakdown.cacheWriteTokens)),
    outputTokens: NonNegativeInt.make(nonNegInt(breakdown.outputTokens)),
    reasoningTokens: NonNegativeInt.make(nonNegInt(breakdown.reasoningTokens)),
    statusPrompts: NonNegativeInt.make(nonNegInt(breakdown.statusPrompts)),
    retries: NonNegativeInt.make(nonNegInt(breakdown.retries)),
    compactions: NonNegativeInt.make(nonNegInt(breakdown.compactions)),
    weightedUsage: computeWeightedUsage({
      uncachedInputTokens: breakdown.uncachedInputTokens,
      cacheWriteTokens: breakdown.cacheWriteTokens,
      cachedInputTokens: breakdown.cachedInputTokens,
      outputTokens: breakdown.outputTokens,
    }),
    estimatedInputTokens: NonNegativeInt.make(nonNegInt(breakdown.estimatedInputTokens)),
    estimatedOutputTokens: NonNegativeInt.make(nonNegInt(breakdown.estimatedOutputTokens)),
    estimatedWeightedUsage: computeWeightedUsage({
      uncachedInputTokens: breakdown.estimatedInputTokens,
      outputTokens: breakdown.estimatedOutputTokens,
    }),
    origin,
    unsupportedMetrics: [...computeUnsupportedMetrics(breakdown)],
  };
}

function toPersistedBreakdown(breakdown: MutableBreakdown) {
  return {
    modelCalls: NonNegativeInt.make(nonNegInt(breakdown.modelCalls)),
    cachedInputTokens: NonNegativeInt.make(nonNegInt(breakdown.cachedInputTokens)),
    uncachedInputTokens: NonNegativeInt.make(nonNegInt(breakdown.uncachedInputTokens)),
    cacheWriteTokens: NonNegativeInt.make(nonNegInt(breakdown.cacheWriteTokens)),
    outputTokens: NonNegativeInt.make(nonNegInt(breakdown.outputTokens)),
    reasoningTokens: NonNegativeInt.make(nonNegInt(breakdown.reasoningTokens)),
    statusPrompts: NonNegativeInt.make(nonNegInt(breakdown.statusPrompts)),
    retries: NonNegativeInt.make(nonNegInt(breakdown.retries)),
    compactions: NonNegativeInt.make(nonNegInt(breakdown.compactions)),
    weightedUsage: roundWeight(breakdown.weightedUsage),
    estimatedInputTokens: NonNegativeInt.make(nonNegInt(breakdown.estimatedInputTokens)),
    estimatedOutputTokens: NonNegativeInt.make(nonNegInt(breakdown.estimatedOutputTokens)),
    estimatedWeightedUsage: roundWeight(breakdown.estimatedWeightedUsage),
    observedFieldSeen: { ...breakdown.observedFieldSeen },
  };
}

/**
 * Exact integer partitioning across `count` overlapping participants so
 * `sum(parts) === total` with zero rounding drift or double-counting.
 */
function splitIntegerExact(total: number, count: number): ReadonlyArray<number> {
  const safeTotal = nonNegInt(total);
  if (count <= 0) return [];
  if (count === 1) return [safeTotal];
  const base = Math.floor(safeTotal / count);
  const remainder = safeTotal - base * count;
  const parts: Array<number> = [];
  for (let i = 0; i < count; i += 1) {
    parts.push(i < remainder ? base + 1 : base);
  }
  return parts;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

interface ExtractedTokenDelta {
  readonly kind: "delta" | "cumulative";
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly hasCachedField: boolean;
  readonly hasCacheWriteField: boolean;
  readonly hasReasoningField: boolean;
  readonly model?: string | undefined;
  readonly lastDelta?: {
    readonly uncachedInputTokens: number;
    readonly cachedInputTokens: number;
    readonly cacheWriteTokens: number;
    readonly outputTokens: number;
    readonly reasoningTokens: number;
  };
}

function extractFromProviderTurnUsage(usage: ProviderTurnUsage): ExtractedTokenDelta {
  return {
    kind: "delta",
    uncachedInputTokens: nonNegInt(usage.inputTokens),
    cachedInputTokens: nonNegInt(usage.cachedInputTokens),
    cacheWriteTokens: nonNegInt(usage.cacheWriteTokens),
    outputTokens: nonNegInt(usage.outputTokens),
    reasoningTokens: nonNegInt(usage.reasoningTokens),
    hasCachedField: usage.cachedInputTokens !== undefined,
    hasCacheWriteField: usage.cacheWriteTokens !== undefined,
    hasReasoningField: usage.reasoningTokens !== undefined,
    ...(usage.model ? { model: usage.model } : {}),
  };
}

function extractFromRawUsageObject(raw: unknown): ExtractedTokenDelta | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  // Codex / OpenAI cumulative shape: { total: {...}, last: {...} }
  const totalObj = asRecord(rec.total) ?? asRecord(rec.total_token_usage);
  const lastObj = asRecord(rec.last) ?? asRecord(rec.last_token_usage);
  if (totalObj) {
    const readCodex = (obj: Record<string, unknown>) => {
      const promptTotal = nonNegInt(obj.inputTokens ?? obj.input_tokens);
      const cached = nonNegInt(
        obj.cachedInputTokens ??
          obj.cached_input_tokens ??
          obj.cacheReadInputTokens ??
          obj.cache_read_input_tokens,
      );
      const cacheWrite = nonNegInt(
        obj.cacheWriteInputTokens ?? obj.cacheWriteTokens ?? obj.cache_creation_input_tokens,
      );
      const output = nonNegInt(obj.outputTokens ?? obj.output_tokens);
      const reasoning = nonNegInt(
        obj.reasoningOutputTokens ?? obj.reasoningTokens ?? obj.reasoning_output_tokens,
      );
      const uncached = Math.max(0, promptTotal - cached - cacheWrite);
      return {
        uncachedInputTokens: uncached,
        cachedInputTokens: cached,
        cacheWriteTokens: cacheWrite,
        outputTokens: output,
        reasoningTokens: reasoning,
        hasCachedField:
          "cachedInputTokens" in obj ||
          "cached_input_tokens" in obj ||
          "cacheReadInputTokens" in obj ||
          "cache_read_input_tokens" in obj,
        hasCacheWriteField:
          "cacheWriteInputTokens" in obj ||
          "cacheWriteTokens" in obj ||
          "cache_creation_input_tokens" in obj,
        hasReasoningField:
          "reasoningOutputTokens" in obj ||
          "reasoningTokens" in obj ||
          "reasoning_output_tokens" in obj,
      };
    };
    const total = readCodex(totalObj);
    const last = lastObj ? readCodex(lastObj) : undefined;
    return {
      kind: "cumulative",
      ...total,
      ...(last ? { lastDelta: last } : {}),
    };
  }

  // Claude / Antigravity / generic flat usage shape
  const hasInput =
    "inputTokens" in rec ||
    "input_tokens" in rec ||
    "promptTokens" in rec ||
    "prompt_tokens" in rec ||
    "usedTokens" in rec;
  const hasOutput =
    "outputTokens" in rec ||
    "output_tokens" in rec ||
    "completionTokens" in rec ||
    "completion_tokens" in rec;
  const hasCached =
    "cachedInputTokens" in rec ||
    "cached_input_tokens" in rec ||
    "cacheReadInputTokens" in rec ||
    "cache_read_input_tokens" in rec ||
    "cache_read_tokens" in rec;
  const hasCacheWrite =
    "cacheWriteTokens" in rec ||
    "cacheWriteInputTokens" in rec ||
    "cacheCreationInputTokens" in rec ||
    "cache_creation_input_tokens" in rec;
  const hasReasoning =
    "reasoningTokens" in rec || "reasoningOutputTokens" in rec || "reasoning_output_tokens" in rec;

  if (!hasInput && !hasOutput && !hasCached && !hasCacheWrite) {
    return null;
  }

  const cached = nonNegInt(
    rec.cachedInputTokens ??
      rec.cached_input_tokens ??
      rec.cacheReadInputTokens ??
      rec.cache_read_input_tokens ??
      rec.cache_read_tokens,
  );
  const cacheWrite = nonNegInt(
    rec.cacheWriteTokens ??
      rec.cacheWriteInputTokens ??
      rec.cacheCreationInputTokens ??
      rec.cache_creation_input_tokens,
  );
  const rawInput = nonNegInt(
    rec.inputTokens ?? rec.input_tokens ?? rec.promptTokens ?? rec.prompt_tokens,
  );
  const output = nonNegInt(
    rec.outputTokens ?? rec.output_tokens ?? rec.completionTokens ?? rec.completion_tokens,
  );
  const reasoning = nonNegInt(
    rec.reasoningTokens ?? rec.reasoningOutputTokens ?? rec.reasoning_output_tokens,
  );
  const totalObserved = rawInput + cached + cacheWrite + output;
  if (totalObserved === 0 && "usedTokens" in rec) {
    // ThreadTokenUsageSnapshot with only `usedTokens` (cumulative context window occupancy, not per-turn breakdown).
    return null;
  }

  // Some adapters count cached tokens inside `inputTokens`, others beside them. Only one of
  // the two adds up to the total the same snapshot reports.
  const used = nonNegInt(rec.lastUsedTokens ?? rec.usedTokens);
  const cachedTotal = cached + cacheWrite;
  const cachedInside =
    used > 0 &&
    rawInput >= cachedTotal &&
    Math.abs(rawInput + output - used) < Math.abs(totalObserved - used);

  const isCumulative = rec.cumulative === true;
  return {
    kind: isCumulative ? "cumulative" : "delta",
    uncachedInputTokens: cachedInside ? rawInput - cachedTotal : rawInput,
    cachedInputTokens: cached,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
    hasCachedField: hasCached,
    hasCacheWriteField: hasCacheWrite,
    hasReasoningField: hasReasoning,
    ...(typeof rec.model === "string" && rec.model.trim() ? { model: rec.model.trim() } : {}),
  };
}

function extractFromModelUsageMap(modelUsage: unknown): ExtractedTokenDelta | null {
  const rec = asRecord(modelUsage);
  if (!rec) return null;
  let input = 0;
  let cached = 0;
  let cacheWrite = 0;
  let output = 0;
  let reasoning = 0;
  let dominantModel: string | undefined;
  let dominantTokens = 0;
  let any = false;
  let hasCached = false;
  let hasCacheWrite = false;
  let hasReasoning = false;
  for (const [model, value] of Object.entries(rec)) {
    const entry = asRecord(value);
    if (!entry) continue;
    const mInput = nonNegInt(entry.inputTokens ?? entry.input_tokens);
    const mCached = nonNegInt(
      entry.cacheReadInputTokens ?? entry.cachedInputTokens ?? entry.cache_read_input_tokens,
    );
    const mWrite = nonNegInt(
      entry.cacheCreationInputTokens ?? entry.cacheWriteTokens ?? entry.cache_creation_input_tokens,
    );
    const mOutput = nonNegInt(entry.outputTokens ?? entry.output_tokens);
    const mReasoning = nonNegInt(entry.reasoningTokens ?? entry.reasoningOutputTokens);
    const total = mInput + mCached + mWrite + mOutput;
    if (total === 0) continue;
    any = true;
    input += mInput;
    cached += mCached;
    cacheWrite += mWrite;
    output += mOutput;
    reasoning += mReasoning;
    if (
      "cacheReadInputTokens" in entry ||
      "cachedInputTokens" in entry ||
      "cache_read_input_tokens" in entry
    ) {
      hasCached = true;
    }
    if (
      "cacheCreationInputTokens" in entry ||
      "cacheWriteTokens" in entry ||
      "cache_creation_input_tokens" in entry
    ) {
      hasCacheWrite = true;
    }
    if ("reasoningTokens" in entry || "reasoningOutputTokens" in entry) {
      hasReasoning = true;
    }
    if (total > dominantTokens && model.trim().length > 0) {
      dominantTokens = total;
      dominantModel = model.trim();
    }
  }
  if (!any) return null;
  return {
    kind: "cumulative",
    uncachedInputTokens: input,
    cachedInputTokens: cached,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
    hasCachedField: hasCached,
    hasCacheWriteField: hasCacheWrite,
    hasReasoningField: hasReasoning,
    ...(dominantModel ? { model: dominantModel } : {}),
  };
}

const SAVE_DELAY_MS = 2_000;

export interface SharedUsageLedgerOptions {
  readonly persistPath?: string | undefined;
  readonly getBudgetConfig?: () => SharedUsageBudgetConfig;
  readonly nowMs?: () => number;
}

/**
 * Deterministic, privacy-safe shared-mode usage ledger.
 *
 * Records model calls, observed provider tokens, estimated fallbacks (strictly
 * separated), status prompts, retries, and compactions by host and task while
 * enforcing exact-once conservation:
 *   `attributedTasksTotal + sharedOverhead + unattributable === hostTotal`.
 *
 * Optional owner-set budgets evaluate sustained-usage alerts with hysteresis
 * and cooldowns, and are strictly advisory (never changing models, concurrency,
 * approvals, or active work).
 */
export class SharedUsageLedger {
  private readonly hosts = new Map<ProviderInstanceId, MutableHostState>();
  private readonly persistPath: string | undefined;
  private readonly getBudgetConfig: () => SharedUsageBudgetConfig;
  private readonly nowMs: () => number;
  private saveTimer: NodeJS.Timeout | undefined;

  constructor(options?: SharedUsageLedgerOptions) {
    this.persistPath = options?.persistPath;
    this.getBudgetConfig = options?.getBudgetConfig ?? (() => DEFAULT_SHARED_USAGE_BUDGET_CONFIG);
    this.nowMs = options?.nowMs ?? (() => Date.now());
    if (this.persistPath) {
      this.loadFromDisk();
    }
  }

  private taskKey(chatId: ThreadId, requestId: TurnId): string {
    return `${chatId}\u0000${requestId}`;
  }

  private getOrCreateHost(
    instanceId: ProviderInstanceId,
    provider: ProviderDriverKind,
    atMs: number,
  ): MutableHostState {
    let state = this.hosts.get(instanceId);
    if (!state) {
      state = {
        instanceId,
        provider,
        model: undefined,
        activeHostSessionId: null,
        epoch: 0,
        windowStartedAtMs: atMs,
        updatedAtMs: atMs,
        completedTasksCount: 0,
        tasks: new Map(),
        archivedTasksTotal: createEmptyMutableBreakdown(),
        sharedOverhead: createEmptyMutableBreakdown(),
        unattributable: createEmptyMutableBreakdown(),
        turns: new Map(),
        seenEventIds: new Set(),
        seenCompletedTurns: new Set(),
        windowSamples: [],
        cumulativeWatermark: null,
        budgetState: {
          weightedUsage: { consecutiveBreaches: 0, cooldownUntilMs: 0 },
          modelCalls: { consecutiveBreaches: 0, cooldownUntilMs: 0 },
        },
        alerts: [],
      };
      this.hosts.set(instanceId, state);
    }
    return state;
  }

  private pruneBoundedSets(host: MutableHostState, nowMs: number): void {
    while (host.seenEventIds.size > MAX_SEEN_EVENT_IDS_PER_HOST) {
      const oldest = host.seenEventIds.values().next().value;
      if (oldest === undefined) break;
      host.seenEventIds.delete(oldest);
    }
    while (host.seenCompletedTurns.size > MAX_TURN_HISTORY_PER_HOST) {
      const oldest = host.seenCompletedTurns.values().next().value;
      if (oldest === undefined) break;
      host.seenCompletedTurns.delete(oldest);
    }
    while (host.turns.size > MAX_TURN_HISTORY_PER_HOST) {
      let oldestKey: string | undefined;
      for (const [key, turn] of host.turns) {
        if (turn.completed) {
          oldestKey = key;
          break;
        }
      }
      if (!oldestKey) break;
      host.turns.delete(oldestKey);
    }
    // Archive oldest completed tasks beyond MAX_RECENT_TASKS_PER_HOST into archivedTasksTotal
    // so attributedTasksTotal ALWAYS preserves conservation.
    if (host.tasks.size > MAX_RECENT_TASKS_PER_HOST) {
      const completedEntries = [...host.tasks.values()]
        .filter((entry) => entry.status !== "active")
        .toSorted(
          (a, b) => (a.completedAtMs ?? a.startedAtMs) - (b.completedAtMs ?? b.startedAtMs),
        );
      while (host.tasks.size > MAX_RECENT_TASKS_PER_HOST && completedEntries.length > 0) {
        const oldest = completedEntries.shift()!;
        addIntoMutableBreakdown(host.archivedTasksTotal, oldest.usage);
        host.tasks.delete(oldest.taskKey);
      }
    }
    const cutoff = nowMs - WINDOW_RETENTION_MS;
    if (host.windowSamples.length > 0 && host.windowSamples[0]!.atMs < cutoff) {
      let firstKeep = 0;
      while (
        firstKeep < host.windowSamples.length &&
        host.windowSamples[firstKeep]!.atMs < cutoff
      ) {
        firstKeep += 1;
      }
      if (firstKeep > 0) host.windowSamples.splice(0, firstKeep);
    }
    if (host.windowSamples.length > MAX_WINDOW_SAMPLES_PER_HOST) {
      host.windowSamples.splice(0, host.windowSamples.length - MAX_WINDOW_SAMPLES_PER_HOST);
    }
    if (host.alerts.length > MAX_ALERTS_PER_HOST) {
      host.alerts.splice(0, host.alerts.length - MAX_ALERTS_PER_HOST);
    }
  }

  private pushWindowSample(host: MutableHostState, sample: WindowSample): void {
    host.windowSamples.push(sample);
    host.updatedAtMs = Math.max(host.updatedAtMs, sample.atMs);
    this.pruneBoundedSets(host, sample.atMs);
    this.evaluateBudget(host, sample.atMs);
  }

  private computeWindowBreakdown(
    host: MutableHostState,
    windowMinutes: number,
    nowMs: number,
  ): MutableBreakdown {
    const cutoff = nowMs - windowMinutes * 60_000;
    const sum = createEmptyMutableBreakdown();
    for (const sample of host.windowSamples) {
      if (sample.atMs < cutoff) continue;
      sum.modelCalls += sample.modelCalls;
      sum.cachedInputTokens += sample.cachedInputTokens;
      sum.uncachedInputTokens += sample.uncachedInputTokens;
      sum.cacheWriteTokens += sample.cacheWriteTokens;
      sum.outputTokens += sample.outputTokens;
      sum.reasoningTokens += sample.reasoningTokens;
      sum.statusPrompts += sample.statusPrompts;
      sum.retries += sample.retries;
      sum.compactions += sample.compactions;
      sum.estimatedInputTokens += sample.estimatedInputTokens;
      sum.estimatedOutputTokens += sample.estimatedOutputTokens;
      if (
        sample.uncachedInputTokens > 0 ||
        sample.cachedInputTokens > 0 ||
        sample.cacheWriteTokens > 0 ||
        sample.outputTokens > 0
      ) {
        sum.observedFieldSeen.tokenUsage = true;
      }
      if (sample.cachedInputTokens > 0) sum.observedFieldSeen.cachedInputTokens = true;
      if (sample.cacheWriteTokens > 0) sum.observedFieldSeen.cacheWriteTokens = true;
      if (sample.reasoningTokens > 0) sum.observedFieldSeen.reasoningTokens = true;
    }
    sum.weightedUsage = computeWeightedUsage({
      uncachedInputTokens: sum.uncachedInputTokens,
      cacheWriteTokens: sum.cacheWriteTokens,
      cachedInputTokens: sum.cachedInputTokens,
      outputTokens: sum.outputTokens,
    });
    sum.estimatedWeightedUsage = computeWeightedUsage({
      uncachedInputTokens: sum.estimatedInputTokens,
      outputTokens: sum.estimatedOutputTokens,
    });
    return sum;
  }

  private evaluateBudget(host: MutableHostState, nowMs: number): void {
    const budget = this.getBudgetConfig();
    if (!budget.enabled) {
      host.budgetState.weightedUsage.consecutiveBreaches = 0;
      host.budgetState.modelCalls.consecutiveBreaches = 0;
      return;
    }
    const windowSum = this.computeWindowBreakdown(host, budget.windowMinutes, nowMs);
    const checks: ReadonlyArray<{
      readonly metric: SharedUsageAlertMetric;
      readonly threshold: number | null;
      readonly value: number;
      readonly origin: SharedUsageOrigin;
      readonly unitLabel: string;
    }> = [
      {
        metric: "weightedUsage",
        threshold: budget.maxWeightedUsage,
        value:
          windowSum.weightedUsage > 0 ? windowSum.weightedUsage : windowSum.estimatedWeightedUsage,
        origin:
          windowSum.weightedUsage > 0 || windowSum.estimatedWeightedUsage === 0
            ? "observed"
            : "estimated",
        unitLabel: "weighted usage units",
      },
      {
        metric: "modelCalls",
        threshold: budget.maxModelCalls,
        value: windowSum.modelCalls,
        origin: "observed",
        unitLabel: "model calls",
      },
    ];

    for (const check of checks) {
      const state = host.budgetState[check.metric];
      if (check.threshold === null || check.value < check.threshold) {
        state.consecutiveBreaches = 0;
        continue;
      }
      state.consecutiveBreaches += 1;
      if (
        state.consecutiveBreaches >= budget.sustainedBreachesRequired &&
        nowMs >= state.cooldownUntilMs
      ) {
        const cooldownUntilMs = nowMs + budget.cooldownMinutes * 60_000;
        state.cooldownUntilMs = cooldownUntilMs;
        host.alerts.push({
          alertId: NodeCrypto.randomUUID(),
          instanceId: host.instanceId,
          provider: host.provider,
          metric: check.metric,
          observedValue: roundWeight(check.value),
          thresholdValue: roundWeight(check.threshold),
          origin: check.origin,
          windowMinutes: budget.windowMinutes,
          consecutiveBreaches: state.consecutiveBreaches,
          triggeredAt: IsoDateTime.make(new Date(nowMs).toISOString()),
          cooldownUntil: IsoDateTime.make(new Date(cooldownUntilMs).toISOString()),
          advisoryNote: `Advisory only: ${Math.round(check.value).toLocaleString("en-US")} ${check.unitLabel} (${check.origin}) reached your ${Math.round(check.threshold).toLocaleString("en-US")} limit over the last ${budget.windowMinutes}m across ${state.consecutiveBreaches} consecutive checks. Selected models, concurrency, approvals, and running work remain unchanged.`,
        });
        this.saveSoon();
      }
    }
  }

  /** Called when a shared host native conversation opens, rotates, or reconnects. */
  recordHostSessionOpened(input: {
    readonly instanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
    readonly hostSessionId: ThreadId;
    readonly model?: string | undefined;
    readonly atMs?: number | undefined;
  }): void {
    const atMs = input.atMs ?? this.nowMs();
    const host = this.getOrCreateHost(input.instanceId, input.provider, atMs);
    if (host.activeHostSessionId !== null && host.activeHostSessionId !== input.hostSessionId) {
      host.epoch += 1;
      host.cumulativeWatermark = null;
    }
    host.activeHostSessionId = input.hostSessionId;
    if (input.model?.trim()) host.model = input.model.trim();
    host.updatedAtMs = Math.max(host.updatedAtMs, atMs);
  }

  /** Called when a shared host native conversation retires or disconnects. */
  recordHostSessionClosed(input: {
    readonly instanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
    readonly atMs?: number | undefined;
  }): void {
    const atMs = input.atMs ?? this.nowMs();
    const host = this.hosts.get(input.instanceId);
    if (!host) return;
    host.activeHostSessionId = null;
    host.cumulativeWatermark = null;
    host.updatedAtMs = Math.max(host.updatedAtMs, atMs);
  }

  /** Records a shared host model call (task dispatch, follow-up, status prompt, retry, eventWake, or cancel). */
  recordModelCall(input: {
    readonly instanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
    readonly nativeTurnId: string;
    readonly callKind: SharedHostCallKind;
    readonly promptBytes: number;
    readonly model?: string | undefined;
    readonly task?: { readonly chatId: ThreadId; readonly requestId: TurnId } | undefined;
    readonly activeTasks?:
      | ReadonlyArray<{ readonly chatId: ThreadId; readonly requestId: TurnId }>
      | undefined;
    readonly atMs?: number | undefined;
  }): void {
    const atMs = input.atMs ?? this.nowMs();
    const host = this.getOrCreateHost(input.instanceId, input.provider, atMs);
    if (input.model?.trim()) host.model = input.model.trim();

    const isOverheadCall =
      input.callKind === "status_prompt" ||
      input.callKind === "retry" ||
      input.callKind === "event_wake" ||
      input.callKind === "cancel";

    let turn = host.turns.get(input.nativeTurnId);
    if (!turn) {
      turn = {
        nativeTurnId: input.nativeTurnId,
        callKind: input.callKind,
        participants: new Set<string>(),
        promptBytes: nonNegInt(input.promptBytes),
        replyBytes: 0,
        observedTokensApplied: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        estimatedApplied: false,
        completed: false,
      };
      host.turns.set(input.nativeTurnId, turn);
    } else {
      turn.promptBytes += nonNegInt(input.promptBytes);
      if (
        !isOverheadCall &&
        input.task &&
        (turn.callKind === "status_prompt" ||
          turn.callKind === "retry" ||
          turn.callKind === "event_wake" ||
          turn.callKind === "cancel")
      ) {
        turn.callKind = input.callKind;
      }
    }

    const statusPromptDelta = input.callKind === "status_prompt" ? 1 : 0;
    const retryDelta = input.callKind === "retry" ? 1 : 0;

    if (isOverheadCall) {
      // Account shared monitoring/recovery/cancellation overhead EXACTLY ONCE at host level.
      host.sharedOverhead.modelCalls += 1;
      host.sharedOverhead.statusPrompts += statusPromptDelta;
      host.sharedOverhead.retries += retryDelta;
    } else if (input.task) {
      const key = this.taskKey(input.task.chatId, input.task.requestId);
      let task = host.tasks.get(key);
      if (!task) {
        task = {
          taskKey: key,
          chatId: input.task.chatId,
          requestId: input.task.requestId,
          hostInstanceId: input.instanceId,
          provider: input.provider,
          model: input.model?.trim() || host.model,
          status: "active",
          startedAtMs: atMs,
          completedAtMs: null,
          usage: createEmptyMutableBreakdown(),
          hasObservedTokens: false,
        };
        host.tasks.set(key, task);
      }
      if (input.model?.trim()) task.model = input.model.trim();
      task.usage.modelCalls += 1;
      turn.participants.add(key);
    } else {
      host.unattributable.modelCalls += 1;
    }

    if (input.activeTasks) {
      for (const active of input.activeTasks) {
        const key = this.taskKey(active.chatId, active.requestId);
        if (!isOverheadCall && host.tasks.has(key)) {
          turn.participants.add(key);
        }
      }
    }

    this.pushWindowSample(host, {
      atMs,
      modelCalls: 1,
      cachedInputTokens: 0,
      uncachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      statusPrompts: statusPromptDelta,
      retries: retryDelta,
      compactions: 0,
      weightedUsage: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedWeightedUsage: 0,
    });
  }

  /** Records reply byte volume (never reply text) for fallback estimation when provider omits tokens. */
  recordReplyBytes(input: {
    readonly instanceId: ProviderInstanceId;
    readonly nativeTurnId: string;
    readonly bytes: number;
  }): void {
    const host = this.hosts.get(input.instanceId);
    if (!host) return;
    const turn = host.turns.get(input.nativeTurnId);
    if (!turn) return;
    turn.replyBytes += nonNegInt(input.bytes);
  }

  /** Records a shared-host compaction exactly once in `sharedOverhead`. */
  recordCompaction(input: {
    readonly instanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
    readonly atMs?: number | undefined;
  }): void {
    const atMs = input.atMs ?? this.nowMs();
    const host = this.getOrCreateHost(input.instanceId, input.provider, atMs);
    host.sharedOverhead.compactions += 1;
    this.pushWindowSample(host, {
      atMs,
      modelCalls: 0,
      cachedInputTokens: 0,
      uncachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      statusPrompts: 0,
      retries: 0,
      compactions: 1,
      weightedUsage: 0,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedWeightedUsage: 0,
    });
    this.saveSoon();
  }

  /** Marks a task completed, failed, or interrupted (idempotent; preserves exact-once completion count). */
  recordTaskTerminal(input: {
    readonly instanceId: ProviderInstanceId;
    readonly chatId: ThreadId;
    readonly requestId: TurnId;
    readonly status: Exclude<SharedTaskUsageStatus, "active">;
    readonly atMs?: number | undefined;
  }): void {
    const host = this.hosts.get(input.instanceId);
    if (!host) return;
    const key = this.taskKey(input.chatId, input.requestId);
    const task = host.tasks.get(key);
    if (!task) return;
    if (task.status !== "active") return;
    const atMs = input.atMs ?? this.nowMs();
    task.status = input.status;
    task.completedAtMs = atMs;
    if (input.status === "completed") {
      host.completedTasksCount += 1;
    }
    host.updatedAtMs = Math.max(host.updatedAtMs, atMs);
    this.pruneBoundedSets(host, atMs);
    this.saveSoon();
  }

  /**
   * Reconciles an incoming host-level provider runtime event (`thread.token-usage.updated`
   * or `turn.completed`), handling cumulative counters, provider resets, duplicate event IDs,
   * missing fields (separate estimated fallback), overlapping tasks, and late events.
   */
  recordProviderEvent(input: {
    readonly instanceId: ProviderInstanceId;
    readonly provider: ProviderDriverKind;
    readonly event: ProviderRuntimeEvent;
    readonly activeTurnId?: string | undefined;
    readonly atMs?: number | undefined;
  }): void {
    const { event } = input;
    if (event.type !== "thread.token-usage.updated" && event.type !== "turn.completed") {
      return;
    }
    const atMs = input.atMs ?? this.nowMs();
    const host = this.getOrCreateHost(input.instanceId, input.provider, atMs);
    if (event.eventId && host.seenEventIds.has(event.eventId)) {
      return;
    }
    if (event.eventId) {
      host.seenEventIds.add(event.eventId);
    }

    const nativeTurnId = event.turnId ?? input.activeTurnId;
    const turn = nativeTurnId ? host.turns.get(nativeTurnId) : undefined;

    let extracted: ExtractedTokenDelta | null = null;
    if (event.type === "turn.completed") {
      if (nativeTurnId && host.seenCompletedTurns.has(nativeTurnId)) {
        return;
      }
      if (nativeTurnId) {
        host.seenCompletedTurns.add(nativeTurnId);
      }
      if (event.payload.turnUsage) {
        extracted = extractFromProviderTurnUsage(event.payload.turnUsage);
      } else if (event.payload.modelUsage) {
        extracted = extractFromModelUsageMap(event.payload.modelUsage);
      } else if (event.payload.usage) {
        extracted = extractFromRawUsageObject(event.payload.usage);
      }
    } else if (event.type === "thread.token-usage.updated") {
      extracted = extractFromRawUsageObject(event.payload.usage);
    }

    if (extracted?.model) {
      host.model = extracted.model;
    }

    if (extracted !== null) {
      let deltaUncached = extracted.uncachedInputTokens;
      let deltaCached = extracted.cachedInputTokens;
      let deltaCacheWrite = extracted.cacheWriteTokens;
      let deltaOutput = extracted.outputTokens;
      let deltaReasoning = extracted.reasoningTokens;

      if (extracted.kind === "cumulative") {
        const prev = host.cumulativeWatermark;
        const nextTotal: CumulativeWatermark = {
          inputTokens: extracted.uncachedInputTokens,
          cachedInputTokens: extracted.cachedInputTokens,
          cacheWriteTokens: extracted.cacheWriteTokens,
          outputTokens: extracted.outputTokens,
          reasoningTokens: extracted.reasoningTokens,
        };
        if (prev === null) {
          // First cumulative snapshot in this epoch: use `lastDelta` if provided (resumed thread), else full total.
          if (extracted.lastDelta) {
            deltaUncached = extracted.lastDelta.uncachedInputTokens;
            deltaCached = extracted.lastDelta.cachedInputTokens;
            deltaCacheWrite = extracted.lastDelta.cacheWriteTokens;
            deltaOutput = extracted.lastDelta.outputTokens;
            deltaReasoning = extracted.lastDelta.reasoningTokens;
          }
          host.cumulativeWatermark = nextTotal;
        } else {
          const wentBackwards =
            nextTotal.inputTokens < prev.inputTokens ||
            nextTotal.cachedInputTokens < prev.cachedInputTokens ||
            nextTotal.cacheWriteTokens < prev.cacheWriteTokens ||
            nextTotal.outputTokens < prev.outputTokens ||
            nextTotal.reasoningTokens < prev.reasoningTokens;
          if (wentBackwards) {
            // Provider reset counter: open a new epoch instead of producing negative counts!
            host.epoch += 1;
            if (extracted.lastDelta) {
              deltaUncached = extracted.lastDelta.uncachedInputTokens;
              deltaCached = extracted.lastDelta.cachedInputTokens;
              deltaCacheWrite = extracted.lastDelta.cacheWriteTokens;
              deltaOutput = extracted.lastDelta.outputTokens;
              deltaReasoning = extracted.lastDelta.reasoningTokens;
            } else {
              deltaUncached = nextTotal.inputTokens;
              deltaCached = nextTotal.cachedInputTokens;
              deltaCacheWrite = nextTotal.cacheWriteTokens;
              deltaOutput = nextTotal.outputTokens;
              deltaReasoning = nextTotal.reasoningTokens;
            }
            host.cumulativeWatermark = nextTotal;
          } else {
            deltaUncached = nextTotal.inputTokens - prev.inputTokens;
            deltaCached = nextTotal.cachedInputTokens - prev.cachedInputTokens;
            deltaCacheWrite = nextTotal.cacheWriteTokens - prev.cacheWriteTokens;
            deltaOutput = nextTotal.outputTokens - prev.outputTokens;
            deltaReasoning = nextTotal.reasoningTokens - prev.reasoningTokens;
            host.cumulativeWatermark = nextTotal;
          }
        }
      } else if (event.type === "turn.completed" && turn) {
        // Avoid double-counting if `thread.token-usage.updated` already applied tokens for this same turn.
        deltaUncached = Math.max(0, deltaUncached - turn.observedTokensApplied.uncachedInputTokens);
        deltaCached = Math.max(0, deltaCached - turn.observedTokensApplied.cachedInputTokens);
        deltaCacheWrite = Math.max(
          0,
          deltaCacheWrite - turn.observedTokensApplied.cacheWriteTokens,
        );
        deltaOutput = Math.max(0, deltaOutput - turn.observedTokensApplied.outputTokens);
        deltaReasoning = Math.max(0, deltaReasoning - turn.observedTokensApplied.reasoningTokens);
      }

      if (turn) {
        turn.observedTokensApplied.uncachedInputTokens += deltaUncached;
        turn.observedTokensApplied.cachedInputTokens += deltaCached;
        turn.observedTokensApplied.cacheWriteTokens += deltaCacheWrite;
        turn.observedTokensApplied.outputTokens += deltaOutput;
        turn.observedTokensApplied.reasoningTokens += deltaReasoning;
      }

      const anyTokens =
        deltaUncached > 0 ||
        deltaCached > 0 ||
        deltaCacheWrite > 0 ||
        deltaOutput > 0 ||
        deltaReasoning > 0;
      if (anyTokens) {
        this.applyObservedTokens(host, turn, {
          uncachedInputTokens: deltaUncached,
          cachedInputTokens: deltaCached,
          cacheWriteTokens: deltaCacheWrite,
          outputTokens: deltaOutput,
          reasoningTokens: deltaReasoning,
          hasCachedField: extracted.hasCachedField,
          hasCacheWriteField: extracted.hasCacheWriteField,
          hasReasoningField: extracted.hasReasoningField,
          atMs,
        });
      }
    }

    if (event.type === "turn.completed" && turn) {
      turn.completed = true;
      const turnHasObserved =
        turn.observedTokensApplied.uncachedInputTokens > 0 ||
        turn.observedTokensApplied.cachedInputTokens > 0 ||
        turn.observedTokensApplied.cacheWriteTokens > 0 ||
        turn.observedTokensApplied.outputTokens > 0;
      if (
        !turnHasObserved &&
        !turn.estimatedApplied &&
        (turn.promptBytes > 0 || turn.replyBytes > 0)
      ) {
        // Provider omitted token usage for this turn: record strictly separate estimated fallback.
        turn.estimatedApplied = true;
        const estInput = Math.max(1, Math.ceil(turn.promptBytes / 4));
        const estOutput = turn.replyBytes > 0 ? Math.max(1, Math.ceil(turn.replyBytes / 4)) : 0;
        this.applyEstimatedTokens(host, turn, {
          estimatedInputTokens: estInput,
          estimatedOutputTokens: estOutput,
          atMs,
        });
      }
    }

    this.pruneBoundedSets(host, atMs);
  }

  private resolveTargetBreakdowns(
    host: MutableHostState,
    turn: TurnTrackingEntry | undefined,
  ): ReadonlyArray<MutableBreakdown> {
    if (!turn) {
      return [host.unattributable];
    }
    const isOverhead =
      turn.callKind === "status_prompt" ||
      turn.callKind === "retry" ||
      turn.callKind === "event_wake" ||
      turn.callKind === "cancel";
    if (isOverhead) {
      return [host.sharedOverhead];
    }
    const matchingTasks: Array<MutableBreakdown> = [];
    for (const key of turn.participants) {
      const task = host.tasks.get(key);
      if (task) {
        matchingTasks.push(task.usage);
      }
    }
    if (matchingTasks.length === 0) {
      return [host.unattributable];
    }
    return matchingTasks;
  }

  private applyObservedTokens(
    host: MutableHostState,
    turn: TurnTrackingEntry | undefined,
    delta: {
      readonly uncachedInputTokens: number;
      readonly cachedInputTokens: number;
      readonly cacheWriteTokens: number;
      readonly outputTokens: number;
      readonly reasoningTokens: number;
      readonly hasCachedField: boolean;
      readonly hasCacheWriteField: boolean;
      readonly hasReasoningField: boolean;
      readonly atMs: number;
    },
  ): void {
    const targets = this.resolveTargetBreakdowns(host, turn);
    const count = targets.length;
    const uncachedParts = splitIntegerExact(delta.uncachedInputTokens, count);
    const cachedParts = splitIntegerExact(delta.cachedInputTokens, count);
    const cacheWriteParts = splitIntegerExact(delta.cacheWriteTokens, count);
    const outputParts = splitIntegerExact(delta.outputTokens, count);
    const reasoningParts = splitIntegerExact(delta.reasoningTokens, count);

    for (let i = 0; i < count; i += 1) {
      const bucket = targets[i]!;
      bucket.uncachedInputTokens += uncachedParts[i]!;
      bucket.cachedInputTokens += cachedParts[i]!;
      bucket.cacheWriteTokens += cacheWriteParts[i]!;
      bucket.outputTokens += outputParts[i]!;
      bucket.reasoningTokens += reasoningParts[i]!;
      bucket.weightedUsage = computeWeightedUsage({
        uncachedInputTokens: bucket.uncachedInputTokens,
        cacheWriteTokens: bucket.cacheWriteTokens,
        cachedInputTokens: bucket.cachedInputTokens,
        outputTokens: bucket.outputTokens,
      });
      bucket.observedFieldSeen.tokenUsage = true;
      if (delta.hasCachedField) bucket.observedFieldSeen.cachedInputTokens = true;
      if (delta.hasCacheWriteField) bucket.observedFieldSeen.cacheWriteTokens = true;
      if (delta.hasReasoningField) bucket.observedFieldSeen.reasoningTokens = true;
    }

    const totalWeightedDelta = computeWeightedUsage({
      uncachedInputTokens: delta.uncachedInputTokens,
      cacheWriteTokens: delta.cacheWriteTokens,
      cachedInputTokens: delta.cachedInputTokens,
      outputTokens: delta.outputTokens,
    });
    this.pushWindowSample(host, {
      atMs: delta.atMs,
      modelCalls: 0,
      cachedInputTokens: delta.cachedInputTokens,
      uncachedInputTokens: delta.uncachedInputTokens,
      cacheWriteTokens: delta.cacheWriteTokens,
      outputTokens: delta.outputTokens,
      reasoningTokens: delta.reasoningTokens,
      statusPrompts: 0,
      retries: 0,
      compactions: 0,
      weightedUsage: totalWeightedDelta,
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      estimatedWeightedUsage: 0,
    });
  }

  private applyEstimatedTokens(
    host: MutableHostState,
    turn: TurnTrackingEntry | undefined,
    delta: {
      readonly estimatedInputTokens: number;
      readonly estimatedOutputTokens: number;
      readonly atMs: number;
    },
  ): void {
    const targets = this.resolveTargetBreakdowns(host, turn);
    const count = targets.length;
    const inputParts = splitIntegerExact(delta.estimatedInputTokens, count);
    const outputParts = splitIntegerExact(delta.estimatedOutputTokens, count);

    for (let i = 0; i < count; i += 1) {
      const bucket = targets[i]!;
      bucket.estimatedInputTokens += inputParts[i]!;
      bucket.estimatedOutputTokens += outputParts[i]!;
      bucket.estimatedWeightedUsage = computeWeightedUsage({
        uncachedInputTokens: bucket.estimatedInputTokens,
        outputTokens: bucket.estimatedOutputTokens,
      });
    }

    const estWeightDelta = computeWeightedUsage({
      uncachedInputTokens: delta.estimatedInputTokens,
      outputTokens: delta.estimatedOutputTokens,
    });
    this.pushWindowSample(host, {
      atMs: delta.atMs,
      modelCalls: 0,
      cachedInputTokens: 0,
      uncachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      statusPrompts: 0,
      retries: 0,
      compactions: 0,
      weightedUsage: 0,
      estimatedInputTokens: delta.estimatedInputTokens,
      estimatedOutputTokens: delta.estimatedOutputTokens,
      estimatedWeightedUsage: estWeightDelta,
    });
  }

  /** Resets ledger totals for one host or all hosts while keeping budget config intact. */
  reset(instanceId?: ProviderInstanceId): void {
    if (instanceId) {
      this.hosts.delete(instanceId);
    } else {
      this.hosts.clear();
    }
    this.saveToDisk();
  }

  /** Builds a complete, schema-valid snapshot enforcing exact-once host conservation. */
  snapshot(atMs?: number): SharedUsageSnapshot {
    const nowMs = atMs ?? this.nowMs();
    const budget = this.getBudgetConfig();
    const hostSummaries: Array<SharedHostUsageSummary> = [];
    const recentTasks: Array<SharedTaskUsageSummary> = [];
    const allAlerts: Array<SharedUsageAlert> = [];

    for (const host of this.hosts.values()) {
      this.pruneBoundedSets(host, nowMs);
      const attributedMutable = createEmptyMutableBreakdown();
      addIntoMutableBreakdown(attributedMutable, host.archivedTasksTotal);
      let activeTasks = 0;
      for (const task of host.tasks.values()) {
        addIntoMutableBreakdown(attributedMutable, task.usage);
        if (task.status === "active") activeTasks += 1;
        recentTasks.push({
          taskKey: task.taskKey,
          chatId: task.chatId,
          requestId: task.requestId,
          hostInstanceId: task.hostInstanceId,
          provider: task.provider,
          ...(task.model ? { model: task.model } : {}),
          status: task.status,
          startedAt: IsoDateTime.make(new Date(task.startedAtMs).toISOString()),
          completedAt:
            task.completedAtMs !== null
              ? IsoDateTime.make(new Date(task.completedAtMs).toISOString())
              : null,
          usage: toBreakdownDto(task.usage),
        });
      }

      const hostTotalMutable = createEmptyMutableBreakdown();
      addIntoMutableBreakdown(hostTotalMutable, attributedMutable);
      addIntoMutableBreakdown(hostTotalMutable, host.sharedOverhead);
      addIntoMutableBreakdown(hostTotalMutable, host.unattributable);

      const hostTotal = toBreakdownDto(hostTotalMutable);
      const attributedTasksTotal = toBreakdownDto(attributedMutable);
      const sharedOverhead = toBreakdownDto(host.sharedOverhead);
      const unattributable = toBreakdownDto(host.unattributable);
      const windowUsage = toBreakdownDto(
        this.computeWindowBreakdown(host, budget.windowMinutes, nowMs),
      );

      const completedTasks = host.completedTasksCount;
      const weightedUsagePerCompletedTask =
        completedTasks > 0 ? roundWeight(hostTotal.weightedUsage / completedTasks) : null;
      const estimatedWeightedUsagePerCompletedTask =
        completedTasks > 0 && hostTotal.estimatedWeightedUsage > 0
          ? roundWeight(hostTotal.estimatedWeightedUsage / completedTasks)
          : null;

      const hostAlerts = budget.enabled ? [...host.alerts] : [];
      allAlerts.push(...hostAlerts);

      const windowMs = budget.windowMinutes * 60_000;
      const windowCutoffMs = nowMs - windowMs;
      const oldestInWindow = host.windowSamples.find((sample) => sample.atMs >= windowCutoffMs);

      hostSummaries.push({
        instanceId: host.instanceId,
        provider: host.provider,
        ...(host.model ? { model: host.model } : {}),
        activeHostSessionId: host.activeHostSessionId,
        epoch: NonNegativeInt.make(host.epoch),
        window: {
          kind: "rolling",
          windowMinutes: budget.windowMinutes,
          startedAt: IsoDateTime.make(
            new Date(Math.max(host.windowStartedAtMs, windowCutoffMs)).toISOString(),
          ),
          resetsAt: IsoDateTime.make(
            new Date(
              oldestInWindow ? oldestInWindow.atMs + windowMs : nowMs + windowMs,
            ).toISOString(),
          ),
        },
        completedTasks: NonNegativeInt.make(completedTasks),
        activeTasks: NonNegativeInt.make(activeTasks),
        hostTotal,
        attributedTasksTotal,
        sharedOverhead,
        unattributable,
        windowUsage,
        weightedUsagePerCompletedTask,
        estimatedWeightedUsagePerCompletedTask,
        unsupportedMetrics: [...hostTotal.unsupportedMetrics],
        updatedAt: IsoDateTime.make(new Date(host.updatedAtMs).toISOString()),
      });
    }

    recentTasks.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    allAlerts.sort((a, b) => b.triggeredAt.localeCompare(a.triggeredAt));

    return {
      schemaVersion: 1,
      generatedAt: IsoDateTime.make(new Date(nowMs).toISOString()),
      budget,
      unitExplanation: SHARED_USAGE_UNIT_EXPLANATION,
      subscriptionQuotaDisclaimer: SHARED_USAGE_SUBSCRIPTION_QUOTA_DISCLAIMER,
      hosts: hostSummaries,
      recentTasks: recentTasks.slice(0, 60),
      alerts: allAlerts,
    };
  }

  /**
   * Saves within a few seconds. Every request changes the ledger several times, and each save
   * writes all of it while the server waits.
   */
  saveSoon(): void {
    if (!this.persistPath || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.saveToDisk(), SAVE_DELAY_MS);
    this.saveTimer.unref();
  }

  /** Writes what `saveSoon` still has to save, for when the server stops. */
  savePending(): void {
    if (this.saveTimer) this.saveToDisk();
  }

  /** Atomically persists compact rollup state (no message payloads) so totals and alert cooldowns survive restart. */
  saveToDisk(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.persistPath) return;
    const nowMs = this.nowMs();
    const payload = {
      schemaVersion: 1 as const,
      savedAt: IsoDateTime.make(new Date(nowMs).toISOString()),
      hosts: [...this.hosts.values()].map((host) => {
        this.pruneBoundedSets(host, nowMs);
        return {
          instanceId: host.instanceId,
          provider: host.provider,
          ...(host.model ? { model: host.model } : {}),
          epoch: NonNegativeInt.make(host.epoch),
          windowStartedAtMs: host.windowStartedAtMs,
          updatedAtMs: host.updatedAtMs,
          completedTasksCount: NonNegativeInt.make(host.completedTasksCount),
          archivedTasksTotal: toPersistedBreakdown(host.archivedTasksTotal),
          sharedOverhead: toPersistedBreakdown(host.sharedOverhead),
          unattributable: toPersistedBreakdown(host.unattributable),
          tasks: [...host.tasks.values()].map((task) => ({
            taskKey: task.taskKey,
            chatId: task.chatId,
            requestId: task.requestId,
            ...(task.model ? { model: task.model } : {}),
            status: task.status,
            startedAtMs: task.startedAtMs,
            completedAtMs: task.completedAtMs,
            usage: toPersistedBreakdown(task.usage),
          })),
          windowSamples: host.windowSamples.map((sample) => ({
            atMs: sample.atMs,
            modelCalls: NonNegativeInt.make(sample.modelCalls),
            cachedInputTokens: NonNegativeInt.make(sample.cachedInputTokens),
            uncachedInputTokens: NonNegativeInt.make(sample.uncachedInputTokens),
            cacheWriteTokens: NonNegativeInt.make(sample.cacheWriteTokens),
            outputTokens: NonNegativeInt.make(sample.outputTokens),
            reasoningTokens: NonNegativeInt.make(sample.reasoningTokens),
            statusPrompts: NonNegativeInt.make(sample.statusPrompts),
            retries: NonNegativeInt.make(sample.retries),
            compactions: NonNegativeInt.make(sample.compactions),
            weightedUsage: roundWeight(sample.weightedUsage),
            estimatedInputTokens: NonNegativeInt.make(sample.estimatedInputTokens),
            estimatedOutputTokens: NonNegativeInt.make(sample.estimatedOutputTokens),
            estimatedWeightedUsage: roundWeight(sample.estimatedWeightedUsage),
          })),
          budgetState: {
            weightedUsage: {
              consecutiveBreaches: NonNegativeInt.make(
                host.budgetState.weightedUsage.consecutiveBreaches,
              ),
              cooldownUntilMs: host.budgetState.weightedUsage.cooldownUntilMs,
            },
            modelCalls: {
              consecutiveBreaches: NonNegativeInt.make(
                host.budgetState.modelCalls.consecutiveBreaches,
              ),
              cooldownUntilMs: host.budgetState.modelCalls.cooldownUntilMs,
            },
          },
          alerts: [...host.alerts],
        };
      }),
    };

    try {
      const encoded = encodePersistedLedger(payload);
      const dir = NodePath.dirname(this.persistPath);
      NodeFS.mkdirSync(dir, { recursive: true });
      const tmpPath = `${this.persistPath}.${process.pid}.${Date.now()}.tmp`;
      NodeFS.writeFileSync(tmpPath, encoded, { encoding: "utf8", mode: 0o600 });
      NodeFS.renameSync(tmpPath, this.persistPath);
    } catch {
      // Persistence errors must never interfere with active shared-mode turns.
    }
  }

  private loadFromDisk(): void {
    if (!this.persistPath) return;
    try {
      if (!NodeFS.existsSync(this.persistPath)) return;
      const raw = NodeFS.readFileSync(this.persistPath, "utf8");
      const parsed = decodePersistedLedger(raw);
      if (parsed._tag === "None") return;
      for (const persisted of parsed.value.hosts) {
        const tasks = new Map<string, MutableTaskEntry>();
        for (const task of persisted.tasks) {
          const usage = hydrateMutableBreakdown(task.usage);
          tasks.set(task.taskKey, {
            taskKey: task.taskKey,
            chatId: task.chatId,
            requestId: task.requestId,
            hostInstanceId: persisted.instanceId,
            provider: persisted.provider,
            model: task.model,
            status: task.status,
            startedAtMs: task.startedAtMs,
            completedAtMs: task.completedAtMs,
            usage,
            hasObservedTokens: usage.observedFieldSeen.tokenUsage,
          });
        }
        this.hosts.set(persisted.instanceId, {
          instanceId: persisted.instanceId,
          provider: persisted.provider,
          model: persisted.model,
          activeHostSessionId: null,
          epoch: persisted.epoch,
          windowStartedAtMs: persisted.windowStartedAtMs,
          updatedAtMs: persisted.updatedAtMs,
          completedTasksCount: persisted.completedTasksCount,
          tasks,
          archivedTasksTotal: hydrateMutableBreakdown(persisted.archivedTasksTotal),
          sharedOverhead: hydrateMutableBreakdown(persisted.sharedOverhead),
          unattributable: hydrateMutableBreakdown(persisted.unattributable),
          turns: new Map(),
          seenEventIds: new Set(),
          seenCompletedTurns: new Set(),
          windowSamples: persisted.windowSamples.map((sample) => ({ ...sample })),
          cumulativeWatermark: null,
          budgetState: {
            weightedUsage: { ...persisted.budgetState.weightedUsage },
            modelCalls: { ...persisted.budgetState.modelCalls },
          },
          alerts: [...persisted.alerts],
        });
      }
    } catch {
      // Ignore corrupt/unreadable snapshot files cleanly.
    }
  }
}

let activeSharedUsageLedger: SharedUsageLedger = new SharedUsageLedger();

export function configureSharedUsageLedger(options?: SharedUsageLedgerOptions): SharedUsageLedger {
  activeSharedUsageLedger = new SharedUsageLedger(options);
  return activeSharedUsageLedger;
}

export function getSharedUsageLedger(): SharedUsageLedger {
  return activeSharedUsageLedger;
}

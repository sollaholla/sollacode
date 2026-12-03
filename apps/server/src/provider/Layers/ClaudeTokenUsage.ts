/**
 * Token and context-window accounting for Claude Agent SDK turns.
 *
 * Turns the SDK's per-model usage, iteration usage, and context-usage API
 * readings into the runtime token-usage snapshots the context meter shows, and
 * resolves the usable window and the auto-compaction threshold.
 */
import {
  type SDKControlGetContextUsageResponse,
  type ModelUsage,
} from "@anthropic-ai/claude-agent-sdk";
import { type ModelSelection, type ThreadTokenUsageSnapshot } from "@t3tools/contracts";

import { resolveClaudeContextWindow } from "./ClaudeProvider.ts";

/** Share of the advertised window treated as usable before compaction pressure. */
export const CLAUDE_USABLE_CONTEXT_WINDOW_PERCENTAGE = 80;

export function maxClaudeContextWindowFromModelUsage(
  modelUsage: Record<string, ModelUsage> | undefined,
): number | undefined {
  if (!modelUsage) return undefined;

  let maxContextWindow: number | undefined;
  for (const value of Object.values(modelUsage)) {
    const contextWindow = value.contextWindow;
    maxContextWindow = Math.max(maxContextWindow ?? 0, contextWindow);
  }

  return maxContextWindow;
}

export function selectedClaudeContextWindow(
  modelSelection: ModelSelection | undefined,
): number | undefined {
  if (modelSelection?.model.endsWith("[1m]")) return 1_000_000;
  switch (modelSelection?.model) {
    case "claude-opus-5-5":
    case "claude-opus-4-8":
    case "claude-opus-4-7":
      // Always 1M at the API; these models expose no contextWindow option. The
      // CLI only agrees while it sees a first-party endpoint, which is why the
      // relay environment claims one (claudeSessionProxyEnvironment).
      return 1_000_000;
  }

  switch (resolveClaudeContextWindow(modelSelection)) {
    case "1m":
      return 1_000_000;
    case "200k":
      return 200_000;
    default:
      return undefined;
  }
}

export function resolveAutoCompactionTokenThreshold(input: {
  readonly maxTokens: number | undefined;
  readonly thresholdPercentage: number | undefined;
}): number | undefined {
  if (
    input.maxTokens === undefined ||
    input.thresholdPercentage === undefined ||
    !Number.isFinite(input.maxTokens) ||
    !Number.isInteger(input.thresholdPercentage) ||
    input.maxTokens <= 0 ||
    input.thresholdPercentage < 50 ||
    input.thresholdPercentage > 95
  ) {
    return undefined;
  }
  return Math.floor((input.maxTokens * input.thresholdPercentage) / 100);
}

export function resolveClaudeUsableContextWindow(
  maxTokens: number | undefined,
): number | undefined {
  return resolveAutoCompactionTokenThreshold({
    maxTokens,
    thresholdPercentage: CLAUDE_USABLE_CONTEXT_WINDOW_PERCENTAGE,
  });
}

export function finiteNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

export function finitePositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

export function claudeUsageInputTokens(usage: Record<string, unknown>): number {
  return (
    (finiteNonNegativeInteger(usage.input_tokens) ?? 0) +
    (finiteNonNegativeInteger(usage.cache_creation_input_tokens) ?? 0) +
    (finiteNonNegativeInteger(usage.cache_read_input_tokens) ?? 0)
  );
}

export const CLAUDE_LONG_PROMPT_CACHE_TTL_MS = 60 * 60_000;
export const CLAUDE_SHORT_PROMPT_CACHE_TTL_MS = 5 * 60_000;

/**
 * How long the prompt cache a request wrote will last, from its usage. A
 * request served wholly from the cache writes nothing and so reports nothing,
 * though it still refreshes the cache it read.
 */
export function claudePromptCacheTtlMs(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const creation = (usage as Record<string, unknown>).cache_creation;
  if (!creation || typeof creation !== "object") return undefined;
  const written = creation as Record<string, unknown>;
  if ((finiteNonNegativeInteger(written.ephemeral_1h_input_tokens) ?? 0) > 0) {
    return CLAUDE_LONG_PROMPT_CACHE_TTL_MS;
  }
  if ((finiteNonNegativeInteger(written.ephemeral_5m_input_tokens) ?? 0) > 0) {
    return CLAUDE_SHORT_PROMPT_CACHE_TTL_MS;
  }
  return undefined;
}

export function claudeUsageOutputTokens(usage: Record<string, unknown>): number {
  return finiteNonNegativeInteger(usage.output_tokens) ?? 0;
}

export function lastClaudeUsageIteration(
  value: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const iterations = Array.isArray(value.iterations) ? value.iterations : [];
  return iterations.findLast(
    (iteration): iteration is Record<string, unknown> =>
      iteration !== null && typeof iteration === "object" && !Array.isArray(iteration),
  );
}

export function claudeTotalProcessedTokens(value: unknown): number | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const usage = value as Record<string, unknown>;
  const explicitTotal = finiteNonNegativeInteger(usage.total_tokens);
  if (explicitTotal !== undefined && explicitTotal > 0) {
    return explicitTotal;
  }

  const total = claudeUsageInputTokens(usage) + claudeUsageOutputTokens(usage);
  return total > 0 ? total : undefined;
}

export function makeClaudeTokenUsageSnapshot(input: {
  readonly activeTokens: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly contextWindow?: number;
  readonly totalProcessedTokens?: number;
  readonly lastUsedTokens?: number;
  readonly compactsAutomatically?: boolean;
}): ThreadTokenUsageSnapshot | undefined {
  const activeTokens = finiteNonNegativeInteger(input.activeTokens);
  if (activeTokens === undefined || activeTokens <= 0) {
    return undefined;
  }

  const maxTokens = finitePositiveInteger(input.contextWindow);
  const usedTokens = maxTokens !== undefined ? Math.min(activeTokens, maxTokens) : activeTokens;
  const lastUsedTokens =
    finiteNonNegativeInteger(input.lastUsedTokens) ??
    (maxTokens !== undefined ? Math.min(activeTokens, maxTokens) : activeTokens);
  const totalProcessedTokens = finiteNonNegativeInteger(input.totalProcessedTokens);
  const inputTokens = finiteNonNegativeInteger(input.inputTokens);
  const outputTokens = finiteNonNegativeInteger(input.outputTokens);

  return {
    usedTokens,
    lastUsedTokens,
    ...(totalProcessedTokens !== undefined && totalProcessedTokens > usedTokens
      ? { totalProcessedTokens }
      : {}),
    ...(inputTokens !== undefined && inputTokens > 0 ? { inputTokens } : {}),
    ...(outputTokens !== undefined && outputTokens > 0 ? { outputTokens } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(input.compactsAutomatically !== undefined
      ? { compactsAutomatically: input.compactsAutomatically }
      : {}),
  };
}

export function normalizeClaudeActiveTokenUsage(
  value: unknown,
  contextWindow?: number,
  totalProcessedTokens?: number,
): ThreadTokenUsageSnapshot | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const usage = value as Record<string, unknown>;
  const activeUsage = lastClaudeUsageIteration(usage) ?? usage;
  const inputTokens = claudeUsageInputTokens(activeUsage);
  const outputTokens = claudeUsageOutputTokens(activeUsage);
  const activeTokens = claudeTotalProcessedTokens(activeUsage) ?? inputTokens + outputTokens;
  if (activeTokens <= 0) {
    return undefined;
  }

  return makeClaudeTokenUsageSnapshot({
    activeTokens,
    inputTokens,
    outputTokens,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(totalProcessedTokens !== undefined ? { totalProcessedTokens } : {}),
  });
}

export function normalizeClaudeContextUsageApiSnapshot(
  value: SDKControlGetContextUsageResponse,
  totalProcessedTokens?: number,
  contextWindow = value.maxTokens,
): ThreadTokenUsageSnapshot | undefined {
  return makeClaudeTokenUsageSnapshot({
    activeTokens: value.totalTokens,
    contextWindow,
    ...(totalProcessedTokens !== undefined ? { totalProcessedTokens } : {}),
    compactsAutomatically: value.isAutoCompactEnabled,
  });
}

export function compactBoundaryTokenUsageSnapshot(
  message: Record<string, unknown>,
  contextWindow?: number,
  totalProcessedTokens?: number,
): ThreadTokenUsageSnapshot | undefined {
  const metadata = message.compact_metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return undefined;
  }

  const compactMetadata = metadata as Record<string, unknown>;
  const postTokens = finiteNonNegativeInteger(compactMetadata.post_tokens);
  if (postTokens === undefined || postTokens <= 0) {
    return undefined;
  }

  const preTokens = finiteNonNegativeInteger(compactMetadata.pre_tokens);
  return makeClaudeTokenUsageSnapshot({
    activeTokens: postTokens,
    ...(preTokens !== undefined ? { lastUsedTokens: preTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(totalProcessedTokens !== undefined ? { totalProcessedTokens } : {}),
  });
}

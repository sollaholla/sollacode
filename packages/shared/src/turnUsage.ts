/**
 * The activity recording what one turn consumed, written when a provider
 * reports its per-turn usage. Bookkeeping for project statistics: clients
 * never show it in a transcript.
 */
export const TURN_USAGE_ACTIVITY_KIND = "turn.usage";

/** Standard ~4 characters per token approximation used when exact tokenizer output is absent. */
export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 4);
}

/**
 * Baseline character counts for Solla's own session-level and per-turn ADE
 * injections, used to estimate historical injection overhead for turns
 * recorded before dispatch-time ADE measurement existed.
 */
export const ADE_BASELINE_INJECTION_CHARS = {
  /** MCP server context + Agent mode rules + local server & browser policies. */
  sessionPolicies: 3_400,
  /** Side-chat guardrails or custom agent identity block. */
  agentAndSideChatContext: 1_100,
  /** Per-turn `[Solla host tools]` shell bridge hint for non-native MCP providers. */
  hostToolsHintsPerTurn: 720,
} as const;

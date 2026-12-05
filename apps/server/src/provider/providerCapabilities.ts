import type { ProviderDriverKind } from "@t3tools/contracts";

import { isDeepCodeContextOverflow } from "./deepcodeContext.ts";

export type ProviderDeferredRecoveryKind = "context-overflow-retry" | "progress-timeout-retry";

/**
 * Typed orchestration capabilities owned by the provider adapter boundary so
 * core orchestration reactors query capabilities instead of branching on raw
 * provider driver strings.
 */
export interface ProviderOrchestrationCapabilities {
  /** Provider runs projectCheckHooks natively inside its own Stop hook. */
  readonly runsNativeProjectCheckHooks: boolean;
  /** Changing model selection options requires restarting the live session. */
  readonly restartsSessionOnModelSelectionChange: boolean;
  /** Provider emits durable message-delivery receipt activities per turn. */
  readonly emitsMessageDeliveryActivities: boolean;
  /** Provider supports stopping open background monitors when AGENT_STOP emits. */
  readonly supportsStopMonitorsOnAgentStop: boolean;
  /** Provider recovers from local session resume timeouts by opening a fresh session. */
  readonly recoversLocalResumeTimeout: boolean;
  /** Provider tracks restarted session identity (`createdAt`/`instanceId`) for live reconciliation. */
  readonly tracksRestartedSessionIdentity: boolean;
  /** Provider emits complete assistant message snapshots that replace partial streamed items. */
  readonly replacesStreamedAssistantWithSnapshots: boolean;
  /** Provider supports replaying missed durable transcripts after an idle turn completion. */
  readonly supportsTranscriptReplayRecovery: boolean;
}

const DEFAULT_CAPABILITIES: ProviderOrchestrationCapabilities = {
  runsNativeProjectCheckHooks: false,
  restartsSessionOnModelSelectionChange: false,
  emitsMessageDeliveryActivities: false,
  supportsStopMonitorsOnAgentStop: false,
  recoversLocalResumeTimeout: false,
  tracksRestartedSessionIdentity: false,
  replacesStreamedAssistantWithSnapshots: false,
  supportsTranscriptReplayRecovery: false,
};

const CAPABILITIES_BY_DRIVER: Readonly<Record<string, ProviderOrchestrationCapabilities>> = {
  claudeAgent: {
    ...DEFAULT_CAPABILITIES,
    runsNativeProjectCheckHooks: true,
    restartsSessionOnModelSelectionChange: true,
    emitsMessageDeliveryActivities: true,
    supportsStopMonitorsOnAgentStop: true,
  },
  codex: {
    ...DEFAULT_CAPABILITIES,
    recoversLocalResumeTimeout: true,
    tracksRestartedSessionIdentity: true,
  },
  muse: {
    ...DEFAULT_CAPABILITIES,
    replacesStreamedAssistantWithSnapshots: true,
    supportsTranscriptReplayRecovery: true,
  },
};

export function getProviderOrchestrationCapabilities(
  driver: ProviderDriverKind | string | null | undefined,
): ProviderOrchestrationCapabilities {
  if (!driver) return DEFAULT_CAPABILITIES;
  return CAPABILITIES_BY_DRIVER[String(driver)] ?? DEFAULT_CAPABILITIES;
}

/**
 * Classifies transient provider failures that the runtime recovers on its own
 * without flashing a false pause banner.
 */
export function classifyProviderDeferredRecovery(input: {
  readonly driver: ProviderDriverKind | string;
  readonly message: string;
}): ProviderDeferredRecoveryKind | null {
  const driver = String(input.driver);
  if (driver === "deepcode" && isDeepCodeContextOverflow(input.message)) {
    return "context-overflow-retry";
  }
  if (driver === "muse" && /\[muse-progress-timeout\]/i.test(input.message)) {
    return "progress-timeout-retry";
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Returns true when a provider's raw usage payload directly reports an account
 * rate-limit or spend-control exhaustion before percentage windows read 100%.
 */
export function providerReportsAccountLimitReached(
  driver: ProviderDriverKind | string,
  rawUsage: unknown,
): boolean {
  if (String(driver) !== "codex") return false;
  const envelope = asRecord(rawUsage);
  const snapshot = asRecord(envelope?.rateLimits) ?? envelope;
  if (!snapshot) return false;
  const reached = snapshot.rateLimitReachedType;
  return (
    (typeof reached === "string" && reached.length > 0) || snapshot.spendControlReached === true
  );
}

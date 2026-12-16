import {
  ProviderDriverKind,
  type RuntimeMode,
  type ServerProviderRuntimeCapabilities,
} from "@t3tools/contracts";

import { isDeepCodeContextOverflow } from "./deepcodeContext.ts";

export type ProviderDeferredRecoveryKind = "context-overflow-retry" | "progress-timeout-retry";

/** Canonical list of built-in provider driver kinds owned at the provider boundary. */
export const KNOWN_PROVIDER_DRIVERS: ReadonlyArray<ProviderDriverKind> = [
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("cursor"),
  ProviderDriverKind.make("grok"),
  ProviderDriverKind.make("opencode"),
  ProviderDriverKind.make("antigravity"),
  ProviderDriverKind.make("deepcode"),
  ProviderDriverKind.make("muse"),
  ProviderDriverKind.make("kimi"),
];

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
  /** Provider `turn.usage` events already report direct prompt-cache reads. */
  readonly reportsCacheUsage: boolean;
  /** Provider receives MCP host tools natively rather than per-turn shell bridge hints. */
  readonly supportsNativeHostTools: boolean;
  /** Provider supports proactive pre-expiry idle session compaction. */
  readonly supportsIdleCompaction: boolean;
  /**
   * Provider supports app-wide Shared Backend Chat Mode session multiplexing.
   * Antigravity runs its own ACP host; every other built-in driver runs its
   * pool session through its adapter (`AdapterSharedBackendHost`). Extension
   * providers are not in this table and stay dedicated-only.
   */
  readonly supportsSharedBackend: boolean;
  /**
   * Access modes a Shared Backend pool runs for this provider. Antigravity's
   * ACP host pools `auto` too; adapter-backed pools run `full-access` only,
   * because a provider's own Auto sandbox is scoped to the session's folder
   * while a pool works in each chat's worktree. Advertised to clients.
   */
  readonly sharedBackendRuntimeModes: ReadonlyArray<RuntimeMode>;
  /**
   * The provider's pool agent can view an image by opening its file (Claude's
   * Read, Codex's view_image, Deep Code's file tools). Image turns pool only
   * on these providers; the rest send images natively on a dedicated session.
   */
  readonly sharedBackendOpensImageFiles: boolean;
  /** Task-ID prefix for child background tasks owned by the provider's local session process. */
  readonly sessionProcessOwnedBackgroundTaskPrefix: string | null;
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
  reportsCacheUsage: false,
  supportsNativeHostTools: false,
  supportsIdleCompaction: false,
  supportsSharedBackend: false,
  sharedBackendRuntimeModes: [],
  sharedBackendOpensImageFiles: false,
  sessionProcessOwnedBackgroundTaskPrefix: null,
};

const ADAPTER_POOL_RUNTIME_MODES: ReadonlyArray<RuntimeMode> = ["full-access"];

const CAPABILITIES_BY_DRIVER: Readonly<Record<string, ProviderOrchestrationCapabilities>> = {
  claudeAgent: {
    ...DEFAULT_CAPABILITIES,
    runsNativeProjectCheckHooks: true,
    restartsSessionOnModelSelectionChange: true,
    emitsMessageDeliveryActivities: true,
    supportsStopMonitorsOnAgentStop: true,
    reportsCacheUsage: true,
    supportsNativeHostTools: true,
    supportsIdleCompaction: true,
    supportsSharedBackend: true,
    sharedBackendRuntimeModes: ADAPTER_POOL_RUNTIME_MODES,
    sharedBackendOpensImageFiles: true,
  },
  codex: {
    ...DEFAULT_CAPABILITIES,
    recoversLocalResumeTimeout: true,
    tracksRestartedSessionIdentity: true,
    reportsCacheUsage: true,
    supportsNativeHostTools: true,
    supportsSharedBackend: true,
    sharedBackendRuntimeModes: ADAPTER_POOL_RUNTIME_MODES,
    sharedBackendOpensImageFiles: true,
    sessionProcessOwnedBackgroundTaskPrefix: "codex-subagent:",
  },
  cursor: {
    ...DEFAULT_CAPABILITIES,
    supportsSharedBackend: true,
    sharedBackendRuntimeModes: ADAPTER_POOL_RUNTIME_MODES,
  },
  grok: {
    ...DEFAULT_CAPABILITIES,
    supportsSharedBackend: true,
    sharedBackendRuntimeModes: ADAPTER_POOL_RUNTIME_MODES,
  },
  opencode: {
    ...DEFAULT_CAPABILITIES,
    supportsSharedBackend: true,
    sharedBackendRuntimeModes: ADAPTER_POOL_RUNTIME_MODES,
  },
  antigravity: {
    ...DEFAULT_CAPABILITIES,
    reportsCacheUsage: true,
    supportsSharedBackend: true,
    sharedBackendRuntimeModes: ["full-access", "auto"],
  },
  deepcode: {
    ...DEFAULT_CAPABILITIES,
    supportsSharedBackend: true,
    sharedBackendRuntimeModes: ADAPTER_POOL_RUNTIME_MODES,
    sharedBackendOpensImageFiles: true,
  },
  muse: {
    ...DEFAULT_CAPABILITIES,
    replacesStreamedAssistantWithSnapshots: true,
    supportsTranscriptReplayRecovery: true,
    supportsSharedBackend: true,
    sharedBackendRuntimeModes: ADAPTER_POOL_RUNTIME_MODES,
  },
  kimi: {
    ...DEFAULT_CAPABILITIES,
    supportsSharedBackend: true,
    sharedBackendRuntimeModes: ADAPTER_POOL_RUNTIME_MODES,
  },
};

/**
 * The Shared Backend half of a driver's `ServerProviderRuntimeCapabilities`,
 * so every driver advertises the same support and access modes.
 */
export function sharedBackendRuntimeCapabilities(
  driver: ProviderDriverKind | string,
): Pick<ServerProviderRuntimeCapabilities, "sharedBackend" | "sharedBackendRuntimeModes"> {
  const capabilities = getProviderOrchestrationCapabilities(driver);
  return {
    sharedBackend: capabilities.supportsSharedBackend,
    sharedBackendRuntimeModes: capabilities.sharedBackendRuntimeModes,
  };
}

export function getProviderOrchestrationCapabilities(
  driver: ProviderDriverKind | string | null | undefined,
): ProviderOrchestrationCapabilities {
  if (!driver) return DEFAULT_CAPABILITIES;
  return CAPABILITIES_BY_DRIVER[String(driver)] ?? DEFAULT_CAPABILITIES;
}

/**
 * Returns true when a background task's lifecycle is tied directly to the
 * provider's local session process (so stopping that owning session guarantees
 * the child task cannot outlive it).
 */
export function isSessionProcessOwnedBackgroundTask(
  driver: ProviderDriverKind | string | null | undefined,
  taskId: string,
): boolean {
  const prefix =
    getProviderOrchestrationCapabilities(driver).sessionProcessOwnedBackgroundTaskPrefix;
  return prefix !== null && taskId.startsWith(prefix);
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

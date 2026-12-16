/**
 * Declarative `SharedBackendEligibilityPolicy` and `SharedBackendTrustBoundary`
 * resolver for Solla Code's app-wide Shared Backend runtime.
 *
 * Centralizes every admission, fail-closed isolation, model-policy, lane, and
 * multi-worktree trust-boundary rule in one pure module so additional surfaces
 * or priority lanes can opt in cleanly without touching multiplexer or pool
 * internals.
 *
 * @module provider/sharedBackend/eligibility
 */
import {
  isVibeAdvisorThreadId,
  isVibeDeployThreadId,
  isVibeReleaseThreadId,
  isVibeReviewThreadId,
  isVibeWorkerThreadId,
  type ChatMode,
  type ModelAccessPolicy,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ServerSettings,
  type SharedBackendLane,
  type ThreadId,
} from "@t3tools/contracts";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { isAgentBuilderThreadId } from "@t3tools/shared/vmAgents";
import { getProviderOrchestrationCapabilities } from "../providerCapabilities.ts";
import type {
  SharedBackendPoolKey,
  SharedBackendThreadSurface,
  SharedBackendTrustBoundary,
} from "./types.ts";

/**
 * Declarative policy governing which Solla Code chat surfaces may route through
 * Shared Backend mode vs. remaining strictly isolated on dedicated sessions.
 */
export interface SharedBackendEligibilityPolicy {
  /** Ordinary main project chats and follow-ups. */
  readonly allowMainChats: boolean;
  /**
   * Interactive side chats forked from regular chats. Off by default: a side
   * chat coordinates with its parent through `thread_collaboration`, which a
   * pooled turn does not hold.
   */
  readonly allowSideChats: boolean;
  /**
   * Delegated worker chats (non-isolated). Off by default: they report back
   * through Solla's collaboration tools.
   */
  readonly allowDelegatedChats: boolean;
  /**
   * Vibe board worker chats (separated into the `background` lane). Off by
   * default: a Builder must call `vibe_submit_work` and its other chat tools,
   * and a pooled turn only holds the pool's mux tools.
   */
  readonly allowVibeWorkers: boolean;
  /** Custom / VM agent chats (default false to keep private agent context/tools isolated). */
  readonly allowVmAgents: boolean;
  /**
   * Runtime modes eligible for shared backend sessions.
   * `approval-required` and `auto-accept-edits` stay on dedicated per-chat sessions
   * where interactive approval prompts are supported without escalating privileges.
   */
  readonly allowedRuntimeModes: ReadonlySet<RuntimeMode>;
  /** Interaction modes eligible for shared backend sessions. */
  readonly allowedInteractionModes: ReadonlySet<ProviderInteractionMode>;
  /**
   * Whether distinct projects share one pool or stay isolated per project trust
   * boundary. Note: multiple Git worktrees within the SAME project ALWAYS share
   * one pool regardless of this flag.
   */
  readonly isolateByProject: boolean;
}

/**
 * Clients mirror the chat-kind half of this policy in
 * `isSharedBackendPoolThread` (packages/client-runtime sharedBackendSelectors)
 * so dedicated chats keep their own model in pickers. Change both together.
 */
export const DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY: SharedBackendEligibilityPolicy = {
  allowMainChats: true,
  allowSideChats: false,
  allowDelegatedChats: false,
  allowVibeWorkers: false,
  allowVmAgents: false,
  allowedRuntimeModes: new Set<RuntimeMode>(["full-access", "auto"]),
  allowedInteractionModes: new Set<ProviderInteractionMode>(["default", "agent", "plan"]),
  isolateByProject: true,
};

export type SharedBackendIneligibilityReason =
  | "chat_mode_standard"
  | "provider_unsupported"
  | "isolated_vibe_reviewer"
  | "isolated_vibe_advisor"
  | "isolated_vibe_release"
  | "isolated_vibe_deploy"
  | "isolated_orchestrator"
  | "isolated_agent_builder"
  | "isolated_vm_agent"
  | "surface_disabled_by_policy"
  | "runtime_mode_isolated"
  | "interaction_mode_isolated"
  | "model_policy_disallows_shared_model"
  | "attachments_require_dedicated_session"
  | "standalone_slash_command"
  | "live_steer_requires_dedicated_session"
  | "pending_context_recovery";

export interface SharedBackendEligibilityContext {
  readonly chatMode: ChatMode;
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly projectId: ProjectId | null;
  readonly projectWorkspaceRoot: string | null;
  readonly worktreePath: string | null;
  readonly isSideChat?: boolean | undefined;
  readonly isDelegatedChat?: boolean | undefined;
  readonly isVmAgent?: boolean | undefined;
  readonly vmAgentId?: string | null | undefined;
  readonly effectiveModelSelection: ModelSelection;
  readonly threadModelPolicy?: ModelAccessPolicy | undefined;
  readonly hasAttachments?: boolean | undefined;
  readonly isStandaloneSlashCommand?: boolean | undefined;
  readonly hasLiveSteerTarget?: boolean | undefined;
  readonly hasPendingContextRecovery?: boolean | undefined;
  /** Stable non-ephemeral fallback anchor when a thread has no project workspaceRoot. */
  readonly neutralAnchorDir: string;
}

export type SharedBackendEligibilityDecision =
  | {
      readonly eligible: true;
      readonly surface: SharedBackendThreadSurface;
      readonly lane: SharedBackendLane;
      readonly trustBoundary: SharedBackendTrustBoundary;
      readonly poolKey: SharedBackendPoolKey;
    }
  | {
      readonly eligible: false;
      readonly surface: SharedBackendThreadSurface;
      readonly reason: SharedBackendIneligibilityReason;
    };

/** Checks whether a thread's `ModelAccessPolicy` permits `(instanceId, model)`. */
export function isModelAllowedByAccessPolicy(
  policy: ModelAccessPolicy | undefined,
  selection: ModelSelection,
): boolean {
  if (!policy || policy.mode === "all") return true;
  const listed = policy.models.some(
    (entry) => entry.instanceId === selection.instanceId && entry.model === selection.model,
  );
  return policy.mode === "allow" ? listed : !listed;
}

/** Classifies a thread into its canonical app-wide surface role. */
export function classifySharedBackendSurface(input: {
  readonly threadId: ThreadId;
  readonly isSideChat?: boolean | undefined;
  readonly isDelegatedChat?: boolean | undefined;
  readonly isVmAgent?: boolean | undefined;
}): {
  readonly surface: SharedBackendThreadSurface;
  readonly isolatedReason?: SharedBackendIneligibilityReason;
} {
  if (isVibeReviewThreadId(input.threadId)) {
    return { surface: "isolated", isolatedReason: "isolated_vibe_reviewer" };
  }
  if (isVibeAdvisorThreadId(input.threadId)) {
    return { surface: "isolated", isolatedReason: "isolated_vibe_advisor" };
  }
  if (isVibeReleaseThreadId(input.threadId)) {
    return { surface: "isolated", isolatedReason: "isolated_vibe_release" };
  }
  if (isVibeDeployThreadId(input.threadId)) {
    return { surface: "isolated", isolatedReason: "isolated_vibe_deploy" };
  }
  if (isOrchestratorThreadId(input.threadId)) {
    return { surface: "isolated", isolatedReason: "isolated_orchestrator" };
  }
  if (isAgentBuilderThreadId(input.threadId)) {
    return { surface: "isolated", isolatedReason: "isolated_agent_builder" };
  }
  if (input.isVmAgent === true) {
    return { surface: "agent" };
  }
  if (isVibeWorkerThreadId(input.threadId)) {
    return { surface: "vibe-worker" };
  }
  if (input.isDelegatedChat === true || input.threadId.startsWith("delegation-worker:")) {
    return { surface: "delegated" };
  }
  if (input.isSideChat === true) {
    return { surface: "side-chat" };
  }
  return { surface: "chat" };
}

/**
 * Resolves the effective shared model selection for an instance:
 * explicit per-instance `sharedBackend.instances[instanceId].modelSelection`
 * takes precedence over the thread's requested model selection (when configured
 * for the same instance), keeping every chat on that instance sharing one warm
 * model session.
 */
export function resolveEffectiveSharedModelSelection(
  settings: Pick<ServerSettings, "sharedBackend">,
  instanceId: ProviderInstanceId,
  fallbackSelection: ModelSelection,
): ModelSelection {
  const configured = settings.sharedBackend.instances[instanceId]?.modelSelection ?? null;
  if (configured !== null && configured.instanceId === instanceId) {
    return configured;
  }
  return fallbackSelection;
}

/**
 * Resolves the effective concurrency ceiling for an instance, falling back to
 * the global `sharedBackend.maxActiveThreads` default.
 */
export function resolveEffectiveSharedConcurrency(
  settings: Pick<ServerSettings, "sharedBackend">,
  instanceId: ProviderInstanceId,
): number {
  const override = settings.sharedBackend.instances[instanceId]?.maxActiveThreads;
  return override ?? settings.sharedBackend.maxActiveThreads;
}

/**
 * Stable canonical serialization of `ModelSelection` (model + sorted options)
 * for pool keying.
 */
export function canonicalModelSelectionKey(selection: ModelSelection): string {
  const options = selection.options
    ? [...selection.options]
        .toSorted((left, right) => left.id.localeCompare(right.id))
        .map((option) => `${option.id}=${JSON.stringify(option.value)}`)
        .join("&")
    : "";
  return options.length > 0 ? `${selection.model}?${options}` : selection.model;
}

function normalizeAnchorPath(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolves the trust boundary and non-ephemeral anchor directory for an
 * eligible thread.
 *
 * **Multi-worktree invariant:** `trustBoundary.key` NEVER includes `worktreePath`
 * or per-thread `cwd`, and `anchorCwd` is ALWAYS the stable project workspace
 * root (or `neutralAnchorDir`), NEVER an ephemeral thread worktree.
 */
export function resolveSharedBackendTrustBoundary(
  context: {
    readonly surface: SharedBackendThreadSurface;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly projectId: ProjectId | null;
    readonly projectWorkspaceRoot: string | null;
    readonly vmAgentId?: string | null | undefined;
    readonly neutralAnchorDir: string;
  },
  policy: SharedBackendEligibilityPolicy = DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY,
): SharedBackendTrustBoundary {
  const lane: SharedBackendLane = context.surface === "vibe-worker" ? "background" : "interactive";

  const permissionDomain =
    context.surface === "agent"
      ? `vm-agent:${context.vmAgentId ?? "unknown"}`
      : context.surface === "vibe-worker"
        ? "background-worker"
        : "workspace";

  const normalizedProjectRoot = normalizeAnchorPath(context.projectWorkspaceRoot);
  const anchorCwd = normalizedProjectRoot ?? context.neutralAnchorDir;

  // Project trust scope keys on stable projectId (or stable projectWorkspaceRoot),
  // NEVER on ephemeral thread worktreePath so sibling worktrees share one pool.
  const projectScope = policy.isolateByProject
    ? context.projectId !== null
      ? `project:${context.projectId}`
      : normalizedProjectRoot !== null
        ? `root:${normalizedProjectRoot}`
        : "quick-chat"
    : "global";

  const key = [
    `lane=${lane}`,
    `domain=${permissionDomain}`,
    `runtime=${context.runtimeMode}`,
    `interaction=${context.interactionMode}`,
    `scope=${projectScope}`,
  ].join("|");

  return {
    key,
    lane,
    surface: context.surface,
    runtimeMode: context.runtimeMode,
    interactionMode: context.interactionMode,
    projectId: context.projectId,
    anchorCwd,
    scope: {
      lane,
      surface: context.surface,
      runtimeMode: context.runtimeMode,
      projectId: context.projectId,
    },
  };
}

/** Builds the canonical `(providerInstanceId, effectiveModelSelection, trustBoundaryKey)` pool key. */
export function buildSharedBackendPoolKey(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly modelSelection: ModelSelection;
  readonly trustBoundary: SharedBackendTrustBoundary;
}): SharedBackendPoolKey {
  const modelKey = canonicalModelSelectionKey(input.modelSelection);
  return {
    key: `${input.instanceId}::${modelKey}::${input.trustBoundary.key}`,
    instanceId: input.instanceId,
    driverKind: input.driverKind,
    modelSelection: input.modelSelection,
    trustBoundary: input.trustBoundary,
  };
}

/**
 * Evaluates whether a chat turn/session should route through Shared Backend or
 * stay on a dedicated per-chat session (fail-closed).
 */
export function evaluateSharedBackendEligibility(
  context: SharedBackendEligibilityContext,
  policy: SharedBackendEligibilityPolicy = DEFAULT_SHARED_BACKEND_ELIGIBILITY_POLICY,
): SharedBackendEligibilityDecision {
  const classified = classifySharedBackendSurface({
    threadId: context.threadId,
    isSideChat: context.isSideChat,
    isDelegatedChat: context.isDelegatedChat,
    isVmAgent: context.isVmAgent,
  });

  if (context.chatMode !== "shared-backend") {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "chat_mode_standard",
    };
  }

  if (!getProviderOrchestrationCapabilities(context.driverKind).supportsSharedBackend) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "provider_unsupported",
    };
  }

  if (classified.isolatedReason !== undefined) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: classified.isolatedReason,
    };
  }

  if (classified.surface === "agent" && !policy.allowVmAgents) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "isolated_vm_agent",
    };
  }

  if (
    (classified.surface === "chat" && !policy.allowMainChats) ||
    (classified.surface === "side-chat" && !policy.allowSideChats) ||
    (classified.surface === "delegated" && !policy.allowDelegatedChats) ||
    (classified.surface === "vibe-worker" && !policy.allowVibeWorkers)
  ) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "surface_disabled_by_policy",
    };
  }

  if (!policy.allowedRuntimeModes.has(context.runtimeMode)) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "runtime_mode_isolated",
    };
  }

  if (!policy.allowedInteractionModes.has(context.interactionMode)) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "interaction_mode_isolated",
    };
  }

  if (!isModelAllowedByAccessPolicy(context.threadModelPolicy, context.effectiveModelSelection)) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "model_policy_disallows_shared_model",
    };
  }

  if (context.hasAttachments === true) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "attachments_require_dedicated_session",
    };
  }

  if (context.isStandaloneSlashCommand === true) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "standalone_slash_command",
    };
  }

  if (context.hasLiveSteerTarget === true) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "live_steer_requires_dedicated_session",
    };
  }

  if (context.hasPendingContextRecovery === true) {
    return {
      eligible: false,
      surface: classified.surface,
      reason: "pending_context_recovery",
    };
  }

  const trustBoundary = resolveSharedBackendTrustBoundary(
    {
      surface: classified.surface,
      runtimeMode: context.runtimeMode,
      interactionMode: context.interactionMode,
      projectId: context.projectId,
      projectWorkspaceRoot: context.projectWorkspaceRoot,
      vmAgentId: context.vmAgentId,
      neutralAnchorDir: context.neutralAnchorDir,
    },
    policy,
  );

  const poolKey = buildSharedBackendPoolKey({
    instanceId: context.instanceId,
    driverKind: context.driverKind,
    modelSelection: context.effectiveModelSelection,
    trustBoundary,
  });

  return {
    eligible: true,
    surface: classified.surface,
    lane: trustBoundary.lane,
    trustBoundary,
    poolKey,
  };
}

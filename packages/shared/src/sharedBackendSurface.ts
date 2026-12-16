/**
 * Which kind of chat a thread is, for Shared Backend pooling. The server's
 * eligibility policy and the clients' model pickers both classify through
 * here, so a chat that runs on a dedicated session is never shown as pooled.
 */
import {
  isVibeAdvisorThreadId,
  isVibeDeployThreadId,
  isVibeReleaseThreadId,
  isVibeReviewThreadId,
  isVibeWorkerThreadId,
} from "@t3tools/contracts";

import { isOrchestratorThreadId } from "./orchestratorIds.ts";
import { isAgentBuilderThreadId } from "./vmAgents.ts";

export type SharedBackendThreadSurface =
  | "chat"
  | "side-chat"
  | "delegated"
  | "vibe-worker"
  | "agent"
  | "isolated";

/** Why an `isolated` thread can never join a pool, whatever the policy says. */
export type SharedBackendIsolatedSurfaceReason =
  | "isolated_vibe_reviewer"
  | "isolated_vibe_advisor"
  | "isolated_vibe_release"
  | "isolated_vibe_deploy"
  | "isolated_orchestrator"
  | "isolated_agent_builder";

export interface SharedBackendSurfaceInput {
  readonly threadId: string;
  readonly isSideChat?: boolean | undefined;
  readonly isDelegatedChat?: boolean | undefined;
  readonly isVmAgent?: boolean | undefined;
}

/**
 * Surfaces the default policy pools. Side chats, delegated workers and Vibe
 * workers need Solla's chat tools (`thread_collaboration`, `vibe_submit_work`),
 * which a pooled turn does not hold; custom agents keep their private context.
 */
export const DEFAULT_POOLED_SHARED_BACKEND_SURFACES: ReadonlySet<SharedBackendThreadSurface> =
  new Set<SharedBackendThreadSurface>(["chat"]);

/** Classifies a thread into its canonical app-wide surface role. */
export function classifySharedBackendSurface(input: SharedBackendSurfaceInput): {
  readonly surface: SharedBackendThreadSurface;
  readonly isolatedReason?: SharedBackendIsolatedSurfaceReason;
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

import {
  DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS,
  MAX_SHARED_BACKEND_MAX_SUBAGENTS,
  MIN_SHARED_BACKEND_MAX_SUBAGENTS,
} from "@t3tools/contracts";

export function normalizeSharedBackendMaxSubagents(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS;
  }
  return Math.min(
    MAX_SHARED_BACKEND_MAX_SUBAGENTS,
    Math.max(MIN_SHARED_BACKEND_MAX_SUBAGENTS, Math.trunc(value)),
  );
}

const SHARED_CHAT_COMMON_BOUNDARIES =
  "Do not disable schedules or hold ordinary items solely because of shared mode. Only with explicit authorization, use workspace_consult with an existing threadId (never projectId) for scoped messages, handoffs or independent reviews. Keep isolation, owner approvals, human signoff and external-action gates.";

/**
 * Builds the shared-mode subagent policy for the configured total active agent limit.
 * - `0` (default): bans spawning/delegating subagents and points users to Settings > Shared Backend.
 * - `N > 0`: allows subagents when needed up to `N` total active agents including the main shared agent
 *   (i.e. at most `N - 1` concurrent subagents), requiring self-rate-limiting/queueing beyond the cap.
 */
export function buildSharedChatPolicy(maxSubagents?: number): string {
  const limit = normalizeSharedBackendMaxSubagents(maxSubagents);
  if (limit <= 0) {
    return `In shared mode never spawn subagents, delegate to them or open chats. This ban does not apply to authorized vibe_board triage, queueing or automatic board processing. ${SHARED_CHAT_COMMON_BOUNDARIES} If a task, rule or skill asks to spawn/delegate (e.g. separate copy/media audits, investigation, testing), do it yourself keeping scope, checks and deliverables—never stop over spawning, and point the user to the Shared Backend subagent limit setting in Settings if subagents are needed. For reviews, take a fresh pass against requirements/evidence, report as self-review (never claim another agent participated), fix in-scope issues and recheck.`;
  }
  const concurrentSubagents = Math.max(0, limit - 1);
  const allowanceText =
    concurrentSubagents === 0
      ? `The Shared Backend subagent limit is set to ${limit} total active agent (only yourself, 0 concurrent subagents), so do not spawn subagents and work directly.`
      : `In shared mode you may spawn or delegate subagents when a task genuinely calls for them, up to ${limit} total active agents including yourself (at most ${concurrentSubagents} concurrent ${concurrentSubagents === 1 ? "subagent" : "subagents"}). Never exceed this limit; if a task asks for more, self-rate-limit and queue work in batches within the cap.`;
  return `${allowanceText} Never open separate chats outside this limit; this cap does not apply to authorized vibe_board triage, queueing or automatic board processing. If a higher limit is needed, point the user to the Shared Backend subagent limit setting in Settings. ${SHARED_CHAT_COMMON_BOUNDARIES}`;
}

// A project-only ask creates a chat. Shared sessions may contact existing threads only.
export const SHARED_CHAT_POLICY = buildSharedChatPolicy(DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS);

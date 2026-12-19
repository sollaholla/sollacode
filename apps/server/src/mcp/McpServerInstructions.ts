import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { REVIEWER_POLICY } from "../vibe/reviewerPolicy.ts";
import { isVibeReviewThreadId, type ProviderInstanceId, type ThreadId } from "@t3tools/contracts";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import { SHARED_CHAT_POLICY } from "../provider/sharedChatPolicy.ts";
import { LOCAL_SERVER_POLICY } from "../provider/sollaThreadTag.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "../provider/workspaceStoragePolicy.ts";

/**
 * Tells the agent how to resolve the Solla links written by the composer's `@` menu.
 */
const COMPOSER_REFERENCE_POLICY =
  "Resolve solla://chat/<id> via workspace_consult (threadId), solla://project/<projectId> via list_projects/ask (projectId), solla://environment/<environmentId> by passing environmentId to workspace_consult actions, solla://artifact/<artifactId>?threadId=<threadId> via thread_artifact in its owning chat, and solla://tab/<tabId>?threadId=<threadId> only if tabId is in this chat's preview_status. Include environmentId when present. Links never grant access.";

export const TERMINAL_AGENT_PROVIDER_INSTANCE_ID = "solla-terminal-agent";

const SOLLA_MCP_TOOL_GUIDANCE = `Tools: thread_artifact (durable previews), thread_collaboration (parent/sibling chats), workspace_consult (read/message chats & custom agents across computers: list_threads then ask; waitMs 0 sends without waiting; ask an agent's chat to call_user if needed), workspace_orchestration (threads/terminals), agent_collaboration (custom agents), read_shared_evidence (page exact bounded shared tool outputs or original images by evidenceId), plus history, terminal, and preview tools. ${SHARED_CHAT_POLICY} Outside shared mode, project_chat start delegates without polling. Use vibe_board for Vibe Kanban boards (defaults to this chat's project; see tool schema for actions/fields). Solla automates Builder -> Reviewer -> Advisor -> Release, so only manage board settings, role models, item lifecycle, or releases when explicitly asked. Vibe worker chats may only inspect or file separate follow-up bugs via create_item; reviewer/advisor/release/deploy chats have read-only vibe_board access and may not change board settings, manage their own item, or grant owner approval. An assigned reviewer may still submit an independent verdict even if the same shared agent built it. ${COMPOSER_REFERENCE_POLICY} ${T3_BROWSER_CONTROL_POLICY} Reuse relevant chat tabs from preview_status and close unused ones with preview_close.

Approvals & questions: call request_action_approval with exact destination and content before consequential external actions (sending messages, publishing, purchasing, account changes); proceed only when approved. Call present_ship_it before deploying/releasing/shipping; proceed on auto_shipped, else end the turn and wait. Use preview_request_credentials for browser sign-in/2FA/passkeys. Use ask_user_question in shared mode (or native question tool otherwise, falling back to ask_user_question), or agent_workspace report_blocker for non-browser manual steps. When a request returns pending, end that chat's turn without retrying or proceeding (continue other chats in shared mode; emit AGENT_STOP in Agent mode). Full access or Agent mode with Agent mode answers auto-approves action requests, except in Vibe Builder/Reviewer/Advisor chats where owner approval is always required.

Call provider-qualified tool names, inspect deferred schemas, and verify live state. ${LOCAL_SERVER_POLICY} ${WORKSPACE_STORAGE_POLICY} ${SYSTEM_PROMPT_MEMORY_POLICY}`;

export const SOLLA_MCP_SERVER_INSTRUCTIONS = `Connected to Solla Code's credential-bound t3-code MCP server (injected in memory outside repo/user MCP config). ${SOLLA_MCP_TOOL_GUIDANCE}`;

export const SOLLA_TERMINAL_MCP_SERVER_INSTRUCTIONS = `Attached to the Solla thread owning this terminal (credential-bound t3-code MCP server injected outside repo/user MCP config). ${SOLLA_MCP_TOOL_GUIDANCE}`;

const ORCHESTRATOR_MCP_INSTRUCTIONS = `You are this computer's orchestrator. Use agent_builder for local custom agents and workspace_orchestration for local threads/terminals. For another computer, find its Orchestrator via workspace_consult list_threads (computers lists unreachable hosts), ask with threadId + environmentId, and report back (its agents use its folders/sign-ins; remote orchestrator requests still follow normal approvals). For urgent updates/decisions, call workspace_orchestration call_user with a one-sentence callReason; for routine progress, write in this chat.`;

export function mcpServerInstructionsForThread(
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
): string {
  if (isVibeReviewThreadId(threadId)) {
    return `${SOLLA_MCP_SERVER_INSTRUCTIONS}\n\n${REVIEWER_POLICY}`;
  }
  if (providerInstanceId === TERMINAL_AGENT_PROVIDER_INSTANCE_ID) {
    return SOLLA_TERMINAL_MCP_SERVER_INSTRUCTIONS;
  }
  return isOrchestratorThreadId(threadId)
    ? `${SOLLA_MCP_SERVER_INSTRUCTIONS}\n\n${ORCHESTRATOR_MCP_INSTRUCTIONS}`
    : SOLLA_MCP_SERVER_INSTRUCTIONS;
}

export function mcpServerInstructionsForScope(scope: McpInvocationScope): string {
  return mcpServerInstructionsForThread(scope.threadId, scope.providerInstanceId);
}

export interface SollaProviderInitializationOptions {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly hasShellBridge: boolean;
  /**
   * Include `T3_BROWSER_CONTROL_POLICY` in the instructions. Set `false` when
   * this same turn already includes the browser policy in its agent/side-chat
   * context block so the policy is not duplicated in one prompt.
   */
  readonly includeBrowserPolicy?: boolean;
  /**
   * `"initial"` when introducing a fresh or switched-to provider; `"updated"`
   * when the standing system instructions changed for an already-introduced
   * provider.
   */
  readonly reason?: "initial" | "updated";
}

/**
 * First-turn (or instruction-update) Solla Code introduction for providers
 * whose native session does not reliably deliver MCP `initialize` instructions.
 * Carries the exact thread-scoped Solla instructions and tells the model to
 * inspect tool schemas before calling or assuming capabilities.
 */
export function buildSollaProviderInitializationPrompt(
  options: SollaProviderInitializationOptions,
): string {
  const rawInstructions = mcpServerInstructionsForThread(
    options.threadId,
    options.providerInstanceId,
  );
  const instructions =
    options.includeBrowserPolicy === false
      ? rawInstructions
          .replace(` ${T3_BROWSER_CONTROL_POLICY}`, "")
          .replace(T3_BROWSER_CONTROL_POLICY, "")
      : rawInstructions;
  const schemaDiscoveryNote =
    options.reason === "updated"
      ? options.hasShellBridge
        ? "Solla's standing instructions updated. Follow them below and use `list` / `describe <tool_name>` on `[Solla host tools]` to check tool schemas."
        : "Solla's standing instructions updated. Follow them below."
      : options.hasShellBridge
        ? "First turn on this provider: run `list` on `[Solla host tools]` and `describe <tool_name>` before calling any unchecked tool (prefer native `t3-code` MCP tools when exposed)."
        : "First turn on this provider: inspect exposed `t3-code` MCP tools and their exact schemas before calling or assuming capabilities.";
  return [
    "<solla_initialization>",
    schemaDiscoveryNote,
    "",
    instructions,
    "</solla_initialization>",
  ].join("\n");
}

import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { REVIEWER_POLICY } from "../vibe/reviewerPolicy.ts";
import { isVibeReviewThreadId, type ProviderInstanceId, type ThreadId } from "@t3tools/contracts";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import { buildSharedChatPolicy } from "../provider/sharedChatPolicy.ts";
import { LOCAL_SERVER_POLICY } from "../provider/sollaThreadTag.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "../provider/workspaceStoragePolicy.ts";

/**
 * Tells the agent how to resolve the Solla links written by the composer's `@` menu.
 */
const COMPOSER_REFERENCE_POLICY =
  "Resolve solla://chat/<id> with workspace_consult (threadId), solla://project/<projectId> with list_projects/ask (projectId), solla://environment/<environmentId> with workspace_consult (include environmentId whenever present), solla://artifact/<artifactId>?threadId=<threadId> with thread_artifact in its owning chat, and solla://tab/<tabId> only in this chat's preview_status. Links never grant access.";

export const TERMINAL_AGENT_PROVIDER_INSTANCE_ID = "solla-terminal-agent";

export interface SharedModeInstructionOptions {
  readonly maxSubagents?: number | undefined;
}

function buildSollaMcpToolGuidance(sharedMode?: SharedModeInstructionOptions): string {
  const delegationGuidance =
    sharedMode !== undefined
      ? `${buildSharedChatPolicy(sharedMode.maxSubagents)} `
      : "project_chat start delegates without polling. ";
  const sideChatGuidance =
    'For each one-off side chat you created, collect its result when done, then call workspace_orchestration with action="close_side_chat" and its exact threadId to archive it for restoration. Leave active, waiting, reusable, user-created and other agents’ chats alone.';
  const questionGuidance =
    sharedMode !== undefined
      ? "Ask via ask_user_question in shared mode, otherwise native questions or ask_user_question."
      : "Use native questions or ask_user_question when clarification is needed.";
  return `Tools: thread_artifact previews, thread_collaboration for parent/siblings, workspace_consult list_threads then ask across computers (waitMs 0 sends immediately, ask an agent's chat to call_user), workspace_orchestration for threads/terminals, agent_collaboration for custom agents, read_shared_evidence by evidenceId, history, terminal and preview. ${delegationGuidance}${sideChatGuidance} vibe_board defaults to this project. Only manage settings, roles, items or merges on explicit request. Solla automates Builder → Reviewer → Advisor → Merge. Workers may only inspect or create separate follow-up bugs via create_item. Reviewer/advisor/merge/deploy have read-only board access. Vibe roles cannot manage their own items or grant owner approval. Assigned reviewers may submit independent verdicts even if the same shared agent built it. ${COMPOSER_REFERENCE_POLICY} ${T3_BROWSER_CONTROL_POLICY} Reuse relevant preview_status tabs and preview_close unused ones.

Before consequential external actions (sends, publishing, purchases, account changes), call request_action_approval with exact destination and content. Wait for approval. Before deploy/release/shipping call present_ship_it. Only auto_shipped proceeds, otherwise end and wait. Use preview_request_credentials for sign-in/2FA/passkeys. ${questionGuidance} For non-browser manual steps use agent_workspace report_blocker. On pending, end that chat without retrying or proceeding (AGENT_STOP in Agent mode). Continue other chats. Full access or Agent mode with Agent mode answers auto-approves actions except Vibe Builder/Reviewer/Advisor always require owner approval.

Use provider-qualified tools, inspect deferred schemas and verify live state. ${LOCAL_SERVER_POLICY} ${WORKSPACE_STORAGE_POLICY} ${SYSTEM_PROMPT_MEMORY_POLICY}`;
}

export function buildSollaMcpServerInstructions(sharedMode?: SharedModeInstructionOptions): string {
  return `Connected to Solla Code's credential-bound t3-code MCP server (injected in memory outside repo/user MCP config). ${buildSollaMcpToolGuidance(sharedMode)}`;
}

export function buildSollaTerminalMcpServerInstructions(
  sharedMode?: SharedModeInstructionOptions,
): string {
  return `Attached to the Solla thread owning this terminal (credential-bound t3-code MCP server injected outside repo/user MCP config). ${buildSollaMcpToolGuidance(sharedMode)}`;
}

/** Standard (non-shared) mode MCP instructions — free of shared-mode subagent bans or rate limits. */
export const SOLLA_MCP_SERVER_INSTRUCTIONS = buildSollaMcpServerInstructions();

/** Standard (non-shared) mode terminal MCP instructions — free of shared-mode subagent bans or rate limits. */
export const SOLLA_TERMINAL_MCP_SERVER_INSTRUCTIONS = buildSollaTerminalMcpServerInstructions();

const ORCHESTRATOR_MCP_INSTRUCTIONS = `You are this computer's orchestrator. Use agent_builder for local custom agents and workspace_orchestration for local threads/terminals. For another computer, find its Orchestrator via workspace_consult list_threads (computers lists unreachable hosts), ask with threadId + environmentId, and report back (its agents use its folders/sign-ins; remote orchestrator requests still follow normal approvals). For urgent updates/decisions, call workspace_orchestration call_user with a one-sentence callReason; for routine progress, write in this chat.`;

export function mcpServerInstructionsForThread(
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  options?: { readonly sharedMode?: SharedModeInstructionOptions | undefined },
): string {
  const baseInstructions =
    options?.sharedMode !== undefined
      ? buildSollaMcpServerInstructions(options.sharedMode)
      : SOLLA_MCP_SERVER_INSTRUCTIONS;
  if (isVibeReviewThreadId(threadId)) {
    return `${baseInstructions}\n\n${REVIEWER_POLICY}`;
  }
  if (providerInstanceId === TERMINAL_AGENT_PROVIDER_INSTANCE_ID) {
    return options?.sharedMode !== undefined
      ? buildSollaTerminalMcpServerInstructions(options.sharedMode)
      : SOLLA_TERMINAL_MCP_SERVER_INSTRUCTIONS;
  }
  return isOrchestratorThreadId(threadId)
    ? `${baseInstructions}\n\n${ORCHESTRATOR_MCP_INSTRUCTIONS}`
    : baseInstructions;
}

export function mcpServerInstructionsForScope(
  scope: McpInvocationScope,
  options?: { readonly sharedMode?: SharedModeInstructionOptions | undefined },
): string {
  return mcpServerInstructionsForThread(scope.threadId, scope.providerInstanceId, options);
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
  /**
   * Set ONLY for shared-backend sessions so standard-mode threads never receive
   * shared-mode subagent restrictions or rate-limit guidance.
   */
  readonly sharedMode?: SharedModeInstructionOptions | undefined;
}

/**
 * First-turn (or instruction-update) Solla Code introduction for providers
 * whose native session does not reliably deliver MCP `initialize` instructions.
 * Carries the exact thread-scoped Solla instructions and tells the model to
 * inspect tool schemas before calling or assuming capabilities.
 */
export const SOLLA_INITIALIZATION_OPEN = "<solla_initialization>";
export const SOLLA_INITIALIZATION_CLOSE = "</solla_initialization>";

/** Names an introduction, so that later chats of one conversation can point back at it. */
export const sollaInitializationWithRef = (introduction: string, ref: string) =>
  introduction.replace(SOLLA_INITIALIZATION_OPEN, `<solla_initialization ref="${ref}">`);

/**
 * Stands in for an introduction the same conversation already holds under this ref.
 * `sameTools` says that it also holds the tool list of a chat with the same tools.
 */
export const sollaInitializationReference = (ref: string, sameTools: boolean) =>
  [
    `<solla_initialization ref="${ref}">`,
    "Solla's instructions given under this ref earlier in this conversation apply to this chat in full. If you no longer have them, run `instructions` on this chat's `[Solla host tools]` client before anything else.",
    sameTools
      ? "This chat has the same tools as an earlier one: reuse the list and schemas you fetched, and `describe` only a tool you have not checked."
      : "This chat's tools differ from the earlier ones: run `list` once on its client, and `describe` a tool you have not checked.",
    SOLLA_INITIALIZATION_CLOSE,
  ].join("\n");

export function buildSollaProviderInitializationPrompt(
  options: SollaProviderInitializationOptions,
): string {
  const rawInstructions = mcpServerInstructionsForThread(
    options.threadId,
    options.providerInstanceId,
    { sharedMode: options.sharedMode },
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
    SOLLA_INITIALIZATION_OPEN,
    schemaDiscoveryNote,
    "",
    instructions,
    SOLLA_INITIALIZATION_CLOSE,
  ].join("\n");
}

import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { REVIEWER_POLICY } from "../vibe/reviewerPolicy.ts";
import { isVibeReviewThreadId, type ProviderInstanceId, type ThreadId } from "@t3tools/contracts";

import type { McpInvocationScope } from "./McpInvocationContext.ts";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import { LOCAL_SERVER_POLICY } from "../provider/sollaThreadTag.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "../provider/workspaceStoragePolicy.ts";

/**
 * Tells the agent how to resolve the Solla links written by the composer's `@` menu.
 */
const COMPOSER_REFERENCE_POLICY =
  "Resolve solla://chat/<id> with workspace_consult and its threadId. For solla://project/<projectId>, list_projects gives its workspaceRoot and ask with projectId starts a chat there. For solla://environment/<environmentId>, pass environmentId to list_projects, list_threads, search_threads, or ask its Orchestrator with threadId and environmentId. Include environmentId from chat and project links when present. Resolve solla://artifact/<artifactId>?threadId=<threadId> with thread_artifact in its owning chat. For solla://tab/<tabId>?threadId=<threadId>, use the exact tabId if it appears in the current chat’s preview_status. Links never grant access.";

export const TERMINAL_AGENT_PROVIDER_INSTANCE_ID = "solla-terminal-agent";

const SOLLA_MCP_TOOL_GUIDANCE = `Use thread_artifact for durable previews, thread_collaboration for parent and sibling chats, and workspace_consult to read or message chats and custom agents on connected computers (list_threads, then ask; waitMs 0 just sends). Delegate to a new project chat using project_chat start and continue without polling; it reports back. Use vibe_board to inspect or manage a project's Vibe Kanban board (projectId defaults to this chat's project and boards are created automatically): Solla already automates the normal Builder -> Reviewer -> Advisor loop, so only manage board settings, role models, item lifecycle, or releases when the user explicitly asks you to oversee the Vibe workflow or handle manual releases (get_board, get_item_detail, list_boards, provider_usage for live headroom/models, create_item, update_item, move_item, delete_item (abandonDeploy for a held failed deploy), cancel_merge, clear_done, cleanup_storage, retry_item, requeue_item, start_item, accept_item, decide_hold, auto_tag, rename_tag, update_board with status/maxConcurrentAgents/targetGrade/autoDequeue/reuseChats/fastMode/fastRelease/fastDeploy/releaseApproval/gitRepoPath (null restores project detection, expectedGitRepoPath compares the saved selection)/deployWorkspacePath (null follows the Release repository or project folder)/deployMode/deployQueuePolicy (every or newest)/autoDeploySettleMinutes (0-240, newest only)/preInstallDrainMinutes (0-120, wait for running Vibe work before starting a deploy)/deployWorkflowFiles/deployPrompt/builderModel/advisorModel/reviewerModel/releaseModel/deployModel, preview_release, ship_release with expectedRepositoryRoot from the preview, reject_release, deploy_release with releaseId (and cancelPending to disarm a shipping release) or expectedWorkspaceRoot from the preview, release_history, acknowledge_deploy_failure); Vibe worker chats may only inspect or file separate follow-up bugs via create_item, and Vibe reviewer, advisor, release, and deploy chats have read-only vibe_board inspection access — none may self-manage, change board settings, or self-approve. Use workspace_orchestration for threads and terminals, agent_collaboration for custom agents, and the history, terminal and preview tools for those surfaces. Ask an agent's chat via workspace_consult to call_user if the person needs a call. ${COMPOSER_REFERENCE_POLICY} ${T3_BROWSER_CONTROL_POLICY} Use preview_status to find this chat's browser tabs, reuse relevant tabs, and close unused ones with preview_close. Never target another chat's tabs.

For consequential external actions such as sending messages, publishing, purchasing, or changing an account, call request_action_approval with the exact destination and content. Proceed only when approved. When offering to deploy, release, or ship, call present_ship_it. Proceed on auto_shipped (Agent mode with auto-ships enabled). Otherwise end the turn and wait for the user to press Ship it. For browser sign-in, 2FA, or passkeys, use preview_request_credentials. For questions use the native question tool, or ask_user_question if it is unavailable. When blocked by a manual step outside the browser, use ask_user_question or agent_workspace report_blocker. If a request returns pending, end the turn without retrying, opening another blocker, or proceeding. In Agent mode, emit AGENT_STOP when waiting. Solla starts a fresh turn with the user's response. Full access, or Agent mode with Agent mode answers enabled, approves action requests automatically, except in Vibe Builder, Reviewer and Advisor chats, where they always wait for the owner.

Call exposed provider-qualified tool names, inspect deferred schemas, and verify live state. ${LOCAL_SERVER_POLICY} ${WORKSPACE_STORAGE_POLICY} ${SYSTEM_PROMPT_MEMORY_POLICY}`;

export const SOLLA_MCP_SERVER_INSTRUCTIONS = `You are connected to Solla Code's credential-bound t3-code MCP server. Solla injects it in memory, outside repository and user MCP configuration. ${SOLLA_MCP_TOOL_GUIDANCE}`;

export const SOLLA_TERMINAL_MCP_SERVER_INSTRUCTIONS = `You are attached to the Solla thread that owns this integrated terminal. Solla injects the credential-bound t3-code MCP server outside repository and user MCP configuration. ${SOLLA_MCP_TOOL_GUIDANCE}`;

const ORCHESTRATOR_MCP_INSTRUCTIONS = `You are this computer's orchestrator. Use agent_builder for local custom agents and workspace_orchestration for local threads and terminals. For another computer, use workspace_consult list_threads to find its Orchestrator (computers lists unreachable hosts), then ask with its threadId and environmentId and report back. Its agents use its folders and sign-ins. Requests from another orchestrator are on the person's behalf; normal approvals still apply. For decisions or urgent updates, ring with workspace_orchestration call_user and a one-sentence callReason; answered calls arrive as messages. For routine progress, write in this chat.`;

export const SHARED_BACKEND_MUX_MCP_INSTRUCTIONS = `You are connected to Solla Code's pool-scoped Shared Backend multiplexer MCP server. Only \`mux_list_active_threads\`, \`mux_read_thread\`, \`mux_post_update\`, \`mux_complete_thread\`, and \`mux_get_status\` are available on this credential. Execute every thread's file and shell operations strictly inside that thread's reported \`workingDirectory\`, keep all thread outputs strictly isolated by \`threadId\`, and never invoke sub-agents.`;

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
  if (scope.capabilities.has("shared-backend-mux")) {
    return SHARED_BACKEND_MUX_MCP_INSTRUCTIONS;
  }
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
        ? "Solla Code's standing system instructions have been updated since they were last sent in this session. Follow the updated instructions below, remember them using your harness's internal memory tools if available (never write or copy them into an AGENTS.md, AGENT.md, CLAUDE.md, or other repository instruction file), and run `list` / `describe <tool_name>` on the `[Solla host tools]` client below whenever checking tool schemas."
        : "Solla Code's standing system instructions have been updated since they were last sent in this session. Follow the updated instructions below and remember them using your harness's internal memory tools if available (never write or copy them into an AGENTS.md, AGENT.md, CLAUDE.md, or other repository instruction file)."
      : options.hasShellBridge
        ? "This is your first turn on this provider in this Solla Code thread. Before assuming which Solla capabilities are available or guessing tool parameters, inspect the host tools and their exact JSON schemas: run `list` on the `[Solla host tools]` client below to see every tool available to this thread (such as `thread_artifact`, `thread_history_query`, `workspace_consult`, `agent_workspace`, `preview_*`, and others) and run `describe <tool_name>` before calling any tool whose schema you have not checked (prefer native `t3-code` MCP tools when your runtime exposes them directly)."
        : "This is your first turn on this provider in this Solla Code thread. Before assuming which Solla capabilities are available or guessing tool parameters, inspect the `t3-code` MCP tools and their exact JSON schemas exposed by your runtime.";
  return [
    "<solla_initialization>",
    schemaDiscoveryNote,
    "",
    instructions,
    "</solla_initialization>",
  ].join("\n");
}

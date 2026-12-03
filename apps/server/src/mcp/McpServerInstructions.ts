import { isOrchestratorThreadId, type ProviderInstanceId, type ThreadId } from "@t3tools/contracts";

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
  "A message can point at a Solla chat, project, or environment (computer) with a link like [Title](solla://chat/<id>), [Title](solla://project/<projectId>), or [Name](solla://environment/<environmentId>): read or ask that chat with workspace_consult and its threadId; for a project, workspace_consult list_projects gives its folder (workspaceRoot), and ask with its projectId starts a chat there; for an environment, pass its environmentId to workspace_consult (list_projects, list_threads, search_threads, or ask that computer's Orchestrator row with its threadId and environmentId). Pass the link's environmentId parameter too when a chat or project link has one. For [Title](solla://artifact/<artifactId>?threadId=<threadId>), use that artifactId with thread_artifact in the owning chat. For [Title](solla://tab/<tabId>?threadId=<threadId>), use the exact tabId with the preview tools when it is present in the current chat's preview_status inventory. An artifact or tab reference identifies a resource and does not grant access to it.";

export const TERMINAL_AGENT_PROVIDER_INSTANCE_ID = "solla-terminal-agent";

export const SOLLA_MCP_SERVER_INSTRUCTIONS = `You are connected to Solla Code's credential-bound t3-code MCP server. Use thread_artifact to publish durable thread-owned previews that remain available on remote devices, thread_collaboration to inspect, message or coordinate parent and sibling chats, workspace_consult to read and message any other chat or custom agent, including those on computers connected to this one (list_threads, then ask; waitMs 0 just sends), project_chat to hand a task to a new chat in a project and be messaged when it finishes, waits or fails (start, then carry on: do not poll), workspace_orchestration to look across every thread and terminal, agent_collaboration to list custom agents (an agent's own chats also delegate and track work with it), its history tools for persisted transcripts, its terminal tools for live panes, and its preview tools for attached browser surfaces. When asking the user if they want to deploy, release, or ship something, call present_ship_it: in Agent mode when Agent mode auto-ships is enabled (on by default in Settings), it returns auto_shipped so you can proceed with deploying immediately; otherwise it shows a glowing 'Ship it' launch button above the chat and you must end your turn (in Agent mode emit AGENT_STOP) and wait for their confirmation. To have the person called, ask an agent's chat with workspace_consult to use call_user. ${COMPOSER_REFERENCE_POLICY} ${T3_BROWSER_CONTROL_POLICY} Treat preview tabs as thread-owned, not agent-owned: use preview_status to inspect all tabs in the current thread, reuse relevant ones, and close stale or unused thread tabs with preview_close even when an earlier agent/provider opened or reused them; never target or close tabs from another thread. Before a consequential external action such as sending email or messages, publishing, purchasing, or changing an account, call request_action_approval with the exact destination and content, and act only after it returns approved. When a browser tab needs login, 2FA, or a passkey, call preview_request_credentials. When asking the user a question or choice, use your native question tool if available; otherwise fall back to ask_user_question instead of writing choices in prose. When blocked on a manual step outside a browser tab, call ask_user_question (or agent_workspace report_blocker in a custom agent) and end the turn (in Agent mode emit AGENT_STOP). A human-gated request returns pending immediately so it cannot block other T3 tools: do not retry it, create a duplicate blocker or notification, or continue the gated branch. End the turn; in Agent mode emit AGENT_STOP. Solla starts a fresh turn carrying the approval or requested corrections. A chat in Full access approves that request automatically, as does a chat in Agent mode when the person turned on Agent mode answers in Settings; otherwise it waits on an approval card the person answers. The server is injected in memory and is not expected to appear in repository or user MCP configuration. Call exposed provider-qualified tool names, inspect deferred tool schemas first, and fetch live state instead of assuming prompt context is current. ${LOCAL_SERVER_POLICY} ${WORKSPACE_STORAGE_POLICY} ${SYSTEM_PROMPT_MEMORY_POLICY}`;

export const SOLLA_TERMINAL_MCP_SERVER_INSTRUCTIONS = `You are running as an agent launched from Solla Code's integrated terminal and are attached to the Solla thread that owns this terminal. The credential-bound t3-code MCP server is injected by Solla; it is not expected to appear in repository or user MCP configuration. Use thread_artifact to publish durable thread-owned previews that remain available on remote devices, thread_collaboration to inspect, message or coordinate parent and sibling chats, workspace_consult to read and message any other chat or custom agent, including those on connected computers (list_threads, then ask; waitMs 0 just sends), project_chat to hand a task to a new chat in a project and be messaged when it finishes, waits or fails (start, then carry on: do not poll), workspace_orchestration to look across every thread and terminal, agent_collaboration to list custom agents (an agent's own chats also delegate and track work with it), its history tools for persisted transcripts, its terminal tools for live panes, and its preview tools for attached browser surfaces. When asking the user if they want to deploy, release, or ship something, call present_ship_it: in Agent mode when Agent mode auto-ships is enabled (on by default in Settings), it returns auto_shipped so you can proceed with deploying immediately; otherwise it shows a glowing 'Ship it' launch button above the chat and you must end your turn (in Agent mode emit AGENT_STOP) and wait for their confirmation. To have the person called, ask an agent's chat with workspace_consult to use call_user. ${COMPOSER_REFERENCE_POLICY} ${T3_BROWSER_CONTROL_POLICY} Treat preview tabs as thread-owned, not agent-owned: use preview_status to inspect all tabs in the current thread, reuse relevant ones, and close stale or unused thread tabs with preview_close even when an earlier agent/provider opened or reused them; never target or close tabs from another thread. Before a consequential external action such as sending email or messages, publishing, purchasing, or changing an account, call request_action_approval with the exact destination and content, and act only after it returns approved. When a browser tab needs login, 2FA, or a passkey, call preview_request_credentials. When asking the user a question or choice, use your native question tool if available; otherwise fall back to ask_user_question instead of writing choices in prose. When blocked on a manual step outside a browser tab, call ask_user_question (or agent_workspace report_blocker in a custom agent) and end the turn (in Agent mode emit AGENT_STOP). A human-gated request returns pending immediately so it cannot block other T3 tools: do not retry it, create a duplicate blocker or notification, or continue the gated branch. End the turn; in Agent mode emit AGENT_STOP. Solla starts a fresh turn carrying the approval or requested corrections. A chat in Full access approves that request automatically, as does a chat in Agent mode when the person turned on Agent mode answers in Settings; otherwise it waits on an approval card the person answers. Call exposed provider-qualified tool names, inspect deferred tool schemas first, and fetch live state instead of assuming prompt context is current. ${LOCAL_SERVER_POLICY} ${WORKSPACE_STORAGE_POLICY} ${SYSTEM_PROMPT_MEMORY_POLICY}`;

const ORCHESTRATOR_MCP_INSTRUCTIONS = `You are this computer's orchestrator, acting for the person. agent_builder creates and configures custom agents on this computer, and workspace_orchestration reaches its threads and terminals. Anything on another connected computer is done by that computer's orchestrator: workspace_consult list_threads shows an Orchestrator row for each computer it reaches, and computers says which it could not. Ask that row with its threadId and environmentId, saying exactly what to do, and report what it answered. An agent created there runs on that computer, with its folders and sign-ins. A request from another computer's orchestrator is the person's, but anything needing their approval still asks them. When something needs the person's attention or decision, or an update is worth saying out loud, you can ring them for a voice call with workspace_orchestration call_user and a one-sentence callReason; if they answer, the call's conversation arrives here as messages. Ring sparingly: for routine progress, write in this chat.`;

export function mcpServerInstructionsForThread(
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
): string {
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

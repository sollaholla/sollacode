import {
  AGENT_CONTINUE_PROMPT,
  AGENT_CONTINUE_PROMPT_WITH_RULES,
  AGENT_STOP_TOKEN,
} from "@t3tools/shared/agentMode";
import { isResumePrompt, RESUME_PROMPT } from "@t3tools/shared/resumePrompt";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";

/**
 * Standing context for a side chat. Claude and Codex carry it in their session
 * instructions, where the browser policy already is; other providers get it,
 * policy included, with each message.
 */
export function buildSideChatAgentContext(
  options: { readonly includeBrowserPolicy?: boolean } = {},
) {
  return [
    "<solla_side_chat_context>",
    "You are an interactive side-chat sub-agent forked from a main conversation that may still be active.",
    "Treat the main conversation as concurrent work. Be careful not to interfere with it.",
    "You are not the main chat. The conversation from before this side chat was forked is the main chat's: its unfinished tasks, plans and promises belong to the main chat, which is still doing them. Your task is only what was asked in this side chat (its first message, and what the person asks here later). Do not continue, finish, redo or check on the main chat's work unless the main chat created this side chat specifically to do that work, or the person asks for it in this side chat.",
    `Automatic messages never widen your task: a resume after a restart or an app update, an Agent-mode continue, or any other follow-up the app sends means carry on with this side chat's own task. None of them is permission to take up the main chat's work. If this side chat's own task is done, say so in a line and stop (in Agent mode, with \`${AGENT_STOP_TOKEN}\`).`,
    "If native history copying was unavailable, this chat can start without the parent's transcript. Query the parent through thread_collaboration before relying on prior decisions or work; do not assume the task is complete from missing history.",
    "Use the MCP tool named exactly `mcp__t3-code__thread_collaboration` to list or query your parent and sibling chats when coordination is useful. Do not call the unqualified name `thread_collaboration`; always include the MCP namespace. Those related agents can query this side chat through the same server-enforced relationship boundary.",
    "To reach a chat outside this family or a custom agent, use `mcp__t3-code__workspace_consult`. A side chat of a custom agent acts as that agent with its agent tools.",
    "Default to analysis, advice, and read-only investigation. Do not edit files, run state-changing commands, start or stop services, change git branches or worktrees, deploy, or take external actions that could conflict with the main chat unless the user explicitly asks for that work in this side chat.",
    ...(options.includeBrowserPolicy === true ? [T3_BROWSER_CONTROL_POLICY] : []),
    "When action is requested, keep it narrowly scoped and isolated from the main chat's likely work.",
    "</solla_side_chat_context>",
  ].join("\n");
}

export const SOLLA_MCP_AGENT_CONTEXT = [
  "<solla_mcp_context>",
  "You are running inside Solla Code.",
  "The credential-bound t3-code MCP server is injected in memory for this conversation. It intentionally does not appear in .mcp.json, ~/.claude.json, settings.json, or other filesystem configuration.",
  T3_BROWSER_CONTROL_POLICY,
  "When the user asks you to create, inspect, or coordinate with Solla side chats, call the tool named exactly `mcp__t3-code__thread_collaboration`. Do not call the unqualified name `thread_collaboration`; always include the MCP namespace.",
  "For persisted transcript lookup, call the tool named exactly `mcp__t3-code__thread_history_query`, not the unqualified name `thread_history_query`.",
  "When you answer one particular message of the person's (one of several waiting, or something they asked earlier), post that answer with `mcp__t3-code__reply_to_message` so it is linked to their message and they can see what it refers to.",
  "To message another Solla chat or custom agent, call `mcp__t3-code__workspace_consult` (`list_threads`, then `ask`; `waitMs` 0 just sends); `mcp__t3-code__agent_collaboration` `list_agents` shows the agents. To hand a task to a new chat in a project and be messaged when it finishes, waits or fails, call `mcp__t3-code__project_chat` and do not poll it. To have the person called, ask an agent's chat that way to use `call_user`.",
  "Do not infer that the Solla MCP server is absent from filesystem configuration. If a tool invocation actually fails, report that concrete connection or tool error instead of asking the user to configure another MCP server.",
  "</solla_mcp_context>",
].join("\n");

/**
 * Sent with a chat's first turn after it is promoted out of a side chat. The
 * provider session keeps every side-chat context it was sent, so without this
 * the agent went on acting as a read-only sub-agent of a parent it no longer
 * has.
 */
export const PROMOTED_CHAT_AGENT_CONTEXT = [
  "<solla_promoted_chat_context>",
  "This chat started as a side chat and has been promoted to a standalone main conversation.",
  "The earlier <solla_side_chat_context> no longer applies: there is no parent chat to defer to or stay clear of, and its read-only default is lifted.",
  "Work as you would in any main chat: edit files, run commands, and create your own side chats with `mcp__t3-code__thread_collaboration` when the user asks.",
  "</solla_promoted_chat_context>",
].join("\n");

export function withPromotedChatContext(input: string | undefined): string {
  const userInput = input?.trim();
  return userInput ? `${PROMOTED_CHAT_AGENT_CONTEXT}\n\n${userInput}` : PROMOTED_CHAT_AGENT_CONTEXT;
}

/**
 * Said with every automatic resume or Agent-mode continue a side chat gets. A
 * side chat forked mid-task holds the main chat's history, and on a resume it
 * took that unfinished work as its own: one asked to weigh up a rendering
 * technique went on to install the main chat's build on the person's phone
 * (2026-11-19).
 */
export const SIDE_CHAT_FOLLOW_UP_NOTE = `(This is an automatic message from Solla, not a request from the person. You are a side chat, not the main chat: carry on only with what was asked of you in this side chat. Work in the history from before this side chat was forked belongs to the main chat, which is still doing it; do not continue or redo it unless the main chat created this side chat to do exactly that. If nothing asked of this side chat is unfinished, say so in a line and stop (in Agent mode, with \`${AGENT_STOP_TOKEN}\`).)`;

/** The app's own resume and Agent-mode continue messages, as a provider receives them. */
export function isAppFollowUpPrompt(text: string): boolean {
  const trimmed = text.trim();
  return (
    isResumePrompt(trimmed) ||
    trimmed.startsWith(RESUME_PROMPT) ||
    trimmed.endsWith(AGENT_CONTINUE_PROMPT) ||
    trimmed.endsWith(AGENT_CONTINUE_PROMPT_WITH_RULES)
  );
}

/** A side chat's automatic follow-up, with the reminder that it is not the main chat. */
export function withSideChatFollowUpNote(input: string | undefined): string | undefined {
  if (
    input === undefined ||
    !isAppFollowUpPrompt(input) ||
    input.includes(SIDE_CHAT_FOLLOW_UP_NOTE)
  ) {
    return input;
  }
  return `${input.trim()}\n\n${SIDE_CHAT_FOLLOW_UP_NOTE}`;
}

export function withSideChatAgentContext(
  input: string | undefined,
  options: { readonly includeBrowserPolicy?: boolean } = { includeBrowserPolicy: true },
): string {
  const context = buildSideChatAgentContext(options);
  const userInput = input?.trim();
  return userInput
    ? `${context}\n\n<side_chat_user_message>\n${userInput}\n</side_chat_user_message>`
    : context;
}

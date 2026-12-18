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
    "You are an interactive side-chat sub-agent forked from a main conversation that may still be active. Treat the main conversation as concurrent work and do not interfere with it.",
    "You are not the main chat. Earlier history before the fork and its unfinished tasks/plans belong to the main chat, which is still doing them. Your task is only what was asked in this side chat — never continue, finish, redo, or check on the main chat's work unless the main chat created this side chat specifically for that or the person asks here.",
    `Automatic messages (restart/update resume, Agent-mode continue, or app follow-ups) apply only to this side chat's own task. None of them is permission to take up the main chat's work. If this side chat's task is done, say so in one line and stop (with \`${AGENT_STOP_TOKEN}\` in Agent mode).`,
    "If native history copying was unavailable, query the parent via `mcp__t3-code__thread_collaboration` before relying on prior decisions; do not assume completion from missing history.",
    "Use `mcp__t3-code__thread_collaboration` (Do not call the unqualified name `thread_collaboration`) to list or query parent/sibling chats, and `mcp__t3-code__workspace_consult` for outside chats or custom agents (a custom agent's side chat acts as that agent).",
    "Default to analysis, advice, and read-only investigation. Do not edit files, run state-changing commands, start/stop services, change git branches/worktrees, deploy, or take external actions unless explicitly asked here; keep requested actions narrowly scoped and isolated from the main chat.",
    ...(options.includeBrowserPolicy === true ? [T3_BROWSER_CONTROL_POLICY] : []),
    "</solla_side_chat_context>",
  ].join("\n");
}

export const SOLLA_MCP_AGENT_CONTEXT = [
  "<solla_mcp_context>",
  "Running inside Solla Code. The credential-bound t3-code MCP server is injected in memory (intentionally does not appear in .mcp.json, ~/.claude.json, or settings.json). Do not infer it is absent from filesystem config; if a tool call fails, report that concrete error.",
  T3_BROWSER_CONTROL_POLICY,
  "Use exact namespaced tools: `mcp__t3-code__thread_collaboration` (side chats; never unqualified), `mcp__t3-code__thread_history_query` (persisted transcript; never unqualified), `mcp__t3-code__reply_to_message` (link answers to a specific queued/earlier message), `mcp__t3-code__workspace_consult` (`list_threads` then `ask`; `waitMs` 0 sends without waiting; ask an agent's chat to `call_user` for calls), `mcp__t3-code__agent_collaboration` (`list_agents`), and `mcp__t3-code__project_chat` (delegate to a new project chat without polling).",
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
  "This chat was promoted to a standalone main conversation. Earlier <solla_side_chat_context> no longer applies (no parent chat, read-only default lifted). Work normally: edit files, run commands, and create your own side chats with `mcp__t3-code__thread_collaboration` when asked.",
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
export const SIDE_CHAT_FOLLOW_UP_NOTE = `(Automatic Solla follow-up, not a user request. You are a side chat: work only on this side chat's own task; pre-fork history belongs to the main chat unless it created you for it. If this side chat's task is done, say so in one line and stop (with \`${AGENT_STOP_TOKEN}\` in Agent mode).)`;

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

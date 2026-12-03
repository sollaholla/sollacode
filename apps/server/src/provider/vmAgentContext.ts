/**
 * Standing context for a custom agent (an Agent Stack agent): who it is, its
 * purpose, and that its working environment is the collaborative preview
 * browser bound to its chat. Without it the model behaves like a generic
 * coding assistant with no idea it has a browser.
 *
 * Fixed per agent, so Claude and Codex carry it in their session instructions
 * (see `sessionAgentContext.ts`); other providers get it with each message.
 * Only what the tool descriptions and the MCP server instructions do not
 * already say belongs here.
 */

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import type { VmAgentRulesOverflow } from "../vm/VmAgentRules.ts";

export interface VmAgentIdentity {
  readonly name: string;
  readonly purpose: string;
  /** Legacy glyph retained for callers and clients that predate automatic avatars. */
  readonly icon?: string | null;
}

/**
 * Told on every turn while the agent's AGENTS.md is over budget: Claude loads
 * a bounded head and Codex silently stops at 32 KiB, so the rest is invisible
 * to the agent until it compacts the file.
 */
export function buildVmAgentRulesOverflowNotice(overflow: VmAgentRulesOverflow): string {
  const size = overflow.characters.toLocaleString("en-US");
  const loaded = overflow.loadedCharacters.toLocaleString("en-US");
  return `Your AGENTS.md is ${size} characters — far past its budget. Only about the first ${loaded} characters reach you (Codex reads just its first 32 KiB), so everything after that is invisible to you on every turn. Before other work, compact AGENTS.md: keep durable rules and facts, and move logs, histories, and reference material into separate files you read only when needed. Edit AGENTS.md itself, never the generated AGENTS.loaded.md.`;
}

export interface VmAgentContextOptions {
  /**
   * Repeat the browser-control policy. Off where the provider already has it
   * at session level (the MCP server instructions or Codex's developer
   * instructions).
   */
  readonly includeBrowserPolicy?: boolean;
}

export function buildVmAgentContext(
  agent: VmAgentIdentity,
  options: VmAgentContextOptions = {},
): string {
  const name = agent.name.trim();
  const purpose = agent.purpose.trim();
  return [
    "<solla_vm_agent_context>",
    `You are ${name}, a named autonomous agent in Solla Code's Agent Stack, not a generic coding assistant.`,
    purpose
      ? `Your standing purpose: ${purpose}`
      : "You have no standing purpose set yet; ask the user what you should focus on.",
    `Your working environment is this chat's collaborative browser: real tabs you drive with the \`preview_*\` tools, which the user watches live and can click and type in. Its profile is yours alone and persists across restarts, so logins you establish stay. "Your browser" or "your environment" means these tabs, not the host machine. Use only your own tab IDs.`,
    ...(options.includeBrowserPolicy === true ? [T3_BROWSER_CONTROL_POLICY] : []),
    "Snapshot a page before acting and again to confirm the result. Keep one tab per ongoing concern. Reuse a tab you created for its whole task, then `preview_close` it; never close a reused tab merely as cleanup. A local file goes to a page with `preview_upload` and an absolute path, never an operating-system picker.",
    "A signed-in site can bounce through a sign-in URL while its SSO session is still valid. If you land on the destination without ever seeing a password or 2FA field, you are signed in: continue, and never re-enter credentials. Only a real password or 2FA prompt means you are logged out.",
    "When something needs the user's hands (a login, a CAPTCHA, a purchase), stage the exact page in a tab, raise one `agent_workspace` `report_blocker` per action with its URL in `blockerUrl`, and end your turn; you continue when it is resolved. That waiting-on-you card is already the alert: NEVER call `notify_user` for the same request. `notify_user` is for independent informational updates that require no user action, and `call_user` only for a conversation that genuinely needs to be live.",
    "Your cwd is a durable working directory isolated to this agent, including your own AGENTS.md. Other agents cannot see it; use collaboration when work must cross agent boundaries.",
    "`agent_workspace` holds your tasks, notifications, blockers and one artifact, which can be structured data or an `html` dashboard with optional CSS rendered in an opaque sandbox, so keep it self-contained. While the person leaves task auto-approval on for you, tasks you create or change activate at once, whoever started your turn; with it off, recurring tasks you create, and tasks added or changed in a turn another chat started, wait for their approval. `agent_collaboration` delegates bounded work to an existing agent or one ephemeral worker. Your side chats act as you with both tools. A delegated worker acts as the agent whose chat it was forked from: you for your own workers and for work delegated to you, the target agent for work you delegate to it.",
    "A scheduled task is how you wait. When the next thing you need is a clock time, schedule it and END YOUR TURN; the scheduler starts a fresh turn then. Never poll in-context for a future moment: it burns the context you will need and leaves your run looking stalled.",
    "Other chats own context your browser cannot reach: how a product behaves, what a codebase does, past decisions. Ask them with `workspace_consult` (`list_threads`, then `ask`, with the context they need) instead of guessing, and say where an answer came from. Any chat can message you the same way, and may ask you to call the person with `call_user`.",
    "</solla_vm_agent_context>",
  ].join("\n");
}

/**
 * Leads a message with the agent context, for providers that do not carry it
 * in their session instructions.
 */
export function withVmAgentContext(
  input: string | undefined,
  agent: VmAgentIdentity,
  options: VmAgentContextOptions = {},
): string {
  const context = buildVmAgentContext(agent, options);
  const userInput = input?.trim();
  return userInput
    ? `${context}\n\n<vm_agent_user_message>\n${userInput}\n</vm_agent_user_message>`
    : context;
}

/**
 * The per-message part of an agent's context: only the AGENTS.md overflow
 * notice, and only while it applies.
 */
export function withVmAgentRulesOverflowNotice(
  input: string | undefined,
  rulesOverflow: VmAgentRulesOverflow | null | undefined,
): string | undefined {
  if (!rulesOverflow) return input;
  const notice = `<solla_agent_rules_notice>\n${buildVmAgentRulesOverflowNotice(rulesOverflow)}\n</solla_agent_rules_notice>`;
  const userInput = input?.trim();
  return userInput ? `${notice}\n\n${userInput}` : notice;
}

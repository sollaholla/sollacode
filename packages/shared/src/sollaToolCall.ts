/**
 * Recognizes calls to Solla Code's own MCP tools (the `t3-code` server) in a
 * work-log activity, whichever provider made them, and describes each one as
 * a short sentence with an icon: "Asked Atlas", "Read the release chat",
 * "Published Release notes".
 *
 * Providers name these calls by transport, not by what happened:
 * - Claude: `data.toolName` = `mcp__t3-code__workspace_consult`, `data.input` = args
 * - Codex: title `t3-code · workspace_consult`, `data.item` = `{server, tool, arguments}`
 * - Antigravity: as Codex when connected; otherwise the same title, with args
 *   inside the `… call workspace_consult '{…}'` command line it runs
 * - Grok and other ACP agents: title `mcp__t3-code__workspace_consult: {…}`
 *
 * Only exact Solla tool names count, read from structured fields: a shell
 * command that merely mentions `workspace_consult` is not a call.
 */

/** Every tool the Solla MCP server registers. Parity with the server catalog is tested there. */
export const SOLLA_MCP_TOOL_NAMES = [
  "agent_builder",
  "agent_collaboration",
  "agent_workspace",
  "app_update",
  "ask_user_question",
  "display_image",
  "jev_decide",
  "lookup_contact",
  "present_ship_it",
  "preview_click",
  "preview_close",
  "preview_credentials",
  "preview_drag",
  "preview_evaluate",
  "preview_fill_credential",
  "preview_navigate",
  "preview_open",
  "preview_press",
  "preview_recording_start",
  "preview_recording_stop",
  "preview_request_credentials",
  "preview_resize",
  "preview_scroll",
  "preview_select_option",
  "preview_set_appearance",
  "preview_snapshot",
  "preview_status",
  "preview_type",
  "preview_upload",
  "preview_wait_for",
  "preview_wait_for_download",
  "project_actions",
  "project_chat",
  "read_shared_evidence",
  "recommend_contact_change",
  "reply_to_message",
  "request_action_approval",
  "thread_artifact",
  "thread_collaboration",
  "thread_history_query",
  "thread_terminals",
  "vibe_board",
  "vibe_ci_receipts",
  "vibe_merge_wait",
  "vibe_report_deploy_eta",
  "vibe_report_progress",
  "vibe_resource_lease",
  "vibe_submit_deploy_result",
  "vibe_submit_release_decision",
  "vibe_submit_review",
  "vibe_submit_work",
  "vibe_verification",
  "workspace_consult",
  "workspace_orchestration",
] as const;

export type SollaMcpToolName = (typeof SOLLA_MCP_TOOL_NAMES)[number];

const SOLLA_TOOL_NAME_SET: ReadonlySet<string> = new Set(SOLLA_MCP_TOOL_NAMES);

/**
 * Claude's own agent tools, which otherwise show as a generic "Tool call"
 * with their raw JSON: messaging a subagent, stopping or watching background
 * work, loading tool definitions. Recognized only from Claude's exact tool
 * name field, never from text.
 */
export const CLAUDE_AGENT_TOOL_NAMES = [
  "AskUserQuestion",
  "Monitor",
  "PushNotification",
  "ScheduleWakeup",
  "SendMessage",
  "Skill",
  "TaskStop",
  "ToolSearch",
  "WebFetch",
  "advisor",
] as const;

export type ClaudeAgentToolName = (typeof CLAUDE_AGENT_TOOL_NAMES)[number];

const CLAUDE_AGENT_TOOL_NAME_SET: ReadonlySet<string> = new Set(CLAUDE_AGENT_TOOL_NAMES);

export interface SollaToolCall {
  readonly tool: SollaMcpToolName | ClaudeAgentToolName;
  /** The call's arguments when the provider reported them; a started call may have none yet. */
  readonly args: Readonly<Record<string, unknown>> | null;
}

/** A call's arguments are only parsed up to this size; past it the row shows the tool alone. */
const MAX_ARGUMENT_JSON_CHARS = 64_000;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseArgumentJson(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || trimmed.length > MAX_ARGUMENT_JSON_CHARS) return null;
  try {
    return record(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

/**
 * `mcp__t3-code__workspace_consult`, `t3-code · workspace_consult`, and the
 * separators other providers use (`t3-code__x`, `t3-code_x`, `t3-code/x`,
 * `t3-code.x`, `t3-code:x`), to the bare tool when it is a Solla tool.
 */
function sollaToolFromName(name: string): SollaMcpToolName | null {
  const trimmed = name.trim();
  const match =
    /^(?:mcp__)?t3[-_]code(?:__|\s*·\s*|[_/.:])([a-z][a-z0-9_]*)$/u.exec(trimmed) ??
    /^([a-z][a-z0-9_]*)$/u.exec(trimmed);
  const tool = match?.[1];
  return tool !== undefined && SOLLA_TOOL_NAME_SET.has(tool) ? (tool as SollaMcpToolName) : null;
}

/** A title that names the tool, with the provider's arguments after `:` when it appends them. */
function sollaToolFromTitle(
  title: string,
): { readonly tool: SollaMcpToolName; readonly argumentText?: string } | null {
  const trimmed = title.trim();
  const qualified =
    /^((?:mcp__)?t3[-_]code(?:__|\s*·\s*|[_/.:])[a-z][a-z0-9_]*)(?:\s*:\s*([\s\S]*))?$/u.exec(
      trimmed,
    );
  if (qualified === null) return null;
  const tool = sollaToolFromName(qualified[1]!);
  if (tool === null) return null;
  return qualified[2] === undefined ? { tool } : { tool, argumentText: qualified[2] };
}

/** Antigravity runs `<cli> call <tool> '<json>'`; the JSON is the call's arguments. */
function argumentsFromCommandLine(
  commandLine: string,
  tool: string,
): Record<string, unknown> | null {
  if (commandLine.length > MAX_ARGUMENT_JSON_CHARS) return null;
  const marker = ` call ${tool} '`;
  const start = commandLine.indexOf(marker);
  if (start === -1) return null;
  const from = start + marker.length;
  const end = commandLine.indexOf("'", from);
  return end === -1 ? null : parseArgumentJson(commandLine.slice(from, end));
}

/**
 * The Solla tool call a work-log activity made, or null when it is anything
 * else. Reads the activity's structured fields only.
 */
export function recognizeSollaToolCall(input: {
  readonly title?: string | null | undefined;
  readonly data?: unknown;
  /**
   * The activity's one-line detail. Claude's "started" frame carries no tool
   * data, only `mcp__t3-code__<tool>: {…}` here, so it is the last place read.
   */
  readonly detail?: string | null | undefined;
}): SollaToolCall | null {
  const data = record(input.data);

  // Claude: the SDK tool name and its input.
  const toolName = typeof data?.toolName === "string" ? data.toolName : null;
  if (toolName !== null && CLAUDE_AGENT_TOOL_NAME_SET.has(toolName)) {
    return { tool: toolName as ClaudeAgentToolName, args: record(data?.input) };
  }
  if (toolName !== null) {
    const tool = sollaToolFromName(toolName);
    if (tool !== null && toolName.trim() !== tool) {
      return { tool, args: record(data?.input) };
    }
  }

  // Codex: the app-server's mcpToolCall item.
  const item = record(data?.item);
  if (
    item !== null &&
    typeof item.server === "string" &&
    /^t3[-_]code$/u.test(item.server.trim()) &&
    typeof item.tool === "string"
  ) {
    const tool = sollaToolFromName(item.tool);
    if (tool !== null) {
      const args = item.arguments;
      return {
        tool,
        args: record(args) ?? (typeof args === "string" ? parseArgumentJson(args) : null),
      };
    }
  }

  const title = typeof input.title === "string" ? input.title : null;
  const fromTitle = title === null ? null : sollaToolFromTitle(title);
  if (fromTitle === null) {
    const detail = typeof input.detail === "string" ? input.detail : null;
    const fromDetail = detail === null ? null : sollaToolFromTitle(detail);
    if (fromDetail === null) return null;
    return { tool: fromDetail.tool, args: parseArgumentJson(fromDetail.argumentText) };
  }
  const titled = parseArgumentJson(fromTitle.argumentText);
  if (titled !== null) return { tool: fromTitle.tool, args: titled };
  // Antigravity and other ACP agents: arguments in the reported call input.
  const rawInput = record(data?.rawInput);
  const callArguments = record(data?.arguments);
  const commandLine =
    typeof callArguments?.CommandLine === "string" ? callArguments.CommandLine : null;
  const fromCommand =
    commandLine === null ? null : argumentsFromCommandLine(commandLine, fromTitle.tool);
  return {
    tool: fromTitle.tool,
    args: fromCommand ?? rawInput ?? (commandLine === null ? callArguments : null),
  };
}

// ---------------------------------------------------------------------------
// Description
// ---------------------------------------------------------------------------

/** Icons a Solla call can show; each client maps them to its own icon set. */
export type SollaToolIcon =
  | "approval"
  | "artifact"
  | "bell"
  | "blocker"
  | "blocker-resolved"
  | "bot"
  | "browser"
  | "camera"
  | "chat"
  | "chat-new"
  | "chat-read"
  | "chats"
  | "code"
  | "contact"
  | "decide"
  | "delegate"
  | "history"
  | "key"
  | "keyboard"
  | "model"
  | "phone"
  | "pointer"
  | "record"
  | "reply"
  | "rocket"
  | "search"
  | "send"
  | "side-chat"
  | "stop"
  | "task"
  | "terminal"
  | "text-message"
  | "update"
  | "upload"
  | "usage"
  | "wait"
  | "wrench";

export interface SollaToolDescription {
  readonly icon: SollaToolIcon;
  /** One short sentence, past tense like the other work-log rows. */
  readonly heading: string;
  /** What it was about, when there is something worth a second glance. */
  readonly detail?: string;
}

/** The chat a call acted on, so the client can name it. */
export interface SollaToolChatTarget {
  readonly threadId: string;
  readonly environmentId?: string;
}

/**
 * Structured message payload for Solla tools that send a message, question, or
 * task to another chat (or start a side/project chat with an initial task).
 */
export interface SollaToolSentMessage {
  /** Full message, question, or task sent — preserving line breaks and markdown. */
  readonly body: string;
  /** Synchronous reply returned by the target chat when available (e.g. `workspace_consult` `ask`). */
  readonly reply?: string;
  /** Target chat title reported by the tool call or result when the shell isn't loaded yet. */
  readonly fallbackTargetTitle?: string;
  /** Chat the message was sent to (or started), when known from args or tool result. */
  readonly target: SollaToolChatTarget | null;
}

const DETAIL_MAX_CHARS = 140;

function text(args: Readonly<Record<string, unknown>> | null, key: string): string | undefined {
  const value = args?.[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/gu, " ").trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function rawText(args: Readonly<Record<string, unknown>> | null, key: string): string | undefined {
  const value = args?.[key];
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\r\n?/gu, "\n").trim();
  return normalized.length > 0 ? normalized : undefined;
}

function parseJsonObjectFromContent(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    return parseArgumentJson(value);
  }
  if (Array.isArray(value)) {
    for (const block of value) {
      const entry = record(block);
      if (typeof entry?.text === "string") {
        const parsed = parseArgumentJson(entry.text);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  }
  const obj = record(value);
  if (obj === null) return null;
  if ("content" in obj) {
    const fromContent = parseJsonObjectFromContent(obj.content);
    if (fromContent !== null) return fromContent;
  }
  if (
    "action" in obj ||
    "threadId" in obj ||
    "target" in obj ||
    "sideChat" in obj ||
    "answer" in obj ||
    "receipt" in obj ||
    "delivered" in obj
  ) {
    return obj;
  }
  return null;
}

/** Extracts the structured JSON result object from a provider tool payload, if present. */
export function parseSollaToolResult(data: unknown): Record<string, unknown> | null {
  const root = record(data);
  if (root === null) return null;
  const item = record(root.item);
  const candidates = [root.result, item?.result, root.rawOutput, root.output];
  for (const candidate of candidates) {
    const parsed = parseJsonObjectFromContent(candidate);
    if (parsed !== null) return parsed;
  }
  return null;
}

function resolveSentMessageTarget(
  call: SollaToolCall,
  result: Readonly<Record<string, unknown>> | null,
): SollaToolChatTarget | null {
  const fromArgs = sollaToolChatTarget(call);
  const environmentId =
    fromArgs?.environmentId ?? text(call.args, "environmentId") ?? text(result, "environmentId");
  const resultTarget = record(result?.target);
  const resultSideChat = record(result?.sideChat);
  const resultReceipt = record(result?.receipt);
  const threadId =
    fromArgs?.threadId ??
    text(resultTarget, "threadId") ??
    text(resultSideChat, "threadId") ??
    text(result, "threadId") ??
    text(resultReceipt, "workerThreadId") ??
    text(resultReceipt, "threadId");
  if (threadId === undefined) return null;
  return environmentId === undefined ? { threadId } : { threadId, environmentId };
}

/**
 * Extracts a clean message view and target chat from messaging/chat-starting
 * tool calls so clients can render the message cleanly and navigate to the chat.
 */
export function sollaToolSentMessage(
  call: SollaToolCall,
  data?: unknown,
): SollaToolSentMessage | null {
  const args = call.args;
  const result = parseSollaToolResult(data);
  const resultTarget = record(result?.target);
  const resultSideChat = record(result?.sideChat);
  const fallbackTargetTitle =
    text(resultTarget, "title") ??
    text(resultSideChat, "title") ??
    text(result, "targetTitle") ??
    text(result, "title") ??
    text(args, "title");

  let body: string | undefined;
  let reply: string | undefined;
  let target: SollaToolChatTarget | null = null;

  switch (call.tool) {
    case "thread_collaboration": {
      const action = text(args, "action");
      if (action === "message_related_chat") {
        body = rawText(args, "message");
        target = resolveSentMessageTarget(call, result);
      } else if (action === "create_side_chat") {
        body = rawText(args, "task");
        target = resolveSentMessageTarget(call, result);
      }
      break;
    }
    case "workspace_consult": {
      if (text(args, "action") === "ask") {
        body = rawText(args, "question");
        reply = rawText(result, "answer") ?? rawText(result, "reply");
        target = resolveSentMessageTarget(call, result);
      }
      break;
    }
    case "workspace_orchestration": {
      if (text(args, "action") === "send_to_thread") {
        body = rawText(args, "message");
        target = resolveSentMessageTarget(call, result);
      }
      break;
    }
    case "project_chat": {
      if (text(args, "action") !== "list") {
        body = rawText(args, "task");
        target = resolveSentMessageTarget(call, result);
      }
      break;
    }
    case "agent_collaboration": {
      const action = text(args, "action");
      if (action === "send_message") {
        body = rawText(args, "message");
        target = resolveSentMessageTarget(call, result);
      } else if (action === "delegate") {
        body = rawText(args, "task");
        target = resolveSentMessageTarget(call, result);
      }
      break;
    }
    case "SendMessage": {
      body = rawText(args, "message") ?? rawText(args, "summary");
      target = null;
      break;
    }
    default:
      return null;
  }

  if (body === undefined) return null;
  return {
    body,
    ...(reply !== undefined ? { reply } : {}),
    ...(fallbackTargetTitle !== undefined ? { fallbackTargetTitle } : {}),
    target,
  };
}

/** Merges sent-message metadata across tool lifecycle updates (started/updated -> completed). */
export function mergeSollaToolSentMessages(
  previous: SollaToolSentMessage | null | undefined,
  next: SollaToolSentMessage | null | undefined,
): SollaToolSentMessage | undefined {
  if (previous == null) return next ?? undefined;
  if (next == null) return previous;
  const targetThreadId = next.target?.threadId ?? previous.target?.threadId;
  const targetEnvironmentId = next.target?.environmentId ?? previous.target?.environmentId;
  const target =
    targetThreadId === undefined
      ? null
      : targetEnvironmentId === undefined
        ? { threadId: targetThreadId }
        : { threadId: targetThreadId, environmentId: targetEnvironmentId };
  const reply = next.reply ?? previous.reply;
  const fallbackTargetTitle = next.fallbackTargetTitle ?? previous.fallbackTargetTitle;
  return {
    body: next.body.length > 0 ? next.body : previous.body,
    ...(reply !== undefined ? { reply } : {}),
    ...(fallbackTargetTitle !== undefined ? { fallbackTargetTitle } : {}),
    target,
  };
}

function excerpt(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.length <= DETAIL_MAX_CHARS ? value : `${value.slice(0, DETAIL_MAX_CHARS - 1)}…`;
}

function quoted(value: string | undefined): string {
  return value === undefined ? "" : ` “${excerpt(value)}”`;
}

function hostOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:/iu.test(url) ? url : `https://${url}`);
    return parsed.host.length > 0
      ? parsed.host + (parsed.pathname === "/" ? "" : parsed.pathname)
      : url;
  } catch {
    return url;
  }
}

function described(
  icon: SollaToolIcon,
  heading: string,
  detail?: string | undefined,
): SollaToolDescription {
  const shown = excerpt(detail);
  return shown === undefined ? { icon, heading } : { icon, heading, detail: shown };
}

/** The other chat a call reads, asks or changes, when it names one. */
export function sollaToolChatTarget(call: SollaToolCall): SollaToolChatTarget | null {
  const threadId = text(call.args, "threadId");
  if (threadId === undefined) return null;
  switch (call.tool) {
    case "workspace_consult":
    case "thread_collaboration":
    case "workspace_orchestration":
    case "thread_terminals": {
      const environmentId = text(call.args, "environmentId");
      return environmentId === undefined ? { threadId } : { threadId, environmentId };
    }
    default:
      return null;
  }
}

function chatName(chatTitle: string | null | undefined, fallback: string): string {
  const trimmed = chatTitle?.trim();
  return trimmed ? trimmed : fallback;
}

function describeConsult(
  args: Readonly<Record<string, unknown>> | null,
  chat: string,
): SollaToolDescription {
  switch (text(args, "action")) {
    case "list_projects":
      return described("chats", "Listed projects");
    case "list_threads":
      return described("chats", "Listed chats");
    case "search_threads":
      return described("search", `Searched chats for${quoted(text(args, "query"))}`);
    case "read_thread":
      return described(
        "chat-read",
        `Read ${chat}`,
        text(args, "query") ? `Looking for “${text(args, "query")}”` : undefined,
      );
    case "ask":
      return text(args, "threadId") === undefined && text(args, "projectId") !== undefined
        ? described("chat-new", "Started a chat", text(args, "question"))
        : described("send", `Messaged ${chat}`, text(args, "question"));
    default:
      return described("chat", "Talked to another chat");
  }
}

function describeThreadCollaboration(
  args: Readonly<Record<string, unknown>> | null,
  chat: string,
): SollaToolDescription {
  switch (text(args, "action")) {
    case "set_model":
      return described("model", "Changed this chat's model");
    case "create_side_chat":
      return described(
        "side-chat",
        "Started a side chat",
        text(args, "title") ?? text(args, "task"),
      );
    case "list_related_chats":
      return described("chats", "Listed side chats");
    case "query_related_chat":
      return described("chat-read", `Read ${chat}`);
    case "message_related_chat":
      return described("send", `Messaged ${chat}`, text(args, "message"));
    default:
      return described("side-chat", "Worked with side chats");
  }
}

function describeOrchestration(
  args: Readonly<Record<string, unknown>> | null,
  chat: string,
): SollaToolDescription {
  switch (text(args, "action")) {
    case "list_threads":
      return described("chats", "Listed every chat");
    case "describe_thread":
      return described("chat-read", `Checked ${chat}`);
    case "send_to_thread":
      return described("send", `Messaged ${chat}`, text(args, "message"));
    case "interrupt_thread":
      return described("stop", `Stopped ${chat}`);
    case "close_side_chat":
      return described("side-chat", `Closed ${chat}`);
    case "list_terminals":
      return described("terminal", "Listed terminals");
    case "read_terminal":
      return described("terminal", "Read a terminal");
    case "write_to_terminal":
      return described("keyboard", "Typed into a terminal", text(args, "data"));
    case "call_user":
      return described("phone", "Called you", text(args, "callReason"));
    case "provider_usage":
      return described("usage", "Checked provider usage");
    case "set_thread_model":
      return described("model", `Changed ${chat}'s model`, text(args, "model"));
    case "settle_threads":
      return described("chats", "Settled chats");
    case "unsettle_threads":
      return described("chats", "Un-settled chats");
    default:
      return described("chats", "Checked the workspace");
  }
}

function describeAgentWorkspace(
  args: Readonly<Record<string, unknown>> | null,
): SollaToolDescription {
  const title = text(args, "title");
  switch (text(args, "action")) {
    case "list_tasks":
      return described("task", "Checked scheduled tasks");
    case "propose_task":
      return described("task", "Proposed a task", title);
    case "create_task":
      return described("task", "Scheduled a task", title);
    case "update_task":
      return described("task", "Updated a task", title);
    case "complete_task":
      return described("task", "Completed a task");
    case "delete_task":
      return described("task", "Deleted a task");
    case "notify_user":
      return described("bell", "Notified you", title ?? text(args, "notificationBody"));
    case "report_blocker":
      return described("blocker", "Asked you to unblock it", title ?? text(args, "blockerDetail"));
    case "resolve_blocker":
      return described("blocker-resolved", "Cleared a blocker");
    case "call_user":
      return described("phone", "Called you", text(args, "callReason"));
    case "send_text":
      return described("text-message", "Sent a text", text(args, "textBody"));
    case "read_texts":
      return described("text-message", "Read texts");
    case "search_texts":
      return described("search", `Searched texts for${quoted(text(args, "textQuery"))}`);
    case "list_chats":
      return described("text-message", "Listed text chats");
    case "define_artifact":
    case "update_artifact":
      return described("artifact", "Updated its dashboard", title);
    case "set_icon":
      return described("bot", "Set its icon");
    default:
      return described("task", "Updated its workspace");
  }
}

function describeAgentBuilder(
  args: Readonly<Record<string, unknown>> | null,
): SollaToolDescription {
  const agent = text(args, "agentName") ?? text(args, "name");
  const named = agent === undefined ? "an agent" : agent;
  switch (text(args, "action")) {
    case "list_agents":
      return described("bot", "Listed agents");
    case "get_agent":
      return described("bot", `Checked ${named}`);
    case "create_agent":
      return described("bot", `Created ${named}`, text(args, "purpose"));
    case "configure_agent_chat":
      return described("model", `Configured ${named}'s chat`);
    case "create_task":
      return described("task", `Scheduled a task for ${named}`, text(args, "title"));
    case "update_task":
      return described("task", `Updated ${named}'s task`, text(args, "title"));
    case "delete_task":
      return described("task", `Deleted ${named}'s task`);
    case "run_task_now":
      return described("task", `Ran ${named}'s task now`);
    case "set_notification_preferences":
      return described("bell", `Set ${named}'s notifications`);
    case "define_artifact":
      return described("artifact", `Set ${named}'s dashboard`, text(args, "title"));
    case "start_agent":
      return described("bot", `Started ${named}`);
    case "stop_agent":
      return described("stop", `Stopped ${named}`);
    case "set_voice":
      return described("bot", `Set ${named}'s voice`);
    case "rename_agent":
      return described("bot", `Renamed ${named}`);
    case "delete_agent":
      return described("bot", `Deleted ${named}`);
    default:
      return described("bot", "Edited an agent");
  }
}

function describeAgentCollaboration(
  args: Readonly<Record<string, unknown>> | null,
): SollaToolDescription {
  switch (text(args, "action")) {
    case "list_agents":
      return described("bot", "Listed agents");
    case "delegate":
      return described("delegate", "Delegated work", text(args, "title") ?? text(args, "task"));
    case "list_work":
      return described("delegate", "Checked delegated work");
    case "read_work":
      return described("delegate", "Read delegated work");
    case "send_message":
      return described("send", "Messaged delegated work", text(args, "message"));
    case "cancel":
      return described("stop", "Cancelled delegated work");
    default:
      return described("delegate", "Worked with another agent");
  }
}

function describeArtifact(args: Readonly<Record<string, unknown>> | null): SollaToolDescription {
  const title = text(args, "title") ?? text(args, "key");
  switch (text(args, "action")) {
    case "list":
      return described("artifact", "Listed artifacts");
    case "get":
      return described("artifact", "Opened an artifact");
    case "publish":
      return described(
        "artifact",
        title === undefined ? "Published an artifact" : `Published ${title}`,
      );
    case "archive":
      return described("artifact", "Archived an artifact");
    case "restore":
      return described("artifact", "Restored an artifact");
    case "delete":
      return described("artifact", "Deleted an artifact");
    default:
      return described("artifact", "Worked on an artifact");
  }
}

function describeTerminals(
  args: Readonly<Record<string, unknown>> | null,
  chat: string,
): SollaToolDescription {
  switch (text(args, "action")) {
    case "list_terminals":
      return described("terminal", "Listed terminals");
    case "read_terminal":
      return described("terminal", "Read a terminal");
    case "write_to_terminal":
      return described(
        "keyboard",
        text(args, "threadId") === undefined
          ? "Typed into a terminal"
          : `Typed into ${chat}'s terminal`,
        text(args, "data"),
      );
    default:
      return described("terminal", "Used a terminal");
  }
}

function describePreview(
  tool: SollaMcpToolName,
  args: Readonly<Record<string, unknown>> | null,
): SollaToolDescription {
  switch (tool) {
    case "preview_open":
      return described("browser", `Opened ${hostOf(text(args, "url")) ?? "a browser tab"}`);
    case "preview_navigate":
      return described("browser", `Went to ${hostOf(text(args, "url")) ?? "a page"}`);
    case "preview_status":
      return described("browser", "Checked the browser");
    case "preview_snapshot":
      return described("camera", "Looked at the page");
    case "preview_click":
      return described(
        "pointer",
        "Clicked on the page",
        text(args, "locator") ?? text(args, "selector"),
      );
    case "preview_drag":
      return described("pointer", "Dragged on the page");
    case "preview_scroll":
      return described("pointer", "Scrolled the page");
    case "preview_type":
      return described(
        "keyboard",
        "Typed on the page",
        text(args, "locator") ?? text(args, "selector"),
      );
    case "preview_press":
      return described("keyboard", `Pressed ${text(args, "key") ?? "a key"}`);
    case "preview_select_option":
      return described("pointer", "Picked an option on the page");
    case "preview_upload":
      return described("upload", "Uploaded a file to the page");
    case "preview_evaluate":
      return described("code", "Ran a script on the page");
    case "preview_wait_for":
      return described("wait", "Waited for the page");
    case "preview_wait_for_download":
      return described("wait", "Waited for a download");
    case "preview_resize":
      return described("browser", "Resized the browser");
    case "preview_set_appearance":
      return described("browser", "Changed the page's appearance");
    case "preview_close":
      return described("browser", "Closed a browser tab");
    case "preview_recording_start":
      return described("record", "Started recording the page");
    case "preview_recording_stop":
      return described("record", "Stopped recording the page");
    case "preview_credentials":
      return described("key", "Checked saved sign-ins");
    case "preview_fill_credential":
      return described("key", "Filled a saved sign-in");
    case "preview_request_credentials":
      return described("key", "Asked you to sign in", text(args, "reason"));
    default:
      return described("browser", "Used the browser");
  }
}

/**
 * The icon and sentence for a Solla tool call. `chatTitle` names the chat the
 * call acted on (see `sollaToolChatTarget`) when the client knows it.
 */
export function describeSollaToolCall(
  call: SollaToolCall,
  options?: { readonly chatTitle?: string | null | undefined },
): SollaToolDescription {
  const args = call.args;
  const chat = chatName(options?.chatTitle, "another chat");
  switch (call.tool) {
    case "workspace_consult":
      return describeConsult(args, chat);
    case "thread_collaboration":
      return describeThreadCollaboration(args, chatName(options?.chatTitle, "a side chat"));
    case "workspace_orchestration":
      return describeOrchestration(args, chat);
    case "thread_history_query":
      return described(
        "history",
        text(args, "query") === undefined
          ? "Looked back through this chat"
          : `Searched this chat for “${excerpt(text(args, "query"))}”`,
      );
    case "read_shared_evidence":
      return described(
        text(args, "query") === undefined ? "artifact" : "search",
        text(args, "query") === undefined
          ? "Read full tool output"
          : `Searched tool output for “${excerpt(text(args, "query"))}”`,
      );
    case "thread_terminals":
      return describeTerminals(args, chat);
    case "agent_workspace":
      return describeAgentWorkspace(args);
    case "agent_builder":
      return describeAgentBuilder(args);
    case "agent_collaboration":
      return describeAgentCollaboration(args);
    case "thread_artifact":
      return describeArtifact(args);
    case "app_update":
      return described("update", "Asked to install an app update");
    case "present_ship_it":
      return described("rocket", "Offered to ship it", text(args, "summary"));
    case "request_action_approval":
      return described("approval", "Asked for your approval", text(args, "summary"));
    case "ask_user_question":
      return described("chat", "Asked you a question");
    case "reply_to_message":
      return described("reply", "Replied to your message", text(args, "text"));
    case "display_image":
      return described(
        "chat",
        "Displayed an image in chat",
        text(args, "caption") ?? text(args, "alt"),
      );
    case "vibe_board": {
      const action = text(args, "action");
      switch (action) {
        case "list_boards":
          return described("task", "Listed Vibe boards");
        case "get_board":
          return described("task", "Checked the Vibe board");
        case "create_item":
          return described("task", "Queued a Vibe board item", text(args, "title"));
        case "update_item":
          return described("task", "Updated a Vibe board item", text(args, "title"));
        case "move_item":
          return described("task", "Reordered the Vibe queue");
        case "delete_item":
          return described("task", "Removed a Vibe board item");
        case "retry_item":
          return described("task", "Retried a Vibe board item");
        case "requeue_item":
          return described("task", "Requeued a Vibe board item");
        case "decide_hold": {
          const decision = text(args, "holdDecision");
          return described(
            "task",
            decision === "escalate"
              ? "Escalated a Vibe board hold"
              : decision === "cancel"
                ? "Cancelled a Vibe board hold"
                : decision === "veto"
                  ? "Vetoed a Vibe board hold"
                  : decision === "reinstate"
                    ? "Reinstated a Vibe board hold"
                    : "Decided on a Vibe board hold",
          );
        }
        case "update_board":
          return described("task", "Updated Vibe board settings");
        case "deploy_release":
          return described("rocket", "Triggered deployment");
        case "mark_release_deployed":
          return described("task", "Recorded a deployment as live");
        case "acknowledge_deploy_failure":
          return described("task", "Acknowledged a deployment failure");
        case "revoke_resource_lease":
          return described("task", "Revoked a host resource lease");
        case "set_merge_after":
          return described("task", "Held a Vibe merge");
        case "lift_merge_after":
          return described("task", "Lifted a Vibe merge hold");
        case "set_contained_in":
          return described("task", "Marked a Vibe ticket as contained in another");
        case "clear_contained_in":
          return described("task", "Took a contained mark off a Vibe ticket");
        case "set_merge_group":
          return described("task", "Set Vibe tickets to merge together");
        case "clear_merge_group":
          return described("task", "Undid a Vibe merge group");
        case "merge_anyway":
          return described("task", "Merged a held Vibe ticket without waiting");
        case "clear_merge_wait":
          return described("task", "Ended a Vibe ticket's wait");
        case "set_wait":
          return described("task", "Set a Vibe ticket to wait");
        case "check_verification_config":
          return described("task", "Checked the verification runner settings");
        default:
          return described("task", "Updated the Vibe board");
      }
    }
    case "vibe_ci_receipts":
      return described("task", "Inspected attested CI receipts");
    case "vibe_report_deploy_eta":
      return described("rocket", "Updated deployment ETA", text(args, "estimatedCompletionAt"));
    case "vibe_report_progress":
      return described("task", "Noted progress on the board", text(args, "note"));
    case "vibe_merge_wait": {
      const waitAction = text(args, "action");
      const targetItemId = text(args, "itemId");
      const reason = text(args, "reason");
      if (waitAction === "wait") {
        const what = text(args, "chatThreadId")
          ? "Waiting for another chat"
          : text(args, "until")
            ? "Waiting until a set time"
            : "Waiting on another item to merge";
        return described("task", what, reason ?? targetItemId);
      }
      if (waitAction === "clear") {
        return described("task", "Ended the wait");
      }
      return described("task", "Checked the wait");
    }
    case "vibe_resource_lease": {
      const leaseAction = text(args, "action");
      const resource = text(args, "resource");
      if (leaseAction === "request") {
        return described("task", "Requested a host resource lease", resource);
      }
      if (leaseAction === "release") {
        return described("task", "Released a host resource lease", resource);
      }
      return described("task", "Checked host resource leases", resource);
    }
    case "vibe_submit_work":
      return described("send", "Handed the work in for review", text(args, "summary"));
    case "vibe_submit_review":
      return described("approval", "Submitted the review grades", text(args, "summary"));
    case "vibe_verification":
      return text(args, "action") === "run"
        ? described("task", "Ran a verification command", text(args, "commandId"))
        : text(args, "action") === "get"
          ? described("task", "Read a verification receipt")
          : described("task", "Listed verification commands");
    case "vibe_submit_deploy_result":
      return described(
        "rocket",
        text(args, "status") === "succeeded"
          ? "Completed deployment"
          : "Reported deployment failure",
        text(args, "summary"),
      );
    case "vibe_submit_release_decision":
      return described(
        "approval",
        text(args, "verdict") === "approve" ? "Approved the merge" : "Requested fixes before merge",
        text(args, "summary"),
      );
    case "jev_decide":
      return described("decide", "Weighed a decision");
    case "lookup_contact":
      return described("contact", `Looked up${quoted(text(args, "query")) || " a contact"}`);
    case "recommend_contact_change":
      return described(
        "contact",
        text(args, "action") === "add" ? "Suggested a new contact" : "Suggested a contact update",
        text(args, "reason"),
      );
    case "project_actions": {
      const name = text(args, "name");
      switch (text(args, "action")) {
        case "add":
          return described(
            "wrench",
            name === undefined ? "Added a project action" : `Added the ${name} action`,
          );
        case "update":
          return described(
            "wrench",
            name === undefined ? "Updated a project action" : `Updated the ${name} action`,
          );
        default:
          return described("wrench", "Checked project actions");
      }
    }
    case "project_chat":
      return text(args, "action") === "list"
        ? described("chats", "Checked handed-off chats")
        : described(
            "chat-new",
            "Handed work to a new chat",
            text(args, "title") ?? text(args, "task"),
          );
    case "SendMessage": {
      // Claude addresses its subagents by a generated id; a readable name is shown.
      const to = text(args, "to");
      const named = to !== undefined && !/^[a-f0-9]{8,}$/iu.test(to) ? to : undefined;
      return described(
        "send",
        named === undefined ? "Messaged a subagent" : `Messaged ${named}`,
        text(args, "summary") ?? text(args, "message"),
      );
    }
    case "TaskStop":
      return described("stop", "Stopped a background task");
    case "Monitor":
      return described("wait", "Watched a background task", text(args, "description"));
    case "ScheduleWakeup": {
      const seconds = typeof args?.delaySeconds === "number" ? args.delaySeconds : undefined;
      const minutes = seconds === undefined ? undefined : Math.max(1, Math.round(seconds / 60));
      return described(
        "wait",
        minutes === undefined ? "Scheduled a check-in" : `Scheduled a check-in in ${minutes} min`,
        text(args, "reason"),
      );
    }
    case "ToolSearch":
      return described("wrench", "Loaded tool definitions");
    case "Skill":
      return described(
        "wrench",
        text(args, "skill") === undefined
          ? "Used a skill"
          : `Used the ${text(args, "skill")} skill`,
      );
    case "WebFetch":
      return described("browser", `Fetched ${hostOf(text(args, "url")) ?? "a page"}`);
    case "advisor":
      return described("decide", "Asked the advisor");
    case "AskUserQuestion": {
      const questions = Array.isArray(args?.questions) ? args.questions : [];
      const first = record(questions[0]);
      const question = typeof first?.question === "string" ? first.question : undefined;
      return described("chat", "Asked you a question", question);
    }
    case "PushNotification":
      return described(
        "bell",
        "Sent you a notification",
        text(args, "message") ?? text(args, "title"),
      );
    default:
      return describePreview(call.tool, args);
  }
}

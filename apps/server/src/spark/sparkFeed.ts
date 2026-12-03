/**
 * Pure shaping for Spark: database rows in, the compact `Spark*` contract
 * out. Spark shows conversations as people texting, so only messages make it
 * through; tool activity becomes a few words of status.
 */
import {
  SPARK_MESSAGE_MAX_CHARS,
  SPARK_TEAM_MESSAGE_ID_PREFIX,
  ThreadId,
  type SparkAgentStatus,
  type SparkAuthor,
  type SparkMessage,
  type SparkMessageAttachment,
  type VmAgent,
  SPARK_MESSAGE_ID_PREFIX,
} from "@t3tools/contracts";
import { isSyntheticAgentLoopUserMessage } from "../orchestration/agentModeContinuation.ts";
import {
  isIncomingMessagesOrigin,
  parseIncomingMessagesText,
} from "@t3tools/shared/incomingMessagesDisplay";
import { hasChatSender, stripSenderIntroduction } from "@t3tools/shared/senderIntroduction";
import { AGENT_STOP_TOKEN, extractAgentStopSignoff } from "@t3tools/shared/agentMode";
import { sanitizeMessageSummary } from "../textGeneration/TextGenerationUtils.ts";
import { sparkMessageImagePaths, sparkMessageLinks, sparkMessagePdfPaths } from "./sparkImages.ts";

export interface SparkMessageRow {
  readonly messageId: string;
  readonly threadId: string;
  readonly role: string;
  readonly text: string;
  readonly isStreaming: number | boolean;
  readonly createdAt: string;
  readonly inputOrigin: string | null;
  readonly senderThreadId: string | null;
  readonly senderThreadTitle: string | null;
  /** Spark's short version of a long agent update; empty or absent when there is none. */
  readonly summary?: string | null;
  /** The message's stored attachments as JSON, when the query selected them. */
  readonly attachmentsJson?: string | null;
  /** For an agent's reply to one of the person's messages: which, and its start. */
  readonly replyToMessageId?: string | null;
  readonly replyToExcerpt?: string | null;
}

/** Names and kinds of a message's photos and voice notes; empty when there are none. */
export function sparkAttachmentsOf(
  attachmentsJson: string | null | undefined,
): ReadonlyArray<SparkMessageAttachment> {
  if (!attachmentsJson) return [];
  try {
    const parsed: unknown = JSON.parse(attachmentsJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item: unknown) => {
      if (typeof item !== "object" || item === null) return [];
      const { type, name } = item as { type?: unknown; name?: unknown };
      if (type !== "image" && type !== "audio") return [];
      return [{ kind: type, name: typeof name === "string" ? name : "" }];
    });
  } catch {
    return [];
  }
}

/** Who wrote in a chat, by the agent that owns it and any chat sender. */
export interface SparkAgentLookup {
  readonly byThreadId: (threadId: string) => VmAgent | undefined;
}

const YOU: SparkAuthor = {
  kind: "you",
  name: "You",
  threadId: null,
  vmAgentId: null,
  avatarColor: null,
};

export function agentAuthor(
  agent: Pick<VmAgent, "name" | "threadId" | "vmAgentId" | "avatarColor">,
): SparkAuthor {
  return {
    kind: "agent",
    name: agent.name,
    threadId: agent.threadId,
    vmAgentId: agent.vmAgentId,
    avatarColor: agent.avatarColor ?? null,
  };
}

/** A chat that is not one of the host's agents: a project chat, a side chat, the orchestrator. */
export function chatAuthor(
  threadId: string,
  title: string | null,
  agents: SparkAgentLookup,
): SparkAuthor {
  const agent = agents.byThreadId(threadId);
  if (agent !== undefined) return agentAuthor(agent);
  return {
    kind: "chat",
    name: title?.trim() || "Another chat",
    threadId: ThreadId.make(threadId),
    vmAgentId: null,
    avatarColor: null,
  };
}

/** The owner of a chat, as the author of its replies. */
export function ownerAuthor(
  threadId: string,
  threadTitle: string | null,
  agents: SparkAgentLookup,
): SparkAuthor {
  return chatAuthor(threadId, threadTitle, agents);
}

export function boundText(text: string): string {
  return text.length <= SPARK_MESSAGE_MAX_CHARS
    ? text
    : `${text.slice(0, SPARK_MESSAGE_MAX_CHARS - 1)}…`;
}

/**
 * Whether a message belongs in a Spark conversation. Prompts the app writes
 * for itself (Agent mode's "continue", resumes, tab cleanup) and empty
 * placeholders are not something anyone said.
 */
export function isConversationMessage(row: SparkMessageRow): boolean {
  if (row.role !== "user" && row.role !== "assistant") return false;
  if (row.role === "assistant") return row.text.trim().length > 0 || toBool(row.isStreaming);
  if (row.text.trim().length === 0) return false;
  // Scheduled task prompts are app-written too, though the agent loop treats
  // them as real requests.
  if (row.inputOrigin === "agent-loop") return false;
  return !isSyntheticAgentLoopUserMessage({
    role: "user",
    id: row.messageId,
    text: row.text,
    inputOrigin: row.inputOrigin,
  });
}

/**
 * Whether a Spark channel shows a message: the agent's replies, and what the
 * person sent from Spark (a channel message or a `#team` post). Everything
 * else on the person's side (desktop messages, texts relayed from Messages,
 * other chats, app prompts) stays out of the phone's conversation.
 */
export function isShownInSpark(row: SparkMessageRow): boolean {
  if (row.role === "assistant") return isConversationMessage(row);
  if (row.role !== "user" || row.text.trim().length === 0) return false;
  return (
    row.messageId.startsWith(SPARK_MESSAGE_ID_PREFIX) ||
    row.messageId.startsWith(SPARK_TEAM_MESSAGE_ID_PREFIX)
  );
}

const toBool = (value: number | boolean): boolean => value === true || value === 1;

/**
 * An agent's reply as a person reads it: without the Agent-mode signoff the
 * app uses to stop the loop. Solla Code hides it when it draws a message;
 * Spark gets text, so it comes off here.
 */
export function sparkReplyText(text: string): string {
  return extractAgentStopSignoff(text).text;
}

/** What a streamed reply has held back so far, per message. */
export interface SparkStreamPieceState {
  readonly held: string;
  readonly stopped: boolean;
}

export const INITIAL_SPARK_STREAM_PIECE_STATE: SparkStreamPieceState = {
  held: "",
  stopped: false,
};

// Whitespace and Markdown or quote marks that can open a signoff line.
const SIGNOFF_LEAD = /[\s*_`~'"\u201c\u2018([{<]*$/u;

/**
 * The next piece of a streaming reply, minus the Agent-mode signoff. The end
 * of a piece that could start the signoff ("\n\nAGENT_", or just "\n\n") is
 * held back until the next one shows whether it does; once the signoff arrives the
 * rest of the stream is dropped. The phone reloads the finished reply anyway,
 * so anything held at the very end still arrives.
 */
export function sparkStreamPiece(
  state: SparkStreamPieceState,
  delta: string,
): { readonly text: string; readonly state: SparkStreamPieceState } {
  if (state.stopped) return { text: "", state };
  const combined = `${state.held}${delta}`;
  const stop = combined.indexOf(AGENT_STOP_TOKEN);
  if (stop >= 0 && /(^|[^A-Za-z0-9_])$/u.test(combined.slice(0, stop))) {
    const before = combined.slice(0, stop);
    const lead = SIGNOFF_LEAD.exec(before)?.[0] ?? "";
    return {
      text: before.slice(0, before.length - lead.length),
      state: { held: "", stopped: true },
    };
  }
  let partial = 0;
  for (
    let length = Math.min(AGENT_STOP_TOKEN.length - 1, combined.length);
    length > 0;
    length -= 1
  ) {
    if (combined.endsWith(AGENT_STOP_TOKEN.slice(0, length))) {
      partial = length;
      break;
    }
  }
  const beforePartial = combined.slice(0, combined.length - partial);
  // Trailing spaces and Markdown marks wait for the next piece too: they may
  // open the signoff line.
  const lead = SIGNOFF_LEAD.exec(beforePartial)?.[0] ?? "";
  const keep = partial + lead.length;
  return {
    text: combined.slice(0, combined.length - keep),
    state: { held: combined.slice(combined.length - keep), stopped: false },
  };
}

/** One stored message as Spark shows it. */
export function toSparkMessage(
  row: SparkMessageRow,
  owner: SparkAuthor,
  agents: SparkAgentLookup,
): SparkMessage {
  const fromChat = row.role === "user" && hasChatSender(row);
  const incomingMessages =
    row.role === "user" && isIncomingMessagesOrigin(row)
      ? parseIncomingMessagesText(row.text)
      : null;
  const author =
    row.role === "assistant"
      ? owner
      : incomingMessages !== null && incomingMessages.senderName !== "You"
        ? {
            kind: "chat" as const,
            name: incomingMessages.senderName,
            threadId: null,
            vmAgentId: null,
            avatarColor: null,
          }
        : fromChat && row.senderThreadId !== null
          ? chatAuthor(row.senderThreadId, row.senderThreadTitle, agents)
          : YOU;
  const attachments = sparkAttachmentsOf(row.attachmentsJson);
  const finishedAssistant = row.role === "assistant" && !toBool(row.isStreaming);
  const images = finishedAssistant
    ? sparkMessageImagePaths(row.text).map((path) => ({
        name: path.split(/[\\/]/u).at(-1) ?? path,
      }))
    : [];
  const files = finishedAssistant
    ? sparkMessagePdfPaths(row.text).map((path) => ({
        kind: "pdf" as const,
        name: path.split(/[\\/]/u).at(-1) ?? path,
      }))
    : [];
  const links = finishedAssistant ? sparkMessageLinks(row.text) : [];
  return {
    id: row.messageId,
    threadId: ThreadId.make(row.threadId),
    author,
    text: boundText(
      incomingMessages !== null
        ? incomingMessages.body
        : fromChat
          ? stripSenderIntroduction(row.text)
          : row.role === "assistant"
            ? sparkReplyText(row.text)
            : row.text,
    ),
    createdAt: row.createdAt,
    streaming: toBool(row.isStreaming),
    // Read through the same cleanup as when it was written, so a summary saved
    // before a fix still shows as text.
    ...(row.role === "assistant" && row.summary
      ? { summary: sanitizeMessageSummary(row.summary) || null }
      : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(links.length > 0 ? { links } : {}),
    ...(row.replyToMessageId && row.replyToExcerpt
      ? { replyTo: { messageId: row.replyToMessageId, excerpt: row.replyToExcerpt } }
      : {}),
  };
}

export function isTeamPostId(messageId: string): boolean {
  return messageId.startsWith(SPARK_TEAM_MESSAGE_ID_PREFIX);
}

/**
 * An agent's status from its chat's state. `waiting` beats `working`: a
 * question or approval holds the agent until the person answers.
 */
export function agentStatusOf(input: {
  readonly agentStatus: VmAgent["status"];
  readonly sessionStatus: string | null;
  readonly pendingApprovals: number;
  readonly pendingInputs: number;
  readonly pendingWorkState: string | null;
  readonly backgroundTasks: number;
}): SparkAgentStatus {
  if (input.agentStatus === "stopped" || input.agentStatus === "failed") return "stopped";
  if (input.pendingApprovals > 0 || input.pendingInputs > 0) return "waiting";
  if (
    input.sessionStatus === "running" ||
    input.sessionStatus === "starting" ||
    input.pendingWorkState === "running" ||
    input.pendingWorkState === "queued" ||
    input.backgroundTasks > 0
  ) {
    return "working";
  }
  return "idle";
}

/** A few words for what a working agent is doing, from its latest work entry. */
export function activityLabel(kind: string, summary: string): string {
  if (kind === "reasoning.updated") return "Thinking";
  if (kind.startsWith("task.")) return "Running a background task";
  if (!kind.startsWith("tool.")) return "Working";
  const what = summary.replace(/ started$/, "");
  if (what === "Command run" || what === "Ran command") return "Running commands";
  if (what === "File change") return "Editing files";
  if (what === "Web search") return "Searching the web";
  if (what === "Subagent task") return "Running a helper";
  if (/ · preview_/.test(what)) return "Using the browser";
  if (/ · (workspace_consult|project_chat|thread_collaboration|agent_collaboration)$/.test(what)) {
    return "Talking to other chats";
  }
  if (/ · (agent_workspace|request_action_approval)$/.test(what)) return "Updating its workspace";
  return "Using tools";
}

/** The kinds of work entries that say what an agent is doing. */
export const ACTIVITY_KINDS = [
  "tool.started",
  "tool.updated",
  "task.started",
  "reasoning.updated",
] as const;

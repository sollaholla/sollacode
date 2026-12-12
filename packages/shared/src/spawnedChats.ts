/**
 * Chats one chat starts for another piece of work (`project_chat`), and the
 * notices the starting chat gets about them.
 *
 * A chat that hands a task to a new chat should not have to poll it. Solla
 * watches each such chat and writes one message into the chat that started it
 * when the new chat finishes, stops to wait for an answer, or cannot go on.
 * This module holds what both the server and the clients need to agree on:
 * how a chat's state is read, what a notice says, and how one is recognised.
 *
 * @module spawnedChats
 */
import { classifyThreadPause, isPausedFailedSession, isUsageLockedError } from "./threadPause.ts";
import { isThreadWorking, type ThreadWorkingInput } from "./threadWorking.ts";

/** Message-id prefix of a notice about a chat started with `project_chat`. */
export const SPAWNED_CHAT_NOTICE_MESSAGE_ID_PREFIX = "spawned-chat-notice:";

export type SpawnedChatNoticeKind = "ended" | "waiting" | "blocked";

const NOTICE_KINDS: ReadonlySet<string> = new Set(["ended", "waiting", "blocked"]);

/**
 * The id of the notice for one state of one chat. The same state always gets
 * the same id, so a notice dispatched twice (a crash between sending it and
 * recording that it was sent) is one message.
 */
export function spawnedChatNoticeMessageId(
  kind: SpawnedChatNoticeKind,
  childThreadId: string,
  key: string,
): string {
  return `${SPAWNED_CHAT_NOTICE_MESSAGE_ID_PREFIX}${kind}:${childThreadId}:${key}`;
}

/** What a notice message is about, or null for any other message id. */
export function parseSpawnedChatNoticeMessageId(
  messageId: string,
): { readonly kind: SpawnedChatNoticeKind; readonly childThreadId: string } | null {
  if (!messageId.startsWith(SPAWNED_CHAT_NOTICE_MESSAGE_ID_PREFIX)) return null;
  const [kind, childThreadId] = messageId
    .slice(SPAWNED_CHAT_NOTICE_MESSAGE_ID_PREFIX.length)
    .split(":", 2);
  if (kind === undefined || !NOTICE_KINDS.has(kind) || !childThreadId) return null;
  return { kind: kind as SpawnedChatNoticeKind, childThreadId };
}

/** The parts of a thread's shell that decide its state. */
export interface SpawnedChatThread extends ThreadWorkingInput {
  readonly interactionMode: string;
  readonly modelSelection?: { readonly instanceId: string } | undefined;
  readonly session?:
    | {
        readonly status: string;
        readonly activeTurnId?: string | null | undefined;
        readonly lastError?: string | null | undefined;
        readonly providerInstanceId?: string | null | undefined;
      }
    | null
    | undefined;
  readonly latestTurn?:
    | {
        readonly turnId: string;
        readonly state: string;
        readonly startedAt?: string | null | undefined;
        readonly completedAt?: string | null | undefined;
      }
    | null
    | undefined;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly hasActionableProposedPlan: boolean;
}

export type SpawnedChatStatus =
  /** Running, queued, or about to continue. */
  | { readonly kind: "working" }
  /** Settled, but too early to say how: see `spawnedChatStatus`. */
  | { readonly kind: "unsettled" }
  | {
      readonly kind: "waiting";
      readonly on: "approval" | "question" | "plan";
      readonly key: string;
    }
  | {
      readonly kind: "blocked";
      readonly reason: "failed" | "not-started" | "usage-limit" | "out-of-credits";
      readonly key: string;
    }
  | {
      readonly kind: "ended";
      readonly outcome: "completed" | "interrupted" | "incomplete";
      readonly key: string;
    };

/**
 * What a started chat is doing, for the chat that started it.
 *
 * A single event is too early to call an end. The server settles a turn's
 * session a moment before it writes the final reply, a follow-up ends one turn
 * just before the next begins, and the scheduler reports work starting as
 * well as ending. So the caller reads this once the chat has been quiet for a
 * short while (`SPAWNED_CHAT_SETTLE_MS`), by when anything that follows a turn
 * is either running or queued, both of which read as working here.
 *
 * `schedulerSettled` covers the one end quiet alone cannot prove: a turn a
 * restart cut off is resumed some time after start-up, so it counts as ended
 * only once the scheduler has dealt with that chat's queued work.
 *
 * `afterRestart` marks the look taken when the server starts, before anything
 * has happened to the chat. Only a turn that plainly finished is announced
 * then. One that was stopped or never settled may be about to be resumed, and
 * the event or scheduler signal that resuming (or giving up) produces brings
 * an ordinary look.
 */
export function spawnedChatStatus(
  thread: SpawnedChatThread,
  input: {
    readonly nowMs: number;
    readonly schedulerSettled: boolean;
    /** A reply is still being written. */
    readonly replyStreaming: boolean;
    readonly afterRestart?: boolean;
  },
): SpawnedChatStatus {
  const turn = thread.latestTurn ?? null;
  const turnKey = turn?.turnId ?? "none";
  // A chat waiting on an answer is still "running" as far as its session
  // goes, so this is read before whether it is working.
  if (thread.hasPendingApprovals) {
    return { kind: "waiting", on: "approval", key: `waiting:approval:${turnKey}` };
  }
  if (thread.hasPendingUserInput) {
    return { kind: "waiting", on: "question", key: `waiting:question:${turnKey}` };
  }
  if (isThreadWorking(thread, input.nowMs)) return { kind: "working" };
  const switchedInstance =
    thread.session?.providerInstanceId != null &&
    thread.modelSelection?.instanceId != null &&
    thread.session.providerInstanceId !== thread.modelSelection.instanceId;
  if (
    !switchedInstance &&
    isPausedFailedSession(thread) &&
    isUsageLockedError(thread.session?.lastError)
  ) {
    const pauseReason = classifyThreadPause(thread.session!.lastError!);
    const reason = pauseReason === "out-of-credits" ? "out-of-credits" : "usage-limit";
    return { kind: "blocked", reason, key: `blocked:${reason}:${turnKey}` };
  }
  if (turn === null) return { kind: "blocked", reason: "not-started", key: "blocked:not-started" };
  if (input.replyStreaming) return { kind: "unsettled" };
  if (thread.hasActionableProposedPlan) {
    return { kind: "waiting", on: "plan", key: `waiting:plan:${turnKey}` };
  }
  if (
    input.afterRestart === true &&
    (turn.completedAt == null || turn.state === "interrupted" || turn.state === "incomplete")
  ) {
    return { kind: "unsettled" };
  }
  if (turn.completedAt == null) {
    // Not working, yet its turn never settled: the session failed or was
    // stopped under it, or the turn was requested and never began.
    if (thread.session?.status === "error") {
      return { kind: "blocked", reason: "failed", key: `blocked:failed:${turnKey}` };
    }
    return turn.startedAt == null
      ? { kind: "blocked", reason: "not-started", key: `blocked:not-started:${turnKey}` }
      : { kind: "ended", outcome: "interrupted", key: `ended:${turnKey}` };
  }
  switch (turn.state) {
    case "error":
      return { kind: "blocked", reason: "failed", key: `blocked:failed:${turnKey}` };
    case "interrupted":
      return { kind: "ended", outcome: "interrupted", key: `ended:${turnKey}` };
    case "incomplete":
      return input.schedulerSettled
        ? { kind: "ended", outcome: "incomplete", key: `ended:${turnKey}` }
        : { kind: "unsettled" };
    case "completed":
      // In Agent mode a turn that is not the last has its continuation queued
      // with its final reply, which reads as working above.
      return { kind: "ended", outcome: "completed", key: `ended:${turnKey}` };
    default:
      return { kind: "unsettled" };
  }
}

/** How long a started chat must be quiet before its state is announced. */
export const SPAWNED_CHAT_SETTLE_MS = 2_000;

const NOTICE_TITLE_MAX_CHARS = 80;
/** Most of the chat's last reply quoted in a notice. */
export const SPAWNED_CHAT_NOTICE_REPLY_MAX_CHARS = 1_500;

const NOTICE_HEADINGS: Readonly<Record<SpawnedChatNoticeKind, string>> = {
  ended: "Chat finished",
  waiting: "Chat waiting",
  blocked: "Chat blocked",
};

const shortened = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** A title that cannot close the notice's first line early. */
const headingTitle = (title: string) =>
  shortened(
    title
      .replace(/[[\]\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    NOTICE_TITLE_MAX_CHARS,
  );

export interface SpawnedChatNoticeUsageLimitContext {
  readonly providerInstanceId?: string | undefined;
  readonly providerName?: string | undefined;
  readonly accountLabel?: string | undefined;
  readonly model?: string | undefined;
  readonly resetsAt?: string | undefined;
  readonly alternatives?: ReadonlyArray<string> | undefined;
}

/**
 * The message the starting chat receives. Its first line, `[Chat finished:
 * Title]`, is what clients show on the folded chip; the rest tells the model
 * what happened and what it can do, without requiring it to do anything.
 */
export function spawnedChatNoticeText(input: {
  readonly status: Exclude<SpawnedChatStatus, { kind: "working" | "unsettled" }>;
  readonly title: string;
  readonly threadId: string;
  readonly interactionMode: string;
  /** The chat's last reply, for an ended chat. */
  readonly lastReply?: string | undefined;
  /** Why the turn failed, when the provider said. */
  readonly errorMessage?: string | undefined;
  /** Provider/account context when blocked on a usage limit or out of credits. */
  readonly usageLimit?: SpawnedChatNoticeUsageLimitContext | undefined;
}): string {
  const { status } = input;
  const heading = `[${NOTICE_HEADINGS[status.kind]}: ${headingTitle(input.title) || "Untitled chat"}]`;
  const reach = `workspace_consult (threadId ${input.threadId})`;
  const lines: string[] = [heading];
  if (status.kind === "ended") {
    lines.push(
      status.outcome === "completed"
        ? "The chat you started with project_chat finished its turn."
        : status.outcome === "interrupted"
          ? "The chat you started with project_chat was stopped before its turn finished."
          : "The chat you started with project_chat ended unexpectedly and was not resumed.",
    );
    const reply = input.lastReply?.trim();
    if (reply) {
      lines.push("", "Its last reply:", shortened(reply, SPAWNED_CHAT_NOTICE_REPLY_MAX_CHARS));
    }
    lines.push(
      "",
      input.interactionMode === "agent"
        ? `It was in Agent mode and has stopped, so it will not continue unless it is sent a message. To give it more to do, use ${reach} with action ask; read_thread shows everything it did.`
        : `It is not in Agent mode, so it will not continue on its own. To give it more to do, use ${reach} with action ask; read_thread shows everything it did.`,
    );
  } else if (status.kind === "waiting") {
    lines.push(
      status.on === "approval"
        ? "The chat you started with project_chat is waiting for an approval, and stays stopped until it is answered. Approvals are answered by the person, in that chat."
        : status.on === "question"
          ? "The chat you started with project_chat asked a question and is waiting for the answer, which is given in that chat."
          : "The chat you started with project_chat proposed a plan and is waiting for it to be approved in that chat before it builds anything.",
      "",
      `${reach} with action read_thread shows what it is waiting on. You may want to tell the person, or carry on with other work.`,
    );
  } else if (status.reason === "usage-limit" || status.reason === "out-of-credits") {
    const error = input.errorMessage?.trim();
    const providerParts: string[] = [];
    if (input.usageLimit?.providerName) {
      providerParts.push(
        input.usageLimit.providerInstanceId &&
          input.usageLimit.providerInstanceId !== input.usageLimit.providerName
          ? `${input.usageLimit.providerName} (${input.usageLimit.providerInstanceId})`
          : input.usageLimit.providerName,
      );
    } else if (input.usageLimit?.providerInstanceId) {
      providerParts.push(input.usageLimit.providerInstanceId);
    }
    if (input.usageLimit?.accountLabel) {
      providerParts.push(`account ${input.usageLimit.accountLabel}`);
    }
    if (input.usageLimit?.model) {
      providerParts.push(`model ${input.usageLimit.model}`);
    }
    const providerSuffix = providerParts.length > 0 ? ` on ${providerParts.join(", ")}` : "";
    const reasonPhrase =
      status.reason === "out-of-credits"
        ? "paused because its provider/account is out of credits"
        : "paused on a usage limit";
    const summaryParts = [
      `The chat you started with project_chat ${reasonPhrase}${providerSuffix}.`,
    ];
    if (input.usageLimit?.resetsAt) {
      summaryParts.push(`Usage resets at ${input.usageLimit.resetsAt}.`);
    }
    if (error) {
      summaryParts.push(`Provider error: ${shortened(error, 400)}`);
    }
    lines.push(summaryParts.join(" "));
    const alternatives =
      input.usageLimit?.alternatives && input.usageLimit.alternatives.length > 0
        ? ` Available alternative provider(s): ${input.usageLimit.alternatives.join(", ")}.`
        : "";
    lines.push(
      "",
      `Do not keep retrying this chat or provider while it is out of usage. Use an available alternative provider/model (check workspace_orchestration provider_usage) or report the usage limit to the user so they can switch accounts or wait for usage to reset.${alternatives} ${reach} with action read_thread shows how far it got.`,
    );
  } else {
    const error = input.errorMessage?.trim();
    lines.push(
      status.reason === "failed"
        ? `The chat you started with project_chat failed and stopped${error ? `: ${shortened(error, 400)}` : "."}`
        : `The chat you started with project_chat could not start: its first turn never began${error ? ` (${shortened(error, 400)})` : ""}.`,
      "",
      `It will not retry on its own. ${reach} with action read_thread shows how far it got; action ask sends it a message, which starts a new turn.`,
    );
  }
  lines.push("", "This is a notice from Solla. You decide whether anything needs doing.");
  return lines.join("\n");
}

const NOTICE_HEADING_LINE = /^\[(Chat (?:finished|waiting|blocked): [^\]\n]{1,120})\]/u;

/** The chip label for a notice: its first line without the brackets. */
export function spawnedChatNoticeLabel(text: string, kind: SpawnedChatNoticeKind): string {
  return NOTICE_HEADING_LINE.exec(text)?.[1] ?? NOTICE_HEADINGS[kind];
}

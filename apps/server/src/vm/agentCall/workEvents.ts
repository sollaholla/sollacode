import type {
  MessageId,
  OrchestrationEvent,
  OrchestrationMessage,
  OrchestrationThread,
  OrchestratorLiveWorkEvent,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

import {
  speakWhenDone,
  speakWhileWorking,
  type CallSpeech,
  type SpeechListener,
} from "../../voice/callSpeech.ts";
import type { ChatWork } from "../../voice/chatNow.ts";
import {
  framedRequest,
  FULL_REPLY_IN_CHAT,
  SPOKEN_REPLY_MAX_CHARS,
  spokenReply,
} from "./instructionsAndSpeech.ts";
import {
  isActionApprovalRequest,
  openRequest,
  requestIdOf,
  requestText,
  voiceAnswerableRequest,
  type CallThreadActivity,
} from "./requestsAndApprovals.ts";

export const TERMINAL_WORK = new Set<OrchestratorLiveWorkEvent["status"]>([
  "completed",
  "failed",
  "cancelled",
  "expired",
]);

export const FAILED_WORK = new Set<OrchestratorLiveWorkEvent["status"]>([
  "failed",
  "cancelled",
  "expired",
]);

/** What one part of a merged reply adds besides its text: "<Name> couldn't answer: " and a blank line. */
const MERGED_PART_OVERHEAD = 20;
/** What a chat added to the call says once its thread is gone; the call drops it. */
export const PARTICIPANT_GONE = "I'm no longer available, so I've left the call.";

export const failedWork = (delegationId: string, text: string): OrchestratorLiveWorkEvent => ({
  delegationId,
  status: "failed",
  text,
});

/**
 * The status something is read out with while the call's work goes on: the
 * device speaks waiting-input (and pending-approval) without ending the work
 * stream. The progress event sent right after it puts the call back to
 * working.
 */
const AUDIBLE_PROGRESS: OrchestratorLiveWorkEvent["status"] = "waiting-input";
/** A chat's work event; `onTheWay` tells something it said while it works from a question. */
export type ChatWorkEvent = OrchestratorLiveWorkEvent & { readonly onTheWay?: true };
/** Something to say while the work goes on, followed by an event that says where it stands. */
export const saidOnTheWay = (delegationId: string, text: string): ChatWorkEvent => ({
  delegationId,
  status: AUDIBLE_PROGRESS,
  text: text.slice(0, 8_000),
  onTheWay: true,
});

export const sameWorkEvent = (left: OrchestratorLiveWorkEvent, right: OrchestratorLiveWorkEvent) =>
  left.status === right.status && left.text === right.text;

/**
 * What one delegation passed to the agent's chat, and how to tell the chat's
 * reply to it apart from other work.
 */
export interface AgentCallWatchTarget {
  /** The forwarded chat message; null when the words answered the chat's open question. */
  readonly messageId: MessageId | null;
  /**
   * The question those words answered, or dismissed: on an option-only chat
   * (Kimi) the forwarded message interrupts the question's turn, which
   * dismisses it. It counts as resolved until its resolution lands.
   */
  readonly answeredRequestId: string | null;
  /** When the words reached the chat. The reply is what the chat wrote after this. */
  readonly sentAt: string;
  /**
   * The turn already running when the message was forwarded. Its end answers
   * the message only if the message joined it (was steered in); otherwise the
   * reply comes from the turn the message starts.
   */
  readonly busyTurnId: TurnId | null;
}

/**
 * What a call has said of one chat, and which of its text is for the call,
 * from the words that started the work until the call heard it end.
 */
export interface ChatSpeech {
  readonly heard: CallSpeech;
  /** The messages the call sent the chat. */
  readonly messageIds: Set<MessageId>;
  /**
   * The turn running when this work began, until one of the call's messages
   * joins it: what it writes answers someone else. Null when everything the
   * chat writes is for the call.
   */
  otherTurnId: TurnId | null;
}

export interface AgentCallThreadView {
  readonly thread: Pick<OrchestrationThread, "messages" | "activities" | "latestTurn" | "session">;
  /** What the chat is doing. */
  readonly work: ChatWork;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  /**
   * Where the forwarded message's delivery stands, from its durable work
   * obligation: `pending` until it joins a turn or starts one, `unconfirmed`
   * while it is being steered into the running turn but the provider has not
   * accepted it yet (a refusal sends it back to `pending`), `settled` once it
   * has joined or started a turn (or when nothing tracks it), `cancelled` when
   * it was removed or stopped before it was sent.
   */
  readonly delivery: "pending" | "unconfirmed" | "settled" | "cancelled";
}

const approvalText = (open: CallThreadActivity | undefined, maxChars?: number) =>
  framedRequest(
    (request) =>
      `I need your approval for ${request}. Say yes to approve it, or no to turn it down.`,
    open ? requestText(open) : "a step I want to take",
    maxChars,
  );

/**
 * What the chat wrote for the call, oldest first. A turn the call's words
 * joined stays the call's once it is over and another has started, which Agent
 * mode does within seconds.
 */
function writtenForCall(
  speech: ChatSpeech,
  target: AgentCallWatchTarget,
  { thread, delivery }: AgentCallThreadView,
): ReadonlyArray<OrchestrationMessage> {
  const { otherTurnId } = speech;
  const joined =
    otherTurnId === null ||
    (target.busyTurnId === otherTurnId &&
      delivery === "settled" &&
      thread.latestTurn?.turnId === otherTurnId) ||
    thread.activities.some(
      (activity) =>
        activity.kind === "message.delivered" &&
        activity.turnId === otherTurnId &&
        Predicate.hasProperty(activity.payload, "messageId") &&
        speech.messageIds.has(activity.payload.messageId as MessageId),
    );
  if (joined) speech.otherTurnId = null;
  return thread.messages.filter(
    (message) => message.role === "assistant" && (joined || message.turnId !== otherTurnId),
  );
}

export interface AgentCallWorkInput {
  readonly delegationId: string;
  readonly target: AgentCallWatchTarget;
  readonly view: AgentCallThreadView;
  readonly speech: ChatSpeech;
  /** The delegation hearing this, or null when a newer one replaced it. */
  readonly listener: SpeechListener | null;
  /**
   * How much of the reply, or of a request's own text, to speak; a merged
   * call splits SPOKEN_REPLY_MAX_CHARS.
   */
  readonly maxChars?: number | undefined;
}

/**
 * Where the agent's chat stands on what one delegation passed it, as a
 * GPT-Live work event: queued or working (quiet), waiting on the person (a
 * question or an approval), or finished with the reply it wrote since.
 *
 * The finished reply wins over requests that were already open when the words
 * reached the chat (an old card does not hide it); a request raised since
 * keeps the call waiting on the person. A finished reply is what the call has
 * not said yet, said by `listener`.
 */
export function agentCallWorkEvent(input: AgentCallWorkInput): OrchestratorLiveWorkEvent {
  const { target, view, speech } = input;
  const { thread } = view;
  const event = (status: OrchestratorLiveWorkEvent["status"], text: string) => ({
    delegationId: input.delegationId,
    status,
    text: text.slice(0, 8_000),
  });
  if (
    target.answeredRequestId !== null &&
    thread.activities.some(
      (activity) =>
        activity.kind === "provider.user-input.respond.failed" &&
        activity.createdAt >= target.sentAt &&
        requestIdOf(activity) === target.answeredRequestId,
    )
  )
    return event(
      "failed",
      "I couldn't take that answer on the call. Please answer the question in Solla Code.",
    );
  if (view.delivery === "cancelled") return event("failed", "I stopped before I got to that.");

  const turn = thread.latestTurn;
  const inBusyTurn =
    turn !== null && target.busyTurnId !== null && turn.turnId === target.busyTurnId;
  // The turn handling the words: the one an answer resumes (or a turn started
  // after it), the busy turn only once the message joined it, else a turn
  // requested since the message, or one that ended after the message joined
  // it (steered into a turn the shell did not show as running yet: a message
  // that starts its own turn settles only once that turn ends).
  const handling =
    turn === null
      ? null
      : inBusyTurn
        ? view.delivery === "settled"
          ? turn
          : null
        : target.messageId === null ||
            turn.requestedAt >= target.sentAt ||
            (view.delivery === "settled" &&
              turn.completedAt !== null &&
              turn.completedAt >= target.sentAt)
          ? turn
          : null;
  const written = writtenForCall(speech, target, view);
  const working =
    thread.session?.status === "running" ||
    thread.session?.status === "starting" ||
    turn?.state === "running" ||
    written.some((message) => message.streaming && message.createdAt >= target.sentAt);
  const answered = new Set(target.answeredRequestId === null ? [] : [target.answeredRequestId]);
  const openInput = view.hasPendingUserInput
    ? openRequest(thread.activities, "user-input", { answered, latestTurnId: turn?.turnId })
    : undefined;
  // The pending flag ignores turns: a question an earlier turn left open keeps
  // it set, though nothing waits on that question any more.
  const orphanedInput =
    view.hasPendingUserInput &&
    openInput === undefined &&
    openRequest(thread.activities, "user-input", { answered }) !== undefined;
  const openApproval = view.hasPendingApprovals
    ? openRequest(thread.activities, "approval", { answered })
    : undefined;
  const raisedSince = (open: CallThreadActivity | undefined) =>
    open !== undefined && open.createdAt >= target.sentAt;

  if (
    handling !== null &&
    !working &&
    handling.completedAt !== null &&
    handling.completedAt >= target.sentAt &&
    !raisedSince(openInput) &&
    !raisedSince(openApproval)
  ) {
    if (handling.state === "error")
      return event("failed", thread.session?.lastError ?? "I ran into an error.");
    const { owed } = speech.heard;
    const reply = speakWhenDone(speech.heard, written, input.listener, input.maxChars);
    if (reply) return event("completed", reply);
    if (handling.state === "interrupted")
      return event(
        "failed",
        owed
          ? "My work on that was stopped before I could answer."
          : "My work on that was stopped before I finished.",
      );
    return event("completed", owed ? "I finished without writing anything back." : "");
  }

  if (openInput !== undefined) {
    if (isActionApprovalRequest(openInput))
      return event("pending-approval", approvalText(openInput, input.maxChars));
    return event(
      "waiting-input",
      framedRequest(
        voiceAnswerableRequest(openInput, thread.session?.providerName ?? null) !== null
          ? (request) => `I need to ask you: ${request}`
          : (request) =>
              `I need an answer to this: ${request} — it has to be answered in Solla Code; it can't be answered on this call.`,
        requestText(openInput),
        input.maxChars,
      ),
    );
  }
  // The flag can trail an answer the call just gave or an earlier turn's
  // leftover question; anything else is a request outside the window.
  if (view.hasPendingUserInput && target.answeredRequestId === null && !orphanedInput)
    return event("waiting-input", "I'm waiting on an answer from you in Solla Code.");
  // The flag can trail an approval the call just answered.
  if (view.hasPendingApprovals && (openApproval !== undefined || target.answeredRequestId === null))
    return event("pending-approval", approvalText(openApproval, input.maxChars));

  if (!working && thread.session?.status === "error" && thread.session.updatedAt >= target.sentAt)
    return event("failed", thread.session.lastError ?? "I ran into an error.");
  if (inBusyTurn && view.delivery === "pending") return event("queued", "");
  // An unconfirmed steer is already in the running turn's hands, even when that
  // turn looks finished before the provider's acceptance lands.
  return event("running", "");
}

/**
 * The events one read of the chat gives a call: what it wrote that is worth
 * saying now (see `callSpeech`), then where its work stands. `step` is whether
 * the chat started or finished a step of work since the last read; `progress`
 * words what it is doing, after the note it left on that.
 */
export function agentCallWorkEvents(
  input: AgentCallWorkInput & {
    readonly step: boolean;
    readonly progress: (note: string) => string;
  },
): ReadonlyArray<ChatWorkEvent> {
  const event = agentCallWorkEvent(input);
  const { delegationId, target, view, speech, listener, step } = input;
  if (listener === null) return [event];
  if (TERMINAL_WORK.has(event.status)) {
    speech.heard.ended = listener;
    return [event];
  }
  const text = speakWhileWorking(speech.heard, writtenForCall(speech, target, view), listener, {
    step,
    asking: event.status === "waiting-input" || event.status === "pending-approval",
  });
  return [
    ...(text ? [saidOnTheWay(delegationId, text)] : []),
    event.status === "running" ? { ...event, text: input.progress(speech.heard.note) } : event,
  ];
}

/** Thread events that can change what a call is waiting on; streaming text and the call's own words are not. */
export function wakesCallWatch(event: OrchestrationEvent, threadId: ThreadId): boolean {
  if (event.aggregateKind !== "thread" || event.aggregateId !== threadId) return false;
  switch (event.type) {
    case "thread.session-set":
    case "thread.turn-diff-completed":
    case "thread.deleted":
      return true;
    case "thread.message-sent":
      return !event.payload.streaming && event.payload.voiceTranscript !== true;
    case "thread.activity-appended":
      return (
        event.payload.activity.kind.startsWith("approval.") ||
        event.payload.activity.kind.startsWith("user-input.") ||
        event.payload.activity.kind === "provider.user-input.respond.failed" ||
        event.payload.activity.kind === "message.delivered" ||
        event.payload.activity.kind === "provider.queue.promoted"
      );
    default:
      return false;
  }
}

/**
 * How much of each chat's reply a delegation to several chats speaks, so the
 * merged reply, names included, fits SPOKEN_REPLY_MAX_CHARS.
 */
export function callReplyShare(names: ReadonlyArray<string>): number {
  const overhead = names.reduce((total, name) => total + name.length + MERGED_PART_OVERHEAD, 0);
  return Math.max(80, Math.floor((SPOKEN_REPLY_MAX_CHARS - overhead) / Math.max(1, names.length)));
}

/**
 * The work events for a delegation that went to several chats on a call, as
 * one chat's event changes (`event` is null until a chat's first one).
 * `reported` marks a chat whose finished reply the call already heard;
 * `heardRequest` is the question or approval of a chat the call already
 * read out, which is not repeated (a chat waiting on the person is followed
 * by every later delegation until it is done).
 *
 * Each reply is read out as soon as it lands: while others are not done, in
 * an audible event that names them, then the progress while anyone still
 * works; a chat that needs the person is surfaced by name at once, after any
 * replies not heard yet; once every chat is done, the replies not heard yet.
 * A reply reads "Name: …", a failure "Name couldn't answer: …", each cut to
 * its share so the whole fits SPOKEN_REPLY_MAX_CHARS; failed only when every
 * chat failed. A request reads "Name: …" as its watch framed it (cut there,
 * so what it asks of the person survives). While the only chats not done
 * wait on the person for what the call already heard, a quiet waiting event
 * (no text) says nobody is working. `reported` and `asked` list the chats
 * whose replies and requests these events read out.
 */
export function mergeCallWorkEvents(input: {
  readonly delegationId: string;
  readonly targets: ReadonlyArray<{
    readonly name: string;
    readonly event: OrchestratorLiveWorkEvent | null;
    readonly reported?: boolean | undefined;
    readonly heardRequest?: string | null | undefined;
  }>;
}): {
  readonly events: ReadonlyArray<OrchestratorLiveWorkEvent>;
  readonly reported: ReadonlyArray<number>;
  readonly asked: ReadonlyArray<number>;
} {
  const { delegationId, targets } = input;
  const share = callReplyShare(targets.map((target) => target.name));
  const fit = (text: string) =>
    text.length <= share ? text : spokenReply(text, share - FULL_REPLY_IN_CHAT.length - 1);
  const event = (status: OrchestratorLiveWorkEvent["status"], text: string) => ({
    delegationId,
    status,
    text: text.slice(0, 8_000),
  });
  const done = (current: OrchestratorLiveWorkEvent | null) =>
    current !== null && TERMINAL_WORK.has(current.status);
  const reported = targets.flatMap((target, index) =>
    target.reported !== true && done(target.event) ? [index] : [],
  );
  const replies = targets.flatMap(({ name, event: current }, index) => {
    if (current === null || !reported.includes(index)) return [];
    const text = fit(current.text.trim());
    if (FAILED_WORK.has(current.status)) return [`${name} couldn't answer: ${text}`];
    return text ? [`${name}: ${text}`] : [];
  });
  const asked = targets.flatMap(({ event: current, heardRequest }, index) =>
    (current?.status === "waiting-input" || current?.status === "pending-approval") &&
    current.text !== heardRequest
      ? [index]
      : [],
  );
  if (asked.length > 0) {
    const asking = asked.flatMap((index) => {
      const target = targets[index];
      return target?.event ? [{ name: target.name, event: target.event }] : [];
    });
    return {
      events: [
        event(
          asking.some(({ event: current }) => current.status === "pending-approval")
            ? "pending-approval"
            : "waiting-input",
          [
            ...replies,
            ...asking.map(({ name, event: current }) => `${name}: ${current.text}`),
          ].join("\n\n"),
        ),
      ],
      reported,
      asked,
    };
  }
  if (targets.every(({ event: current }) => done(current))) {
    const allFailed = targets.every(
      ({ event: current }) => current !== null && FAILED_WORK.has(current.status),
    );
    return {
      events: [event(allFailed ? "failed" : "completed", replies.join("\n\n"))],
      reported,
      asked,
    };
  }
  // Past here a chat waiting on the person was already heard: it is not
  // working, and nothing about it is said again.
  const waitingOnPerson = (current: OrchestratorLiveWorkEvent) =>
    current.status === "waiting-input" || current.status === "pending-approval";
  const progressStatus = targets.some(
    ({ event: current }) =>
      current === null ||
      (!done(current) && current.status !== "queued" && !waitingOnPerson(current)),
  )
    ? "running"
    : targets.some(({ event: current }) => current?.status === "queued")
      ? "queued"
      : null;
  const progress =
    progressStatus === null
      ? // Everyone not done waits on the person, who already heard why.
        [event(AUDIBLE_PROGRESS, "")]
      : [
          event(
            progressStatus,
            targets
              .map(({ name, event: current }) =>
                current !== null && done(current)
                  ? `${name} is done.`
                  : current?.text
                    ? `${name}: ${current.text}`
                    : `${name} is not done yet.`,
              )
              .join("\n"),
          ),
        ];
  if (replies.length === 0) return { events: progress, reported, asked };
  const pending = targets.filter(({ event: current }) => !done(current)).map(({ name }) => name);
  return {
    events: [
      event(AUDIBLE_PROGRESS, [...replies, `Not done yet: ${pending.join(", ")}.`].join("\n\n")),
      ...progress,
    ],
    reported,
    asked,
  };
}

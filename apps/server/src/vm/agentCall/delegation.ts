// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import {
  AGENT_CALL_MAX_PARTICIPANTS,
  ApprovalRequestId,
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationThreadShell,
  type OrchestratorLiveDelegationInput,
  type OrchestratorLiveWorkEvent,
  type TurnId,
} from "@t3tools/contracts";
import {
  ACTION_APPROVAL_CHOICE,
  ACTION_APPROVAL_QUESTION_ID,
} from "@t3tools/shared/actionApproval";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { startedChatInteractionModeFrom } from "../../agentMode/agentModeSettings.ts";
import { OrchestratorLiveError } from "../../orchestrator/OrchestratorLive.ts";
import { expectReply, HEARD_GRACE_MS, takeBackUnheard } from "../../voice/callSpeech.ts";
import { alreadyDoneNote } from "../../voice/voiceActions.ts";
import type { QuickAnswerRequest } from "../../voice/VoiceLookups.ts";
import { callAddressing, groupCallNote, type CallDelegationTarget } from "../agentCallGroup.ts";
import { extractCallDelta, forwardedCallMessage, plainSpoken } from "./instructionsAndSpeech.ts";
import {
  isActionApprovalRequest,
  isCredentialRequest,
  openRequest,
  OPTION_ONLY_PROVIDERS,
  requestIdOf,
  requestText,
  spokenApprovalDecisionAmong,
  voiceAnswerableRequest,
  type CallThreadActivity,
} from "./requestsAndApprovals.ts";
import type { SessionLifecycle } from "./sessionLifecycle.ts";
import {
  CALL_MESSAGE_WINDOW,
  ended,
  forwardIdFor,
  runningTurnOf,
  type AgentCallLiveRuntime,
  type CallSession,
  type DelegationAnswer,
  type DelegationTarget,
  type Hearing,
  type SpokenAnswer,
  type SpokenReply,
} from "./sessionTypes.ts";
import { chatSpeech, type CallWatchStream } from "./watchStream.ts";
import {
  agentCallWorkEvent,
  FAILED_WORK,
  failedWork,
  PARTICIPANT_GONE,
  type AgentCallWatchTarget,
} from "./workEvents.ts";

export function makeCallDelegation(
  rt: AgentCallLiveRuntime,
  liveSession: SessionLifecycle["liveSession"],
  watchStream: CallWatchStream,
) {
  const { settingsService, calls, engine, projections, semaphore, sessions, nowMs } = rt;
  const { readView, leave, follow } = watchStream;

  /**
   * The person's yes or no to an approval, or null unless the call said that
   * exact request aloud: a yes to something else must not approve this one.
   */
  const approvalAnswer = (
    session: CallSession,
    threadId: ThreadId,
    approval: CallThreadActivity,
    spoken: SpokenReply,
  ): SpokenAnswer | null => {
    const decision = spokenApprovalDecisionAmong(spoken.replies);
    const requestId = requestIdOf(approval);
    if (decision === null || requestId === null) return null;
    const request = requestText(approval);
    const heading = plainSpoken(request).slice(0, 40);
    const readOut = (session.active ?? []).some(
      (target) =>
        target.threadId === threadId &&
        target.heardRequest !== null &&
        plainSpoken(target.heardRequest.text).includes(heading),
    );
    const rangAboutIt =
      spoken.voiceSpoke &&
      threadId === session.threadId &&
      session.approvalTopic === request.slice(0, 500).trim();
    if (!readOut && !rangAboutIt) return null;
    if (approval.kind === "approval.requested")
      return { requestId, decision: decision === "approve" ? "accept" : "decline" };
    return {
      requestId,
      answers: {
        [ACTION_APPROVAL_QUESTION_ID]:
          decision === "approve" ? ACTION_APPROVAL_CHOICE : spoken.words.slice(-2_000),
      },
    };
  };

  /**
   * A chat's open question: `answer` when the person's words can fill it,
   * else `dismissedRequestId` when forwarding them as a message dismisses it
   * (an option-only chat, whose question turn the message interrupts).
   */
  const openQuestion = (session: CallSession, threadId: ThreadId, spoken: SpokenReply) =>
    projections.getThreadDetailById(threadId, { messageLimit: 1, activityLimit: 80 }).pipe(
      Effect.map((thread): { answer: SpokenAnswer | null; dismissedRequestId: string | null } => {
        const none = { answer: null, dismissedRequestId: null };
        if (Option.isNone(thread)) return none;
        const open = openRequest(thread.value.activities, "user-input", {
          answered: session.answeredRequestIds,
          latestTurnId: thread.value.latestTurn?.turnId,
        });
        const approval =
          open !== undefined && isActionApprovalRequest(open)
            ? open
            : open === undefined
              ? openRequest(thread.value.activities, "approval", {
                  answered: session.answeredRequestIds,
                })
              : undefined;
        if (approval !== undefined) {
          const answer = approvalAnswer(session, threadId, approval, spoken);
          if (answer !== null) return { answer, dismissedRequestId: null };
        }
        if (open === undefined) return none;
        const providerName = thread.value.session?.providerName ?? null;
        const answer = voiceAnswerableRequest(open, providerName);
        const dismissed =
          answer === null &&
          providerName !== null &&
          OPTION_ONLY_PROVIDERS.has(providerName) &&
          !isActionApprovalRequest(open) &&
          !isCredentialRequest(open);
        return { answer, dismissedRequestId: dismissed ? requestIdOf(open) : null };
      }),
      Effect.orElseSucceed(() => ({ answer: null, dismissedRequestId: null })),
    );

  const takeBackSpeech = (session: CallSession, delegationId: string, arrivedAt: number) => {
    for (const { heard } of session.speech.values())
      takeBackUnheard(heard, delegationId, arrivedAt);
  };

  /**
   * Takes back what older delegations' streams sent in the HEARD_GRACE_MS
   * before a newer delegation arrived: the device had likely dropped them
   * already, so those chats are followed again and their requests repeated.
   */
  const reopenUnheard = (session: CallSession, delegationId: string, arrivedAt: number) => {
    takeBackSpeech(session, delegationId, arrivedAt);
    const recent = (hearing: Hearing | null) =>
      hearing !== null &&
      hearing.delegationId !== delegationId &&
      hearing.at >= arrivedAt - HEARD_GRACE_MS;
    for (const target of session.active ?? []) {
      if (recent(target.reported)) target.reported = null;
      if (recent(target.heardRequest)) target.heardRequest = null;
    }
  };

  /**
   * Notes a delegation as it reaches the host, before a fast-path lookup or
   * its turn in line: from now on the device reads its stream, not an older
   * one's.
   */
  const arrive = Effect.fnUntraced(function* (input: OrchestratorLiveDelegationInput) {
    const session = sessions.get(input.sessionId);
    if (session === undefined || input.sequence <= (session.newest?.sequence ?? 0)) return;
    session.newest = { delegationId: input.delegationId, sequence: input.sequence };
    reopenUnheard(session, input.delegationId, yield* nowMs);
  });

  /**
   * The person's words are about to go to this chat: what it writes from now
   * on is said on the call. `busyTurnId` is a turn already running on it,
   * which is someone else's unless the call still follows its work.
   */
  const expectReplyFrom = Effect.fnUntraced(function* (
    session: CallSession,
    threadId: ThreadId,
    busyTurnId: TurnId | null,
  ) {
    const thread = yield* projections
      .getThreadDetailById(threadId, { messageLimit: CALL_MESSAGE_WINDOW, activityLimit: 0 })
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(thread)) return;
    const written = thread.value.messages.filter((message) => message.role === "assistant");
    const speech = session.speech.get(threadId);
    if (speech === undefined || speech.heard.ended !== null)
      session.speech.set(threadId, chatSpeech(written, busyTurnId));
    else expectReply(speech.heard, written);
  });

  /**
   * Starts a new job from a call in a side chat of the agent's busy chat, so it
   * runs now instead of queueing behind that chat's turn. The side chat has
   * the conversation so far and acts as the agent.
   */
  const startAlongside = Effect.fnUntraced(function* (
    session: CallSession,
    source: OrchestrationThreadShell,
    job: {
      readonly id: string;
      readonly sentAt: string;
      readonly text: string;
      readonly words: string;
    },
  ) {
    const threadId = ThreadId.make(NodeCrypto.randomUUID());
    const title = `Call: ${job.words.slice(0, 60)}`;
    const interactionMode = yield* startedChatInteractionModeFrom(settingsService);
    const messageId = MessageId.make(`agent-call:${job.id}:alongside`);
    yield* engine.dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`agent-call:${job.id}:fork`),
      threadId,
      sourceThreadId: source.id,
      title,
      createdByThreadId: source.id,
      browserProfileThreadId: source.browserProfileThreadId ?? source.id,
      modelSelection: source.modelSelection,
      runtimeMode: source.runtimeMode,
      interactionMode,
      isSideChat: true,
      sideChatParentThreadId: source.id,
      createdAt: job.sentAt,
    });
    yield* expectReplyFrom(session, threadId, null);
    yield* engine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(`agent-call:${job.id}:alongside`),
      threadId,
      message: {
        messageId,
        role: "user",
        text: job.text,
        inputOrigin: "transcription",
        attachments: [],
      },
      modelSelection: source.modelSelection,
      titleSeed: title,
      runtimeMode: source.runtimeMode,
      interactionMode,
      createdAt: job.sentAt,
    });
    const work: AgentCallWatchTarget = {
      messageId,
      answeredRequestId: null,
      sentAt: job.sentAt,
      busyTurnId: null,
    };
    return { threadId, work };
  });

  /**
   * Passes what was said since the last delegation to the chats it is for —
   * the agent called, unless the person's latest words named chats added to
   * the call or addressed everyone (see `callAddressing`) — each as the
   * answer to its open question when it has one a spoken answer can fill,
   * otherwise as a user message, then streams their progress merged into
   * one. Retries of one delegation id reattach to the same work instead of
   * sending again; a delegation that found nothing new is not remembered, so
   * its retry reads the transcript again once the person's words have
   * arrived.
   */
  const delegateInOrder = Effect.fnUntraced(function* (
    input: OrchestratorLiveDelegationInput,
    alreadyDone: ReadonlyArray<string>,
  ) {
    const session = yield* liveSession(input.sessionId);
    const answer = (work: DelegationAnswer) =>
      "status" in work
        ? Stream.make({ ...work, delegationId: input.delegationId })
        : follow(session, work, input.delegationId);
    const existing = session.requests.get(input.delegationId);
    if (existing) {
      // Asked again: its stream broke, so what it said may not have been heard.
      if (session.newest?.delegationId === input.delegationId)
        takeBackSpeech(session, input.delegationId, yield* nowMs);
      return answer(existing);
    }
    const inOrder = input.sequence > session.lastSequence;
    const delta = extractCallDelta(input.context, session.forwardedFragments);
    if (inOrder && !delta.userText && !session.awaitingWords.has(input.delegationId)) {
      // The person's words can trail GPT-Live's delegation: end quietly
      // (empty text) and the device asks again once its transcript settles.
      session.awaitingWords.add(input.delegationId);
      return answer({ delegationId: input.delegationId, status: "completed", text: "" });
    }
    if (!inOrder || !delta.userText) {
      // Nothing new for the chats: an out-of-order delegation, or one still
      // without words when asked again. Stay with work whose reply has not
      // gone out, but never hand a reply the call already heard to a new
      // request, nor a request it already heard asked: those chats come
      // with later words. End quietly when nothing is left.
      const active = session.active;
      const unheard = (active ?? []).filter(
        (target) => target.reported === null && target.heardRequest === null,
      );
      const target: DelegationAnswer =
        active === null
          ? {
              delegationId: input.delegationId,
              status: "completed",
              text: "I didn't catch a new request. Ask the person to say it again.",
            }
          : unheard.length === 0
            ? { delegationId: input.delegationId, status: "completed", text: "" }
            : unheard;
      return answer(target);
    }
    const participants = Option.match(yield* calls.get(session.callId), {
      onNone: () => [],
      onSome: (call) => call.participants ?? [],
    });
    // A chat the last words went to, or one whose question the call read
    // out since, that asks a question a spoken answer can fill: unnamed words
    // answer it (see `callDelegationTargets`). An action approval, a question
    // only Solla Code can answer, one an earlier turn left open, or one the
    // person talked past (heard before their last words) keeps nobody's words.
    const { lastDelivery } = session;
    const spoken = {
      words: delta.latestUserText || delta.userText,
      replies: delta.repliesToAsk,
      voiceSpoke: /^assistant \[/mu.test(input.context),
    };
    const askedBy = (session.active ?? []).filter(
      (target) =>
        !target.primary &&
        participants.some((participant) => participant.threadId === target.threadId) &&
        (lastDelivery.targets.includes(target) ||
          (target.heardRequest !== null && target.heardRequest.sequence >= lastDelivery.sequence)),
    );
    const asking = new Set<ThreadId>();
    if (askedBy.length > 0)
      for (const threadId of [session.threadId, ...askedBy.map((target) => target.threadId)]) {
        const shell = yield* projections
          .getThreadShellById(threadId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (
          Option.isNone(shell) ||
          (!shell.value.hasPendingUserInput && !shell.value.hasPendingApprovals)
        )
          continue;
        if ((yield* openQuestion(session, threadId, spoken)).answer !== null) asking.add(threadId);
      }
    const addressing = callAddressing(
      delta.latestUserText || delta.userText,
      { threadId: session.threadId, name: session.agentName },
      participants,
      asking,
    );
    const chosen = addressing.targets.slice(0, 1 + AGENT_CALL_MAX_PARTICIPANTS);
    const onCall = [
      { threadId: session.threadId, name: session.agentName },
      ...participants.map((participant) => ({
        threadId: participant.threadId,
        name: participant.title,
      })),
    ];
    /** With chats added to the call, every message says who is on it. */
    const messageFor = (target: CallDelegationTarget) => {
      const note = alreadyDoneNote(alreadyDone);
      // The fast path runs only on a call with nobody else, so the note is the agent's own.
      if (participants.length === 0)
        return [forwardedCallMessage(delta), ...(note ? [note] : [])].join("\n\n");
      const others = onCall
        .filter((entry) => entry.threadId !== target.threadId)
        .map((entry) => entry.name);
      const forwarded = forwardedCallMessage(delta, target.primary ? undefined : session.agentName);
      return `${forwarded}\n${groupCallNote({ others, everyone: addressing.everyone })}`;
    };
    let undelivered = 0;
    const sendTo = Effect.fnUntraced(function* (
      target: CallDelegationTarget,
    ): Effect.fn.Return<DelegationTarget, OrchestratorLiveError> {
      const shell = yield* projections
        .getThreadShellById(target.threadId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(shell)) {
        if (target.primary) {
          // The chat was deleted: nothing can reach it, so the call is over.
          sessions.delete(input.sessionId);
          yield* calls.fail(session.callId);
          return yield* ended("This agent's chat is no longer available.");
        }
        // A chat added to the call went away: it leaves; the call goes on.
        yield* leave(session, target.threadId);
        return {
          ...target,
          work: failedWork(input.delegationId, PARTICIPANT_GONE),
          reported: null,
          heardRequest: null,
        };
      }
      const id = forwardIdFor(
        target.primary
          ? [input.sessionId, input.delegationId]
          : [input.sessionId, input.delegationId, target.threadId],
      );
      const commandId = CommandId.make(`agent-call:${id}`);
      const sentAt = DateTime.formatIso(yield* DateTime.now);
      if (
        input.alongside === true &&
        target.primary &&
        participants.length === 0 &&
        !shell.value.hasPendingApprovals &&
        !shell.value.hasPendingUserInput &&
        runningTurnOf(shell.value) !== null
      ) {
        const side = yield* startAlongside(session, shell.value, {
          id,
          sentAt,
          text: messageFor(target),
          words: delta.latestUserText || delta.userText,
        }).pipe(Effect.option);
        if (Option.isSome(side))
          return { ...target, ...side.value, reported: null, heardRequest: null };
      }
      const open =
        shell.value.hasPendingUserInput || shell.value.hasPendingApprovals
          ? yield* openQuestion(session, target.threadId, spoken)
          : { answer: null, dismissedRequestId: null };
      const question = open.answer;
      const messageId = MessageId.make(`agent-call:${id}`);
      const work: AgentCallWatchTarget =
        question === null
          ? {
              messageId,
              answeredRequestId: open.dismissedRequestId,
              sentAt,
              busyTurnId: runningTurnOf(shell.value),
            }
          : { messageId: null, answeredRequestId: question.requestId, sentAt, busyTurnId: null };
      yield* expectReplyFrom(session, target.threadId, work.busyTurnId);
      const speech = session.speech.get(target.threadId);
      if (question === null) speech?.messageIds.add(messageId);
      // The turn whose question the words answer is the call's from here.
      else if (speech !== undefined) speech.otherTurnId = null;
      const sent = (
        question === null
          ? // The person spoke to this chat directly: no sender chat.
            engine.dispatch({
              type: "thread.turn.start",
              commandId,
              threadId: target.threadId,
              message: {
                messageId,
                role: "user",
                text: messageFor(target),
                inputOrigin: "transcription",
                attachments: [],
              },
              // The composer's path: a busy chat steers it in or queues it.
              runtimeMode: shell.value.runtimeMode,
              interactionMode: shell.value.interactionMode,
              createdAt: sentAt,
            })
          : "decision" in question
            ? // The command the approval card sends.
              engine.dispatch({
                type: "thread.approval.respond",
                commandId,
                threadId: target.threadId,
                requestId: ApprovalRequestId.make(question.requestId),
                decision: question.decision,
                createdAt: sentAt,
              })
            : // The command the question card sends: the words answer every question.
              engine.dispatch({
                type: "thread.user-input.respond",
                commandId,
                threadId: target.threadId,
                requestId: ApprovalRequestId.make(question.requestId),
                answers:
                  "answers" in question
                    ? question.answers
                    : Object.fromEntries(
                        question.questionIds.map((questionId) => [
                          questionId,
                          delta.userText.slice(-8_000),
                        ]),
                      ),
                createdAt: sentAt,
              })
      ).pipe(
        Effect.mapError(
          () =>
            new OrchestratorLiveError({
              status: 502,
              detail: "I couldn't get started on that. Try again.",
            }),
        ),
      );
      if (chosen.length === 1) yield* sent;
      else if ((yield* Effect.result(sent))._tag === "Failure") {
        // One chat refusing doesn't hold up the others; it reads as failed.
        undelivered += 1;
        return {
          ...target,
          work: failedWork(input.delegationId, "I didn't catch that request."),
          reported: null,
          heardRequest: null,
        };
      }
      if (work.answeredRequestId !== null) session.answeredRequestIds.add(work.answeredRequestId);
      return { ...target, work, reported: null, heardRequest: null };
    });
    // Read how earlier words failed before dispatching more to the same chat:
    // the newer turn can replace it before the old stream is read. What the
    // chat wrote stays with `session.speech` until it is said.
    const previousFailures = new Map<ThreadId, string>();
    for (const previous of session.active ?? []) {
      if (previous.reported !== null || !chosen.some((next) => next.threadId === previous.threadId))
        continue;
      let event = "sentAt" in previous.work ? null : previous.work;
      if ("sentAt" in previous.work) {
        const view = Option.getOrNull(yield* readView(previous.threadId, previous.work));
        const speech = session.speech.get(previous.threadId);
        if (view !== null && speech !== undefined)
          event = agentCallWorkEvent({
            delegationId: input.delegationId,
            target: previous.work,
            view,
            speech,
            listener: null,
          });
      }
      if (event !== null && FAILED_WORK.has(event.status) && event.text)
        previousFailures.set(previous.threadId, event.text);
    }
    const delivered = yield* Effect.forEach(chosen, (target) =>
      sendTo(target).pipe(
        Effect.map((sent) => {
          const previousFailure = previousFailures.get(target.threadId);
          return previousFailure === undefined ? sent : { ...sent, previousFailure };
        }),
      ),
    );
    if (undelivered > 0 && !delivered.some((target) => "sentAt" in target.work))
      return yield* new OrchestratorLiveError({
        status: 502,
        detail: "I couldn't get started on that. Try again.",
      });
    // Chats still on the call whose reply to earlier words has not gone
    // out stay followed: the client drops an older delegation's stream once
    // a newer one starts, so their replies come with this one.
    const carried = (session.active ?? []).filter(
      (target) =>
        target.reported === null &&
        !delivered.some((next) => next.threadId === target.threadId) &&
        (target.primary ||
          participants.some((participant) => participant.threadId === target.threadId)),
    );
    const targets = [...delivered, ...carried];
    session.requests.set(input.delegationId, targets);
    session.active = targets;
    session.lastDelivery = { sequence: input.sequence, targets: delivered };
    session.lastSequence = input.sequence;
    session.forwardedFragments = new Set(delta.fragments);
    return answer(targets);
  });

  const delegate = Effect.fn("AgentCallLive.delegate")(function* (
    input: OrchestratorLiveDelegationInput,
    alreadyDone: ReadonlyArray<string> = [],
  ) {
    yield* arrive(input);
    return yield* semaphore.withPermits(1)(delegateInOrder(input, alreadyDone));
  });

  /**
   * What the fast path needs to try this delegation, or none when the chats
   * must take it: the words may be for someone else on the call, may answer
   * something a chat asked, or there is nothing new to answer. An agent acts by
   * voice only when its chat has full access; otherwise its chat does, asking
   * for approval as it always would.
   */
  const quickRequest = Effect.fn("AgentCallLive.quickRequest")(function* (
    input: OrchestratorLiveDelegationInput,
  ) {
    yield* arrive(input);
    const session = sessions.get(input.sessionId);
    if (
      session === undefined ||
      session.engine !== "gpt-live" ||
      session.requests.has(input.delegationId) ||
      input.sequence <= session.lastSequence ||
      !extractCallDelta(input.context, session.forwardedFragments).userText
    )
      return Option.none<QuickAnswerRequest>();
    const call = yield* calls.get(session.callId);
    if (Option.isSome(call) && (call.value.participants ?? []).length > 0)
      return Option.none<QuickAnswerRequest>();
    // Words on a chat waiting for an answer may be that answer.
    const shell = yield* projections
      .getThreadShellById(session.threadId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (
      Option.isSome(shell) &&
      (shell.value.hasPendingApprovals || shell.value.hasPendingUserInput)
    )
      return Option.none<QuickAnswerRequest>();
    return Option.some<QuickAnswerRequest>({
      callId: input.sessionId,
      requestId: input.delegationId,
      speaksFor: session.threadId,
      speakerName: session.agentName,
      transcript: input.context,
      canWorkAlongside: true,
      tellsOtherNews: false,
      authority:
        Option.isSome(shell) && shell.value.runtimeMode === "full-access" ? "full" : "read-only",
      confirmStops: true,
    });
  });

  /**
   * Says a fast-path answer on this delegation's stream, then keeps following
   * work still owed a reply: the device has dropped older streams by now, so
   * those replies would otherwise be lost.
   */
  const spokenBeside = Effect.fn("AgentCallLive.spokenBeside")(function* (
    input: OrchestratorLiveDelegationInput,
    text: string,
  ) {
    yield* arrive(input);
    const session = yield* liveSession(input.sessionId);
    const { delegationId } = input;
    const owed = (session.active ?? []).filter(
      (target) => target.reported === null && target.heardRequest === null,
    );
    const said = (status: OrchestratorLiveWorkEvent["status"]) =>
      Stream.succeed<OrchestratorLiveWorkEvent>({ delegationId, status, text });
    if (owed.length === 0) return said("completed");
    return said("waiting-input").pipe(Stream.concat(follow(session, owed, delegationId)));
  });

  return {
    delegate,
    quickRequest,
    spokenBeside,
  };
}

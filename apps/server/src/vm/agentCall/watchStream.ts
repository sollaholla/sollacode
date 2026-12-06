import type { OrchestratorLiveWorkEvent, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { activeTurnWorkSourceId } from "../../orchestration/agentModeContinuation.ts";
import { ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON } from "../../persistence/Services/ThreadWorkObligations.ts";
import { FULL_REPLY_IN_CHAT } from "./instructionsAndSpeech.ts";
import {
  UNCONFIRMED_STEER_RECHECK,
  type AgentCallLiveRuntime,
  type CallSession,
  type DelegationTarget,
  type Hearing,
} from "./sessionTypes.ts";
import {
  agentCallWorkEvent,
  callReplyShare,
  failedWork,
  mergeCallWorkEvents,
  PARTICIPANT_GONE,
  sameWorkEvent,
  TERMINAL_WORK,
  wakesCallWatch,
  type AgentCallThreadView,
  type AgentCallWatchTarget,
} from "./workEvents.ts";

export function makeCallWatchStream(rt: AgentCallLiveRuntime) {
  const { calls, engine, projections, obligations, nowMs } = rt;

  /**
   * A forwarded message's delivery from its obligation row. A row the reactor
   * completed to claim a steer is `unconfirmed` until the provider accepts it:
   * a refused steer puts the message back in line for its own turn.
   */
  const deliveryOf = (threadId: ThreadId, target: AgentCallWatchTarget) =>
    target.messageId === null
      ? Effect.succeed("settled" as const)
      : obligations
          .getByKey({
            threadId,
            sourceTurnId: activeTurnWorkSourceId(target.messageId),
            kind: "active-turn-recovery",
          })
          .pipe(
            Effect.map(
              Option.match({
                onNone: () => "settled" as const,
                onSome: (row) =>
                  row.state === "completed"
                    ? row.blockedReason === ACTIVE_TURN_STEER_DELIVERY_UNCONFIRMED_REASON
                      ? ("unconfirmed" as const)
                      : ("settled" as const)
                    : row.state === "cancelled"
                      ? ("cancelled" as const)
                      : ("pending" as const),
              }),
            ),
          );

  const readView = (threadId: ThreadId, target: AgentCallWatchTarget) =>
    Effect.gen(function* () {
      const shell = yield* projections.getThreadShellById(threadId);
      if (Option.isNone(shell)) return Option.some(null);
      const thread = yield* projections.getThreadDetailById(threadId, {
        messageLimit: 40,
        activityLimit: 80,
      });
      if (Option.isNone(thread)) return Option.some(null);
      return Option.some<AgentCallThreadView | null>({
        thread: thread.value,
        hasPendingApprovals: shell.value.hasPendingApprovals,
        hasPendingUserInput: shell.value.hasPendingUserInput,
        delivery: yield* deliveryOf(threadId, target),
      });
    }).pipe(Effect.orElseSucceed(() => Option.none<AgentCallThreadView | null>()));

  const workEvent = (
    target: AgentCallWatchTarget,
    delegationId: string,
    view: AgentCallThreadView | null,
    maxChars?: number,
  ): OrchestratorLiveWorkEvent =>
    view === null
      ? failedWork(delegationId, "I'm no longer available.")
      : agentCallWorkEvent({ delegationId, target, view, maxChars });

  /**
   * Work events for what one delegation passed a chat, until it replies or
   * fails. `gone` runs if the chat disappears (a chat added to the call
   * leaves it), which then reads as PARTICIPANT_GONE.
   */
  const watch = (
    threadId: ThreadId,
    target: AgentCallWatchTarget,
    delegationId: string,
    options: {
      readonly maxChars?: number | undefined;
      readonly gone?: Effect.Effect<void> | undefined;
    } = {},
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const wake = yield* Queue.sliding<void>(1);
        // Subscribe before the first read so a reply landing in between still wakes us.
        yield* engine.streamDomainEvents.pipe(
          Stream.filter((event) => wakesCallWatch(event, threadId)),
          Stream.runForEach(() => Queue.offer(wake, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Queue.offer(wake, undefined);
        // A provider without delivery receipts (Cursor) has its steer confirmed
        // by the reactor only once the merged turn ends, with no domain event.
        // While the last read saw an unconfirmed steer, one fiber re-reads the
        // row and wakes the watch when it moves, so the reply is not stranded.
        const scope = yield* Effect.scope;
        let awaitingSteer = false;
        const awaitSteerConfirmation = Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(UNCONFIRMED_STEER_RECHECK);
            const delivery = yield* deliveryOf(threadId, target).pipe(
              Effect.orElseSucceed(() => "unconfirmed" as const),
            );
            if (delivery !== "unconfirmed") break;
          }
          awaitingSteer = false;
          yield* Queue.offer(wake, undefined);
        });
        const followUnconfirmedSteer = (view: Option.Option<AgentCallThreadView | null>) =>
          awaitingSteer || Option.getOrNull(view)?.delivery !== "unconfirmed"
            ? Effect.void
            : Effect.sync(() => {
                awaitingSteer = true;
              }).pipe(
                Effect.andThen(
                  Effect.forkIn(awaitSteerConfirmation, scope, { startImmediately: true }),
                ),
                Effect.asVoid,
              );
        return Stream.fromQueue(wake).pipe(
          Stream.mapEffect(() =>
            readView(threadId, target).pipe(Effect.tap(followUnconfirmedSteer)),
          ),
          Stream.filter(Option.isSome),
          Stream.mapEffect(({ value: view }) =>
            view === null && options.gone !== undefined
              ? options.gone.pipe(Effect.as(failedWork(delegationId, PARTICIPANT_GONE)))
              : Effect.succeed(workEvent(target, delegationId, view, options.maxChars)),
          ),
          Stream.changesWith(sameWorkEvent),
          Stream.takeUntil((event) => TERMINAL_WORK.has(event.status)),
        );
      }),
    );

  /** Takes a chat that went away off the call; that never ends the call. */
  const leave = (session: CallSession, threadId: ThreadId) =>
    calls.removeParticipant(session.callId, threadId).pipe(Effect.ignore);

  /** Work events for one chat a delegation passed words to. */
  const followTarget = (
    session: CallSession,
    target: DelegationTarget,
    delegationId: string,
    maxChars?: number,
  ) => {
    const current =
      "sentAt" in target.work
        ? watch(target.threadId, target.work, delegationId, {
            maxChars,
            gone: target.primary ? undefined : leave(session, target.threadId),
          })
        : Stream.make({ ...target.work, delegationId });
    return target.previousReply
      ? Stream.concat(
          Stream.make({
            delegationId,
            status: "waiting-input" as const,
            text: target.previousReply,
          }),
          current,
        )
      : current;
  };

  /**
   * What one delegation passed its chats, as one stream of work events. Only
   * the agent called: its own events, unchanged. Otherwise each chat's events
   * merged (see `mergeCallWorkEvents`). Either way a chat whose finished
   * reply goes out is marked `reported`, and one whose request goes out
   * `heardRequest`, while this is the newest delegation (see `Hearing`).
   */
  const follow = (
    session: CallSession,
    targets: ReadonlyArray<DelegationTarget>,
    delegationId: string,
  ): Stream.Stream<OrchestratorLiveWorkEvent> => {
    /** Marks what this stream sent as heard, unless a newer delegation already took over. */
    const heard = (mark: (hearing: Hearing) => void) =>
      Effect.map(nowMs, (at) => {
        const newest = session.newest;
        if (newest?.delegationId === delegationId)
          mark({ delegationId, sequence: newest.sequence, at });
      });
    const [only] = targets;
    if (only !== undefined && targets.length === 1 && only.primary)
      return followTarget(session, only, delegationId).pipe(
        Stream.tap((event) =>
          heard((hearing) => {
            if (TERMINAL_WORK.has(event.status)) only.reported = hearing;
            if (event.status === "waiting-input" || event.status === "pending-approval")
              only.heardRequest = { ...hearing, text: event.text };
          }),
        ),
      );
    const maxChars =
      callReplyShare(targets.map((target) => target.name)) - FULL_REPLY_IN_CHAT.length - 1;
    return Stream.mergeAll(
      targets.map((target, index) =>
        followTarget(session, target, delegationId, maxChars).pipe(
          Stream.map((event) => ({ index, event })),
        ),
      ),
      { concurrency: "unbounded" },
    ).pipe(
      Stream.mapAccum(
        () => ({
          latest: targets.map((): OrchestratorLiveWorkEvent | null => null),
          heard: new Set<number>(),
          // A retry of this delegation says its requests again: the device
          // may not have got them before the stream broke.
          requests: targets.map((target) =>
            target.heardRequest === null || target.heardRequest.delegationId === delegationId
              ? null
              : target.heardRequest.text,
          ),
        }),
        (state, { index, event }) => {
          const latest = state.latest.with(index, event);
          const merged = mergeCallWorkEvents({
            delegationId,
            targets: targets.map((target, at) => ({
              name: target.name,
              event: latest[at] ?? null,
              reported: state.heard.has(at),
              heardRequest: state.requests[at] ?? null,
            })),
          });
          const requests = state.requests.map((request, at) =>
            merged.asked.includes(at) ? (latest[at]?.text ?? request) : request,
          );
          return [
            { latest, heard: new Set([...state.heard, ...merged.reported]), requests },
            [{ ...merged, requests }],
          ] as const;
        },
      ),
      Stream.tap(({ reported, asked, requests }) =>
        heard((hearing) => {
          for (const at of reported) {
            const target = targets[at];
            if (target !== undefined) target.reported = hearing;
          }
          for (const at of asked) {
            const target = targets[at];
            const text = requests[at];
            if (target !== undefined && typeof text === "string")
              target.heardRequest = { ...hearing, text };
          }
        }),
      ),
      Stream.map(({ events }) => events),
      Stream.flattenIterable,
      Stream.changesWith(sameWorkEvent),
      Stream.takeUntil((event) => TERMINAL_WORK.has(event.status)),
    );
  };

  return {
    readView,
    workEvent,
    leave,
    follow,
  };
}

export type CallWatchStream = ReturnType<typeof makeCallWatchStream>;

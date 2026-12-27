import * as NodeCrypto from "node:crypto";
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import { parseRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import {
  CommandId,
  isVibeIntakeThreadId,
  isVibeWorkerThreadId,
  MessageId,
  type ModelSelection,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
  type UsageLimitPauseInfo,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  clampInteractionMode,
  clampRuntimeMode,
  defaultChildInteractionMode,
  isInteractionModeEscalation,
  isRuntimeModeMorePermissive,
  startedChatRuntimeMode,
} from "../../runtimeModeCeiling.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { sendOrHold } from "../../../vibe/sendOrHold.ts";
import { VibeBoards } from "../../../vibe/VibeBoards.ts";
import {
  availableAlternativeProviders,
  consultSendBlock,
  detectThreadUsageLimit,
  findProviderUsageLimit,
  formatMessageUsageLimitRefusal,
  formatMidWaitUsageLimitStatus,
  formatStartUsageLimitRefusal,
  usageLimitErrorCode,
} from "../../../provider/usageLimitStatus.ts";
import {
  beginAskWait,
  endAskWait,
  noteAskAnswered,
  noteAskReported,
} from "../../../spawnedChats/askWaits.ts";
import {
  ASK_WINDOW_MS,
  type ConsultActor,
  type ConsultAskLog,
  type ConsultDirectReplyRegistry,
  type ConsultDirectReplyWaiter,
  type ConsultWaitRegistry,
  consultResult,
  DEFAULT_WAIT_MS,
  DELEGATION_WORKER_THREAD_PREFIX,
  directReplyKey,
  failed,
  isInternalProject,
  MAX_ASKS_PER_WINDOW,
  MAX_OPEN_CREATED_THREADS,
  MAX_RELAY_DEPTH,
  MAX_WAIT_MS,
  owningAgentOf,
  readActorUpstream,
  readConsultShell,
  requireTarget,
  resolveCaller,
  resolveMaxChars,
  senderLabelOf,
  sliceConsultText,
  titleFromQuestion,
  wakesReplyWait,
} from "./context.ts";
import { deliveryStatus, readDelivery, recovery } from "./delivery.ts";
import {
  WorkspaceConsultFailedError,
  WorkspaceConsultInvalidInputError,
  WorkspaceConsultNotFoundError,
  WorkspaceConsultRefusedError,
  type WorkspaceConsultInput,
} from "./types.ts";

const encodeAskIdentity = Schema.encodeEffect(Schema.UnknownFromJsonString);

export const handleAsk = Effect.fn("WorkspaceConsult.ask")(function* (
  actor: ConsultActor,
  input: WorkspaceConsultInput,
  askLog: ConsultAskLog,
  waits: ConsultWaitRegistry,
  directReplies: ConsultDirectReplyRegistry,
) {
  const question = input.question;
  if (question === undefined || question.trim().length === 0) {
    return yield* new WorkspaceConsultInvalidInputError({
      action: input.action,
      missing: "question",
    });
  }
  const projection = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const providerRegistry = yield* ProviderRegistry;
  const crypto = yield* Crypto.Crypto;
  const boards = yield* Effect.serviceOption(VibeBoards);
  const readProviders = () => providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => []));

  const randomId = crypto.randomUUIDv4.pipe(
    Effect.mapError(() =>
      failed("generating command identifiers")(new Error("id generation failed")),
    ),
  );

  const shell = yield* readConsultShell;
  const caller = yield* resolveCaller(actor, shell.threads);
  const callerThread = shell.threads.find((thread) => thread.id === actor.threadId);
  const callerRuntimeMode: RuntimeMode =
    actor.kind === "remote"
      ? (actor.runtimeMode ?? "approval-required")
      : (callerThread?.runtimeMode ?? "approval-required");
  const callerInteractionMode: ProviderInteractionMode =
    actor.kind === "remote"
      ? (actor.interactionMode ?? "default")
      : (callerThread?.interactionMode ?? "default");
  const senderThreadTitle =
    actor.kind === "remote"
      ? actor.label
      : senderLabelOf(actor.threadId, callerThread, caller.agent?.name);
  const upstream = yield* readActorUpstream(actor, waits);
  // The orchestrator speaks for the person, but not while it is carrying out
  // a request from another computer: its messages keep that sender, so the
  // approval rules treat the work the same as if it had come directly.
  const relayedFrom =
    actor.kind === "local" && isOrchestratorThreadId(actor.threadId)
      ? [...upstream.senders].find((id) => parseRemoteThreadId(id) !== null)
      : undefined;
  const senderThreadId =
    actor.kind === "remote" ? actor.senderThreadId : (relayedFrom ?? actor.threadId);

  // Either continue an existing conversation, or open a fresh thread in a
  // project so the exchange stays self-contained.
  let destination:
    | { readonly kind: "thread"; readonly thread: OrchestrationThreadShell }
    | {
        readonly kind: "project";
        readonly project: OrchestrationProjectShell;
        readonly modelSelection: ModelSelection;
      };
  if (input.threadId !== undefined) {
    const target = yield* requireTarget(actor, shell.threads, input.threadId, caller.family, {
      allowArchived: false,
    });
    // A stopped agent stays idle until the person starts it; a question
    // must not wake it, or one of its side chats, behind their back.
    const targetAgent = yield* owningAgentOf(target.id).pipe(
      Effect.mapError(failed("checking the asked agent")),
    );
    if (
      Option.isSome(targetAgent) &&
      (targetAgent.value.status === "stopped" || targetAgent.value.status === "stopping")
    ) {
      return yield* new WorkspaceConsultRefusedError({
        reason: `${targetAgent.value.name} is stopped, so it cannot answer in thread "${target.id}". The person can start it again from its chat. ${recovery}`,
      });
    }
    destination = { kind: "thread", thread: target };
  } else {
    if (input.projectId === undefined) {
      return yield* new WorkspaceConsultInvalidInputError({
        action: input.action,
        missing: "projectId or threadId",
      });
    }
    const projectId = input.projectId;
    const project = shell.projects.find(
      (candidate) => candidate.id === projectId && !isInternalProject(candidate.id),
    );
    if (!project) {
      return yield* new WorkspaceConsultNotFoundError({ kind: "project", id: projectId });
    }
    // Delegated work stays one generation deep: a worker, or work a
    // delegation reached, may ask existing threads, but opening new ones
    // would let it fan out unbounded work. A named agent's own chat is not
    // delegated work merely because a delegation to it is still queued.
    if (upstream.delegated || actor.threadId.startsWith(DELEGATION_WORKER_THREAD_PREFIX)) {
      return yield* new WorkspaceConsultRefusedError({
        reason:
          "Delegated work cannot open new conversations. Ask an existing thread with threadId instead.",
      });
    }
    // Only threads `ask` itself opens count: side chats and delegated
    // workers also record their creator, but they are not conversations
    // opened in a project.
    const openCreated = shell.threads.filter(
      (thread) =>
        thread.createdByThreadId === actor.threadId &&
        thread.archivedAt === null &&
        thread.isSideChat !== true &&
        !isInternalProject(thread.projectId),
    ).length;
    if (openCreated >= MAX_OPEN_CREATED_THREADS) {
      return yield* new WorkspaceConsultRefusedError({
        reason: `This chat already has ${openCreated} open conversations it opened with ask. Continue one of them with threadId, or ask the person to archive some.`,
      });
    }
    const modelSelection =
      project.defaultModelSelection ?? shell.threads[0]?.modelSelection ?? null;
    if (modelSelection === null) {
      return yield* new WorkspaceConsultFailedError({
        operation: "choosing a model for the new conversation",
        detail: "the project has no default model",
      });
    }
    destination = { kind: "project", project, modelSelection };
  }

  // Resolve saved asks before handing off a direct reply. A newer waiter
  // must never receive a replay of an earlier question.
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const target = destination.kind === "thread" ? destination.thread : undefined;
  // The orchestration engine deduplicates command IDs durably, including concurrent
  // dispatches. Never bind a retry to a different sender, target or question.
  const scope =
    input.retryKey !== undefined
      ? ["key", input.retryKey]
      : ["turn", callerThread?.latestTurn?.turnId ?? Math.floor(nowMs / ASK_WINDOW_MS)];
  const sendKey = target
    ? NodeCrypto.createHash("sha256")
        .update(
          yield* encodeAskIdentity([
            actor.threadId,
            senderThreadId,
            target.id,
            scope,
            question,
          ]).pipe(Effect.mapError(failed("encoding an ask identity"))),
        )
        .digest("hex")
    : yield* randomId;
  const messageId = MessageId.make("consult-" + sendKey);
  const previous =
    target && projection.getThreadMessageById
      ? Option.getOrNull(
          yield* projection
            .getThreadMessageById(target.id, messageId)
            .pipe(Effect.mapError(failed("checking a previous ask"))),
        )
      : null;
  if (previous && target) {
    const outcome = yield* readDelivery(projection, target.id, messageId, previous.createdAt);
    return consultResult({
      action: "ask",
      threadId: target.id,
      messageId,
      delivery: outcome.delivery,
      answered: outcome.delivery === "answered",
      ...(outcome.delivery === "answered" ? { answerMessageId: outcome.reply.id } : {}),
      status: "Already saved. " + deliveryStatus(target.id, messageId, outcome.delivery),
    });
  }

  // Wait for the reply, but never indefinitely: the caller gets the thread
  // id either way and can poll `read_thread`.
  const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, Math.trunc(input.waitMs ?? DEFAULT_WAIT_MS)));

  // Direct-reply handoff: if the target chat is currently blocked in a live
  // waiting `ask` for our answer and we call back with `waitMs: 0`, resolve
  // its live wait directly instead of rejecting with a loop error or
  // interrupting its turn.
  if (destination.kind === "thread" && waitMs === 0) {
    const candidates =
      actor.kind === "local" ? [actor.threadId, ...caller.family] : [actor.threadId];
    const seenCandidates = new Set<ThreadId>();
    for (const candidate of candidates) {
      if (seenCandidates.has(candidate)) continue;
      seenCandidates.add(candidate);
      const key = directReplyKey(candidate, destination.thread.id);
      const waiters = directReplies.get(key);
      if (waiters === undefined) continue;
      while (waiters.length > 0) {
        const waiter = waiters.shift()!;
        if (waiters.length === 0) directReplies.delete(key);
        const delivered = yield* Deferred.succeed(waiter.deferred, question);
        if (delivered) {
          if (actor.kind === "local" && isVibeIntakeThreadId(actor.threadId)) {
            if (Option.isSome(boards)) {
              yield* boards.value
                .recordAutoIntakeRouting({
                  intakeThreadId: actor.threadId,
                  outcome: "notified_thread",
                  targetThreadId: destination.thread.id,
                })
                .pipe(Effect.ignoreCause({ log: true }));
            }
          }
          return consultResult({
            action: "ask",
            status: `Delivered your reply directly to "${destination.thread.title}" (it was waiting on your answer).`,
            threadId: destination.thread.id,
            answered: true,
            delivery: "answered",
          });
        }
      }
    }
  }

  const recentAsks = (askLog.get(actor.threadId) ?? []).filter((at) => nowMs - at < ASK_WINDOW_MS);
  const requireAskBudget =
    recentAsks.length < MAX_ASKS_PER_WINDOW
      ? Effect.void
      : Effect.fail(
          new WorkspaceConsultRefusedError({
            reason: `This chat has asked other chats ${recentAsks.length} times in the last 10 minutes. Wait a few minutes before asking again; poll read_thread for replies already on their way.`,
          }),
        );
  const countAsk = Effect.sync(() => {
    for (const [threadId, times] of askLog) {
      if (times.every((at) => nowMs - at >= ASK_WINDOW_MS)) askLog.delete(threadId);
    }
    askLog.set(actor.threadId, [...recentAsks, nowMs]);
  });

  // The Builder of a waiting Vibe ticket reads this when the ticket goes on. Nothing starts now, so
  // the checks below, about who waits for whom and whether the chat can run, do not apply.
  const sendUnlessWaiting = <A, E, R>(threadId: ThreadId, send: Effect.Effect<A, E, R>) =>
    sendOrHold({
      boards,
      message: {
        threadId,
        messageId,
        senderThreadId,
        senderTitle: senderThreadTitle,
        ...(relayedFrom === undefined ? {} : { writtenBy: actor.threadId }),
        text: question,
      },
      send,
      onBoardError: (error) => new WorkspaceConsultRefusedError({ reason: error.message }),
    });
  const savedForBuilder = (threadId: ThreadId, itemTitle: string) =>
    consultResult({
      action: "ask",
      threadId,
      messageId,
      delivery: "queued",
      answered: false,
      status: `Saved for the Builder of the Vibe ticket "${itemTitle}", which is waiting without an agent slot. It reads this when the ticket goes on, so do not send it again or wait for a reply.`,
    });
  if (destination.kind === "thread" && isVibeWorkerThreadId(destination.thread.id)) {
    yield* requireAskBudget;
    const { id } = destination.thread;
    const outcome = yield* sendUnlessWaiting(id, Effect.void);
    if (outcome.held) {
      yield* countAsk;
      return savedForBuilder(id, outcome.itemTitle);
    }
  }

  // Loop guard: at most MAX_RELAY_DEPTH chats may be blocked waiting along
  // one chain, and a chat never asks back one that is waiting on it
  // (A asking B while answering B). Only live waits count: a sender whose
  // ask was send-only, or whose wait has already returned, holds nothing
  // open, so a long-running chat is not locked out by its own history.
  if (destination.kind === "thread" && upstream.chats.has(destination.thread.id)) {
    return yield* new WorkspaceConsultRefusedError({
      reason: `"${destination.thread.title}" is waiting on this chat's answer, so asking it back would loop.${waitMs > 0 ? " Pass waitMs 0 to deliver your answer directly, or reply in this chat instead." : " Reply in this chat instead."}`,
    });
  }
  if (upstream.depth >= MAX_RELAY_DEPTH) {
    return yield* new WorkspaceConsultRefusedError({
      reason: `This request is already ${upstream.depth} chats deep, each waiting on the next. Answer with what you have instead of asking another chat.`,
    });
  }

  // Guard against steering into an already-running higher-privilege turn
  // (a running turn keeps its active session sandbox even if a steered
  // message carries a stricter mode).
  if (
    destination.kind === "thread" &&
    destination.thread.latestTurn?.state === "running" &&
    (isRuntimeModeMorePermissive(destination.thread.runtimeMode, callerRuntimeMode) ||
      isInteractionModeEscalation(destination.thread.interactionMode, callerInteractionMode))
  ) {
    return yield* new WorkspaceConsultRefusedError({
      reason: `"${destination.thread.title}" is currently running a higher-access turn (${destination.thread.runtimeMode}/${destination.thread.interactionMode}) that exceeds this chat's ceiling (${callerRuntimeMode}/${callerInteractionMode}). Wait for it to finish before asking it.`,
    });
  }

  const targetLabel =
    destination.kind === "thread"
      ? 'thread "' + destination.thread.id + '"'
      : 'project "' + destination.project.id + '"';
  const refuse = (cause: string) =>
    new WorkspaceConsultRefusedError({
      reason: `Cannot send to ${targetLabel}: ${cause}. ${recovery}`,
    });
  const providers = yield* providerRegistry.getProviders.pipe(
    Effect.catchCause(() => Effect.fail(refuse("provider readiness could not be checked"))),
  );
  if (destination.kind === "thread") {
    const usageLimit = detectThreadUsageLimit(destination.thread, providers, nowMs);
    if (usageLimit !== null) {
      const alternatives = availableAlternativeProviders(
        providers,
        usageLimit.providerInstanceId,
        nowMs,
      );
      return yield* new WorkspaceConsultRefusedError({
        reason: formatMessageUsageLimitRefusal({
          targetLabel: `"${destination.thread.title}"`,
          usageLimit,
          alternatives,
        }),
        code: usageLimitErrorCode(usageLimit),
        usageLimit,
      });
    }
  } else {
    const usageLimit = findProviderUsageLimit(destination.modelSelection, providers, nowMs);
    if (usageLimit !== null) {
      const alternatives = availableAlternativeProviders(
        providers,
        usageLimit.providerInstanceId,
        nowMs,
      );
      return yield* new WorkspaceConsultRefusedError({
        reason: formatStartUsageLimitRefusal({
          actionLabel: `start a new conversation in "${destination.project.title}"`,
          usageLimit,
          alternatives,
        }),
        code: usageLimitErrorCode(usageLimit),
        usageLimit,
      });
    }
  }

  const selection =
    destination.kind === "thread" ? destination.thread.modelSelection : destination.modelSelection;
  const stoppedByPerson =
    target?.session?.status === "stopped" && projection.isThreadStoppedByPerson
      ? yield* projection
          .isThreadStoppedByPerson(target.id)
          .pipe(Effect.mapError(failed("checking whether the chat was stopped")))
      : false;
  const blocked = consultSendBlock(selection, providers, target, stoppedByPerson);
  if (blocked) return yield* refuse(blocked);

  yield* requireAskBudget;
  yield* countAsk;

  // A waiting ask blocks this chat's turn right here in this process, so
  // the block is registered where every depth walk can see it, under the
  // sender id the question's message records, and released however the
  // wait ends: a reply, the timeout, or the asking fiber dying. A
  // send-only ask registers nothing.
  const registeredAsWaiting = <A, E, R>(self: Effect.Effect<A, E, R>) =>
    waitMs === 0
      ? self
      : Effect.suspend(() => {
          waits.set(senderThreadId, (waits.get(senderThreadId) ?? 0) + 1);
          return self;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              const open = waits.get(senderThreadId) ?? 0;
              if (open > 1) waits.set(senderThreadId, open - 1);
              else waits.delete(senderThreadId);
            }),
          ),
        );
  type AskReplyOutcome =
    | { readonly kind: "message"; readonly id: MessageId; readonly text: string }
    | { readonly kind: "direct"; readonly text: string }
    | { readonly kind: "usage-limit"; readonly usageLimit: UsageLimitPauseInfo }
    | null;
  const askAndAwaitReply = Effect.gen(function* () {
    const askedAt = DateTime.formatIso(now);
    let targetId: ThreadId;
    let delivery: "queued" | "accepted" | "failed" = "queued";
    if (destination.kind === "thread") {
      targetId = destination.thread.id;
    } else {
      targetId = ThreadId.make(yield* randomId);
    }

    const dispatchFailure = () =>
      new WorkspaceConsultFailedError({
        operation: "sending the question",
        detail: `Delivery to thread "${targetId}" could not be confirmed. Do not resend. Check read_thread with threadId "${targetId}" and messageId "${messageId}". ${recovery}`,
      });
    const directReplyDeferred = waitMs > 0 ? yield* Deferred.make<string>() : null;
    const directWaiter: ConsultDirectReplyWaiter | null =
      directReplyDeferred === null ? null : { deferred: directReplyDeferred };
    const directKey = directReplyKey(targetId, senderThreadId);
    const withDirectReplyWaiter = <A, E, R>(self: Effect.Effect<A, E, R>) =>
      directWaiter === null
        ? self
        : Effect.suspend(() => {
            const list = directReplies.get(directKey) ?? [];
            list.push(directWaiter);
            directReplies.set(directKey, list);
            return self;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                const list = directReplies.get(directKey);
                if (list === undefined) return;
                const index = list.indexOf(directWaiter);
                if (index >= 0) list.splice(index, 1);
                if (list.length === 0) directReplies.delete(directKey);
              }),
            ),
          );

    return yield* withDirectReplyWaiter(
      Effect.gen(function* () {
        if (destination.kind === "thread") {
          const target = destination.thread;
          const dispatchedRuntimeMode = clampRuntimeMode(target.runtimeMode, callerRuntimeMode);
          const dispatchedInteractionMode = clampInteractionMode(
            target.interactionMode,
            callerInteractionMode,
          );
          // The ticket may have started to wait since the first look.
          const outcome = yield* sendUnlessWaiting(
            targetId,
            engine
              .dispatch({
                type: "thread.turn.start",
                commandId: CommandId.make("consult-start-" + sendKey),
                threadId: targetId,
                message: {
                  messageId,
                  role: "user",
                  senderThreadId,
                  senderThreadTitle,
                  text: question,
                  attachments: [],
                },
                runtimeMode: dispatchedRuntimeMode,
                interactionMode: dispatchedInteractionMode,
                createdAt: askedAt,
              })
              .pipe(Effect.mapError(dispatchFailure)),
          );
          if (outcome.held) return { heldBy: outcome.itemTitle, targetId };
        } else {
          const { project, modelSelection } = destination;
          // Clamped to `min(caller.runtimeMode, "auto")`: a consulted
          // thread never widens past its starter and never silently
          // receives `full-access` in another project.
          const consultedRuntimeMode = startedChatRuntimeMode(callerRuntimeMode);
          const consultedInteractionMode = defaultChildInteractionMode(
            callerInteractionMode,
            "default",
          );
          yield* engine
            .dispatch({
              type: "thread.create",
              commandId: CommandId.make(yield* randomId),
              threadId: targetId,
              projectId: project.id,
              title: input.title ?? titleFromQuestion(question),
              createdByThreadId: actor.threadId,
              // A chat on another computer has no browser here: the project's is used.
              ...(actor.kind === "local"
                ? {
                    browserProfileThreadId: callerThread?.browserProfileThreadId ?? actor.threadId,
                  }
                : {}),
              modelSelection,
              interactionMode: consultedInteractionMode,
              // Clamped to `min(caller.runtimeMode, "auto")`: a consulted
              // thread never widens past its starter and never silently
              // receives `full-access` in another project.
              runtimeMode: consultedRuntimeMode,
              branch: null,
              worktreePath: null,
              createdAt: askedAt,
            })
            .pipe(Effect.mapError(failed("opening a conversation")));
          yield* engine
            .dispatch({
              type: "thread.turn.start",
              commandId: CommandId.make("consult-start-" + sendKey),
              threadId: targetId,
              message: {
                messageId,
                role: "user",
                senderThreadId,
                senderThreadTitle,
                text: question,
                attachments: [],
              },
              modelSelection,
              titleSeed: input.title ?? titleFromQuestion(question),
              runtimeMode: consultedRuntimeMode,
              interactionMode: consultedInteractionMode,
              createdAt: askedAt,
            })
            .pipe(Effect.mapError(dispatchFailure));
        }
        if (actor.kind === "local" && isVibeIntakeThreadId(actor.threadId)) {
          if (Option.isSome(boards)) {
            yield* boards.value
              .recordAutoIntakeRouting({
                intakeThreadId: actor.threadId,
                outcome: "notified_thread",
                targetThreadId: targetId,
              })
              .pipe(Effect.ignoreCause({ log: true }));
          }
        }

        // Keep waiting while queued or accepted. Only the matching message's
        // reply or failure (or a usage pause) should end this wait.
        const checkReply = Effect.gen(function* (): Effect.fn.Return<
          Option.Option<AskReplyOutcome>,
          WorkspaceConsultFailedError
        > {
          const current = yield* projection
            .getThreadShellById(targetId)
            .pipe(Effect.mapError(dispatchFailure));
          if (Option.isNone(current)) {
            delivery = "failed";
            return Option.some(null);
          }
          // Wake immediately if the target chat hits a usage limit or runs out
          // of credits mid-wait, even before a new turn finishes projecting.
          const currentProviders = yield* readProviders();
          const checkNowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const pausedUsageLimit = detectThreadUsageLimit(
            current.value,
            currentProviders,
            checkNowMs,
            { checkProviderHeadroom: false },
          );
          if (pausedUsageLimit !== null) {
            const turnKey = current.value.latestTurn?.turnId ?? "none";
            noteAskReported(
              targetId,
              actor.threadId,
              `blocked:${pausedUsageLimit.reason}:${turnKey}`,
            );
            return Option.some({
              kind: "usage-limit" as const,
              usageLimit: pausedUsageLimit,
            });
          }
          const receipt = yield* readDelivery(projection, targetId, messageId, askedAt);
          if (receipt.delivery === "answered") {
            noteAskAnswered(targetId, actor.threadId, receipt.turnId);
            return Option.some({
              kind: "message" as const,
              id: receipt.reply.id,
              text: receipt.reply.text,
            });
          }
          delivery = receipt.delivery;
          return delivery === "failed" ? Option.some(null) : Option.none();
        });

        // Each event on the thread wakes one re-check; nothing polls on a timer.
        const awaitReply = Effect.gen(function* () {
          const wake = yield* Queue.sliding<void>(1);
          // Subscribe before the first check so a reply landing in between still wakes us.
          yield* engine.streamDomainEvents.pipe(
            Stream.filter((event) => wakesReplyWait(event, targetId)),
            Stream.runForEach(() => Queue.offer(wake, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          );
          const first = yield* checkReply;
          if (Option.isSome(first)) return first;
          const waitForTurnReply = Effect.gen(function* () {
            while (true) {
              yield* Queue.take(wake);
              const next = yield* checkReply;
              if (Option.isSome(next)) return next.value;
            }
          });
          const waitEffect =
            directReplyDeferred === null
              ? waitForTurnReply
              : Effect.raceFirst(
                  waitForTurnReply,
                  Deferred.await(directReplyDeferred).pipe(
                    Effect.map((text): AskReplyOutcome => ({ kind: "direct", text })),
                  ),
                );
          return yield* waitEffect.pipe(Effect.timeoutOption(Duration.millis(waitMs)));
        }).pipe(Effect.scoped);
        const outcome =
          waitMs === 0
            ? yield* checkReply
            : yield* Effect.suspend(() => {
                beginAskWait(targetId, actor.threadId);
                return awaitReply;
              }).pipe(Effect.ensuring(Effect.sync(() => endAskWait(targetId, actor.threadId))));
        return { heldBy: null, targetId, outcome, delivery };
      }),
    );
  });
  const asked = yield* registeredAsWaiting(askAndAwaitReply);
  if (asked.heldBy !== null) return savedForBuilder(asked.targetId, asked.heldBy);
  const { targetId, outcome, delivery } = asked;
  const resolvedAnswer = Option.getOrNull(outcome);
  const where = destination.kind === "project" ? "a new conversation" : "that conversation";

  if (resolvedAnswer?.kind === "direct") {
    return consultResult({
      action: "ask",
      status: `Asked ${where} and received a reply.`,
      threadId: targetId,
      messageId,
      delivery: "answered",
      answered: true,
      answer: resolvedAnswer.text,
    });
  }
  if (resolvedAnswer?.kind === "message") {
    const sliced = sliceConsultText(resolvedAnswer.text, {
      threadId: targetId,
      messageId: resolvedAnswer.id,
      charOffset: 0,
      maxChars: resolveMaxChars(input.maxChars),
    });
    return consultResult({
      action: "ask",
      status: sliced.truncated
        ? `Asked ${where} and received a reply (${sliced.textChars} chars; truncated at ${sliced.nextCharOffset}). Call read_thread with threadId "${targetId}", messageId "${resolvedAnswer.id}", charOffset ${sliced.nextCharOffset} to read the rest.`
        : `Asked ${where} and received a reply.`,
      threadId: targetId,
      messageId,
      delivery: "answered",
      answered: true,
      answer: sliced.text,
      ...(sliced.truncated
        ? {
            answerMessageId: resolvedAnswer.id,
            answerTotalChars: sliced.textChars,
            answerTruncated: true,
            ...(sliced.nextCharOffset !== undefined
              ? { answerNextCharOffset: sliced.nextCharOffset }
              : {}),
          }
        : {}),
    });
  }

  if (resolvedAnswer?.kind === "usage-limit") {
    const latestProviders = yield* readProviders();
    const latestNowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const alternatives = availableAlternativeProviders(
      latestProviders,
      resolvedAnswer.usageLimit.providerInstanceId,
      latestNowMs,
    );
    const targetLabel =
      destination.kind === "thread" ? `"${destination.thread.title}"` : "The new conversation";
    return consultResult({
      action: "ask",
      status:
        formatMidWaitUsageLimitStatus({
          targetLabel,
          usageLimit: resolvedAnswer.usageLimit,
          alternatives,
        }) +
        " " +
        deliveryStatus(targetId, messageId, "failed"),
      threadId: targetId,
      answered: false,
      messageId,
      delivery: "failed",
      pausedOnUsageLimit: true,
      usageLimit: resolvedAnswer.usageLimit,
    });
  }

  return consultResult({
    action: "ask",
    status: deliveryStatus(targetId, messageId, delivery),
    messageId,
    delivery,
    threadId: targetId,
    answered: false,
  });
});

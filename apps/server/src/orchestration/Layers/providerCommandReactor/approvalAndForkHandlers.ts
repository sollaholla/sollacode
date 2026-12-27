import { USER_INPUT_RESPONSE_ID_PREFIX } from "@t3tools/shared/userMessagePresentation";
import {
  CommandId,
  EventId,
  IsoDateTime,
  isVibeDeployThreadId,
  MessageId,
  ThreadId,
  RuntimeTaskId,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import {
  ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX,
  isActionApprovalRequestId,
} from "@t3tools/shared/actionApproval";
import { agentModeAnswerCommandId } from "@t3tools/shared/agentModeAnswer";
import {
  contactChangeAnswerFromUnknown,
  isContactChangeRequestId,
} from "@t3tools/shared/contactChangeRequest";
import { isCredentialRequestId } from "@t3tools/shared/credentialRequest";
import {
  isResponseApprovalRequestId,
  RESPONSE_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/responseApprovalPrompt";
import {
  formatUserQuestionContinuationMessage,
  isPersonOnlyQuestionRequestId,
  isUserQuestionRequestId,
  USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/userQuestionPrompt";
import {
  buildPlanRefreshTranscript,
  derivePlanRefreshCurrentSteps,
  derivePlanRefreshProposedPlan,
} from "../../planRefresh.ts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { userInputRequestText } from "../../../agentMode/openUserInputRequests.ts";
import { resolveThreadWorkspaceCwd } from "../../../checkpointing/Utils.ts";
import { isAsyncQuestionRequestId } from "../../../provider/asyncQuestions.ts";
import { isOwnerAnswerCommand, recordOwnerAnswer } from "../../../vibe/ownerDecisions.ts";
import { ProviderAdapterRequestError } from "../../../provider/Errors.ts";
import { resolveUtilityAiModelSelection } from "../../../serverSettings.ts";
import {
  type ProviderIntentEvent,
  mapProviderSessionStatusToOrchestrationStatus,
  DEFAULT_RUNTIME_MODE,
  providerErrorLabel,
  isUnknownPendingApprovalRequestError,
  isUnknownPendingUserInputRequestError,
  stalePendingRequestDetail,
  requestBelongsToEarlierTurn,
  hasResolvedProviderRequest,
  findDurableActionApprovalProposal,
  findDurableContactChangeRequest,
  findDurableResponseApprovalPrompt,
  findDurableUserInputQuestions,
  credentialRequestContinuationMessage,
  actionApprovalContinuationMessage,
  automaticAnswerRecordId,
  changeableAutomaticAnswer,
  changedAnswerMessage,
  findRecordedQuestions,
  isChangeableQuestionRequestId,
  contactChangeContinuationMessage,
  responseApprovalAnswerFromUnknown,
  responseApprovalContinuationMessage,
  unroutableUserInputMessage,
} from "../ProviderCommandReactor.logic.ts";
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
import type { ProviderCommandReactorContext } from "./reactorContext.ts";
import type { TurnControlHandlers } from "./turnControlHandlers.ts";

export function makeApprovalAndForkHandlers(
  ctx: ProviderCommandReactorContext,
  turnControl: TurnControlHandlers,
) {
  const {
    orchestrationEngine,
    projectionSnapshotQuery,
    providerService,
    vibeStore,
    actionApprovalBroker,
    textGeneration,
    serverSettingsService,
    agentContacts,
    serverCommandId,
    settlePendingFork,
    appendProviderFailureActivity,
    formatFailureDetail,
    setThreadSession,
    resolveProject,
    resolveThread,
    stopProviderSession,
  } = ctx;
  const { forceSendBursts } = turnControl;

  const deliverUnroutableUserInputAnswers = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly answers: Readonly<Record<string, unknown>>;
    readonly createdAt: string;
    /** Agent mode chose the answers, so the message must not credit the person. */
    readonly automatic: boolean;
  }) {
    const thread = yield* resolveThread(input.threadId);
    if (!thread) return;
    const resolved = {
      requestId: input.requestId,
      resolvedKind: "user-input.resolved" as const,
    };
    if (!hasResolvedProviderRequest(thread.activities, resolved)) {
      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(`server:user-input-unroutable:${input.requestId}`),
        threadId: input.threadId,
        activity: {
          id: EventId.make(`user-input-unroutable:${input.requestId}`),
          tone: "info",
          kind: "user-input.resolved",
          summary: "Answer delivered as a message",
          payload: { requestId: input.requestId, answers: input.answers },
          turnId: null,
          createdAt: input.createdAt,
        },
        createdAt: input.createdAt,
      });
    }
    yield* orchestrationEngine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(`server:user-input-unroutable-turn:${input.requestId}`),
      threadId: input.threadId,
      message: {
        messageId: MessageId.make(`${USER_INPUT_RESPONSE_ID_PREFIX}${input.requestId}`),
        role: "user",
        text: input.automatic
          ? formatUserQuestionContinuationMessage({
              questions: findDurableUserInputQuestions(thread.activities, input.requestId),
              answers: input.answers,
              automatic: true,
            })
          : unroutableUserInputMessage({ answers: input.answers }),
        attachments: [],
      },
      modelSelection: thread.modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      createdAt: input.createdAt,
    });
  });

  const settleThreadAfterStaleRequest = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly resolvedKind: "user-input.resolved" | "approval.resolved";
    readonly createdAt: string;
  }) {
    const thread = yield* resolveThread(input.threadId);
    if (!thread) return;
    const session = thread.session;
    if (!session || session.status === "stopped") return;

    // "Unknown pending request" has a second, entirely healthy cause: the
    // request was already answered and the adapter dropped it from its map,
    // so a double submit — two clicks, or the same prompt answered from two
    // windows — lands here with a live session mid-turn. Stopping that would
    // kill working work. Only a request that was never resolved is evidence
    // the callbacks themselves are gone.
    const alreadyResolved = hasResolvedProviderRequest(thread.activities, input);
    if (alreadyResolved) return;

    // A card left by an earlier turn says nothing about the turn running now,
    // which a fresh session may well be: answering it must not stop that work.
    if (requestBelongsToEarlierTurn(thread.activities, input.requestId, session.activeTurnId))
      return;

    // Best-effort: the point is to release the thread, so a provider that
    // cannot be stopped (already gone — the usual case here) must not stop
    // the projection update that actually unblocks the user.
    yield* stopProviderSession({ threadId: input.threadId }).pipe(
      Effect.catchCause(() => Effect.void),
    );

    yield* setThreadSession({
      threadId: input.threadId,
      session: {
        ...session,
        status: "stopped",
        activeTurnId: null,
        lastError: null,
        updatedAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
  });

  const processApprovalResponseRequested = Effect.fn("processApprovalResponseRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.approval-response-requested" }>,
  ) {
    const thread = yield* resolveThread(event.payload.threadId);
    if (!thread) {
      return;
    }
    const resolvedRequest = {
      requestId: event.payload.requestId,
      resolvedKind: "approval.resolved" as const,
    };
    if (hasResolvedProviderRequest(thread.activities, resolvedRequest)) {
      return;
    }
    const hasSession = thread.session && thread.session.status !== "stopped";
    if (!hasSession) {
      return yield* appendProviderFailureActivity({
        threadId: event.payload.threadId,
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        detail: stalePendingRequestDetail("approval", event.payload.requestId),
        turnId: null,
        createdAt: event.payload.createdAt,
        requestId: event.payload.requestId,
      });
    }

    yield* providerService
      .respondToRequest({
        threadId: event.payload.threadId,
        requestId: event.payload.requestId,
        decision: event.payload.decision,
      })
      .pipe(
        Effect.catchCause((cause) => {
          const stale = isUnknownPendingApprovalRequestError(cause);
          if (!stale) {
            return appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.approval.respond.failed",
              summary: "Provider approval response failed",
              detail: Cause.pretty(cause),
              turnId: null,
              createdAt: event.payload.createdAt,
              requestId: event.payload.requestId,
            });
          }
          return Effect.gen(function* () {
            const refreshed = yield* resolveThread(event.payload.threadId);
            if (refreshed && hasResolvedProviderRequest(refreshed.activities, resolvedRequest)) {
              return;
            }
            yield* appendProviderFailureActivity({
              threadId: event.payload.threadId,
              kind: "provider.approval.respond.failed",
              summary: "Provider approval response failed",
              detail: stalePendingRequestDetail("approval", event.payload.requestId),
              turnId: null,
              createdAt: event.payload.createdAt,
              requestId: event.payload.requestId,
            });
            yield* settleThreadAfterStaleRequest({
              threadId: event.payload.threadId,
              ...resolvedRequest,
              createdAt: event.payload.createdAt,
            });
          });
        }),
      );
  });

  /**
   * The person's own answer to a card Agent mode already answered, sent as a
   * new message because the question tool has its result. Reports whether it
   * took the answer: "Change answer" always does, and so does an ordinary
   * answer that arrived just after the automatic one, whose words would
   * otherwise be dropped as a duplicate.
   */
  const deliverChangedAnswer = Effect.fn("ProviderCommandReactor.deliverChangedAnswer")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.user-input-response-requested" }>,
    thread: NonNullable<Effect.Success<ReturnType<typeof resolveThread>>>,
  ) {
    const { threadId, requestId, answers, createdAt } = event.payload;
    const asked = event.payload.changesAutomaticAnswer === true;
    if (!isChangeableQuestionRequestId(requestId)) return asked;
    const recordId = EventId.make(automaticAnswerRecordId(requestId));
    const recent = thread.activities.find((activity) => activity.id === recordId);
    if (!asked && !recent) return false;
    // A card may be changed long after its record left the recent activity.
    const record =
      recent ??
      (projectionSnapshotQuery.getThreadAssetSource
        ? yield* projectionSnapshotQuery
            .getThreadAssetSource(threadId, { activityId: recordId })
            .pipe(
              Effect.map((source) => source.activity),
              // The words still go out, only without the question's text.
              Effect.orElseSucceed(() => null),
            )
        : null);
    const questions =
      findRecordedQuestions(record?.payload) ??
      findDurableUserInputQuestions(thread.activities, requestId);
    const changeId = `${requestId}:change:${event.sequence}`;
    const messageId = MessageId.make(`${USER_INPUT_RESPONSE_ID_PREFIX}${changeId}`);
    const deliver = Effect.gen(function* () {
      yield* orchestrationEngine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`server:user-input-changed:${changeId}`),
        threadId,
        message: {
          messageId,
          role: "user",
          text: changedAnswerMessage({ questions: questions ?? [], answers }),
          attachments: [],
        },
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        createdAt,
      });
      yield* orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(`server:user-input-changed-recorded:${changeId}`),
        threadId,
        activity: {
          id: EventId.make(`user-input-changed:${changeId}`),
          tone: "info",
          kind: "user-input.answer-changed",
          summary: "Answer changed",
          payload: { requestId, messageId },
          turnId: null,
          createdAt,
        },
        createdAt,
      });
      return true;
    });
    // Each change is its own decision on a Vibe item: the newest one wins.
    yield* questions && isOwnerAnswerCommand(event.commandId)
      ? recordOwnerAnswer(
          vibeStore,
          {
            threadId,
            requestId: changeId,
            answers,
            sequence: event.sequence,
            messageId,
            request: {
              threadId,
              requestId: changeId,
              createdAt: record?.createdAt ?? createdAt,
              payload: { questions },
            },
          },
          deliver,
        )
      : deliver;
    return true;
  });

  const processUserInputResponseRequested = Effect.fn("processUserInputResponseRequested")(
    function* (
      event: Extract<ProviderIntentEvent, { type: "thread.user-input-response-requested" }>,
    ) {
      const { threadId, requestId, answers, createdAt } = event.payload;
      const automatic = event.commandId === agentModeAnswerCommandId(requestId);
      if (isPersonOnlyQuestionRequestId(requestId) && !isOwnerAnswerCommand(event.commandId)) {
        return yield* Effect.logWarning("Ignored an answer to a question for the person only", {
          threadId,
          requestId,
          commandId: event.commandId,
        });
      }
      /** `loaded` is the thread this handler already read; only the broker path reads it here. */
      const recordAutoAnswer = Effect.fn("ProviderCommandReactor.recordAutoAnswer")(
        function* (loaded?: { readonly activities: ReadonlyArray<OrchestrationThreadActivity> }) {
          if (!automatic) return;
          const detail = Object.values(answers)
            .flatMap((answer) => (Array.isArray(answer) ? answer : [answer]))
            .filter(
              (answer): answer is string => typeof answer === "string" && answer.trim().length > 0,
            )
            .join("\n")
            .slice(0, 4_000);
          if (!detail) return;
          // The question it answered, so the record reads on its own (Vibe notes it on the item).
          const asked = (loaded ?? (yield* resolveThread(threadId)))?.activities.findLast(
            (activity) =>
              activity.kind === "user-input.requested" &&
              (activity.payload as { readonly requestId?: unknown } | null)?.requestId ===
                requestId,
          );
          const question =
            asked && typeof asked.payload === "object" && asked.payload !== null
              ? userInputRequestText(asked.payload as Record<string, unknown>)?.slice(0, 4_000)
              : undefined;
          const changeable = loaded
            ? changeableAutomaticAnswer({
                requestId,
                questions: findDurableUserInputQuestions(loaded.activities, requestId),
                answers,
              })
            : null;
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`server:agent-mode-answer-recorded:${requestId}`),
            threadId,
            activity: {
              id: EventId.make(automaticAnswerRecordId(requestId)),
              tone: "info",
              kind: "user-input.auto-answered",
              summary: "Answered automatically",
              payload: { requestId, detail, ...(question ? { question } : {}), ...changeable },
              turnId: null,
              createdAt,
            },
            createdAt,
          });
        },
      );
      /** Keeps the owner's answer to a Vibe role's card on its item; other answers just deliver. */
      const recordOwnerDecision = <E, R>(deliver: Effect.Effect<boolean, E, R>) =>
        isOwnerAnswerCommand(event.commandId)
          ? recordOwnerAnswer(
              vibeStore,
              { threadId, requestId, answers, sequence: event.sequence },
              deliver,
            )
          : deliver;
      const brokerResolution = yield* actionApprovalBroker.resolve({
        threadId: event.payload.threadId,
        requestId: event.payload.requestId,
        answers: event.payload.answers,
      });
      if (brokerResolution !== "not_owned") {
        if (brokerResolution === "accepted") yield* recordAutoAnswer();
        return;
      }

      const thread = yield* resolveThread(event.payload.threadId);
      if (!thread) {
        return;
      }
      const resolvedRequest = {
        requestId: event.payload.requestId,
        resolvedKind: "user-input.resolved" as const,
      };

      if (event.payload.changesAutomaticAnswer || isOwnerAnswerCommand(event.commandId)) {
        const handled = yield* deliverChangedAnswer(event, thread);
        if (handled) return;
      }

      if (isResponseApprovalRequestId(event.payload.requestId)) {
        const alreadyResolved = hasResolvedProviderRequest(thread.activities, resolvedRequest);
        const answer = responseApprovalAnswerFromUnknown(event.payload.answers);
        if (!alreadyResolved) {
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(
              `server:response-approval-resolved:${event.payload.requestId}`,
            ),
            threadId: event.payload.threadId,
            activity: {
              id: EventId.make(`response-approval-resolved:${event.payload.requestId}`),
              tone: "info",
              kind: "user-input.resolved",
              summary:
                answer.status === "dismissed" ? "Approval card dismissed" : "Approval answered",
              payload: {
                requestId: event.payload.requestId,
                answers: event.payload.answers,
              },
              turnId: null,
              createdAt: event.payload.createdAt,
            },
            createdAt: event.payload.createdAt,
          });
        }
        if (answer.status === "dismissed") {
          return;
        }
        const prompt = findDurableResponseApprovalPrompt(
          thread.activities,
          event.payload.requestId,
        );
        yield* orchestrationEngine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`server:response-approval-followup:${event.payload.requestId}`),
          threadId: event.payload.threadId,
          message: {
            messageId: MessageId.make(
              `${RESPONSE_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}${event.payload.requestId}`,
            ),
            role: "user",
            text: responseApprovalContinuationMessage({ prompt, answer }),
            attachments: [],
          },
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: event.payload.createdAt,
        });
        return;
      }

      if (isActionApprovalRequestId(event.payload.requestId)) {
        const alreadyResolved = hasResolvedProviderRequest(thread.activities, resolvedRequest);
        if (!alreadyResolved) {
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`server:action-approval-resolved:${event.payload.requestId}`),
            threadId: event.payload.threadId,
            activity: {
              id: EventId.make(`action-approval-resolved:${event.payload.requestId}`),
              tone: "info",
              kind: "user-input.resolved",
              summary: "Action approval answered",
              payload: {
                requestId: event.payload.requestId,
                answers: event.payload.answers,
              },
              turnId: null,
              createdAt: event.payload.createdAt,
            },
            createdAt: event.payload.createdAt,
          });
          yield* recordAutoAnswer(thread);
        }

        const proposal = findDurableActionApprovalProposal(
          thread.activities,
          event.payload.requestId,
        );
        yield* orchestrationEngine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`server:action-approval-followup:${event.payload.requestId}`),
          threadId: event.payload.threadId,
          message: {
            messageId: MessageId.make(
              `${ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}${event.payload.requestId}`,
            ),
            role: "user",
            text: actionApprovalContinuationMessage({
              requestId: event.payload.requestId,
              proposal,
              answers: event.payload.answers,
            }),
            attachments: [],
          },
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: event.payload.createdAt,
        });
        return;
      }

      if (isUserQuestionRequestId(event.payload.requestId)) {
        const alreadyResolved = hasResolvedProviderRequest(thread.activities, resolvedRequest);
        if (!alreadyResolved) {
          yield* recordOwnerDecision(
            orchestrationEngine
              .dispatch({
                type: "thread.activity.append",
                commandId: CommandId.make(
                  `server:user-question-resolved:${event.payload.requestId}`,
                ),
                threadId: event.payload.threadId,
                activity: {
                  id: EventId.make(`user-question-resolved:${event.payload.requestId}`),
                  tone: "info",
                  kind: "user-input.resolved",
                  summary: "Question answered",
                  payload: {
                    requestId: event.payload.requestId,
                    answers: event.payload.answers,
                  },
                  turnId: null,
                  createdAt: event.payload.createdAt,
                },
                createdAt: event.payload.createdAt,
              })
              .pipe(Effect.as(true)),
          );
          yield* recordAutoAnswer(thread);
        }

        const questions = findDurableUserInputQuestions(thread.activities, event.payload.requestId);
        yield* orchestrationEngine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`server:user-question-followup:${event.payload.requestId}`),
          threadId: event.payload.threadId,
          message: {
            messageId: MessageId.make(
              `${USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX}${event.payload.requestId}`,
            ),
            role: "user",
            text: formatUserQuestionContinuationMessage({
              questions,
              answers: event.payload.answers,
              automatic,
            }),
            attachments: [],
          },
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: event.payload.createdAt,
        });
        return;
      }

      if (isContactChangeRequestId(event.payload.requestId)) {
        const alreadyResolved = hasResolvedProviderRequest(thread.activities, resolvedRequest);
        const request = findDurableContactChangeRequest(thread.activities, event.payload.requestId);
        const answer = contactChangeAnswerFromUnknown(event.payload.answers);
        let outcome:
          | {
              readonly kind: "applied";
              readonly displayName: string;
              readonly fieldsUpdated: ReadonlyArray<string>;
            }
          | { readonly kind: "failed"; readonly detail: string }
          | { readonly kind: "not-applied" } = { kind: "not-applied" };

        if (!alreadyResolved && answer.status === "approved" && request !== null) {
          if (Option.isSome(agentContacts)) {
            outcome = yield* agentContacts.value.applyContactChange(request).pipe(
              Effect.map((applied) => ({
                kind: "applied" as const,
                displayName: applied.displayName,
                fieldsUpdated: applied.fieldsUpdated,
              })),
              Effect.catch((error) =>
                Effect.succeed({
                  kind: "failed" as const,
                  detail: error.message,
                }),
              ),
            );
          } else {
            outcome = {
              kind: "failed",
              detail: "macOS Contacts service is unavailable on this host.",
            };
          }
        }

        if (!alreadyResolved) {
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(`server:contact-change-resolved:${event.payload.requestId}`),
            threadId: event.payload.threadId,
            activity: {
              id: EventId.make(`contact-change-resolved:${event.payload.requestId}`),
              tone: outcome.kind === "failed" ? "error" : "info",
              kind: "user-input.resolved",
              summary:
                outcome.kind === "applied"
                  ? `Saved contact ${outcome.displayName}`
                  : outcome.kind === "failed"
                    ? `Failed to save contact: ${outcome.detail}`
                    : "Contact suggestion answered",
              payload: {
                requestId: event.payload.requestId,
                answers: event.payload.answers,
              },
              turnId: null,
              createdAt: event.payload.createdAt,
            },
            createdAt: event.payload.createdAt,
          });
        }

        yield* orchestrationEngine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`server:contact-change-followup:${event.payload.requestId}`),
          threadId: event.payload.threadId,
          message: {
            messageId: MessageId.make(
              `${ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}${event.payload.requestId}`,
            ),
            role: "user",
            text: contactChangeContinuationMessage({
              request,
              answers: event.payload.answers,
              outcome,
            }),
            attachments: [],
          },
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: event.payload.createdAt,
        });
        return;
      }

      if (isCredentialRequestId(event.payload.requestId)) {
        if (!hasResolvedProviderRequest(thread.activities, resolvedRequest)) {
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(
              `server:credential-request-resolved:${event.payload.requestId}`,
            ),
            threadId: event.payload.threadId,
            activity: {
              id: EventId.make(`credential-request-resolved:${event.payload.requestId}`),
              tone: "info",
              kind: "user-input.resolved",
              summary: "Sign-in request answered",
              payload: {
                requestId: event.payload.requestId,
                answers: event.payload.answers,
              },
              turnId: null,
              createdAt: event.payload.createdAt,
            },
            createdAt: event.payload.createdAt,
          });
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(
            `server:credential-request-followup:${event.payload.requestId}`,
          ),
          threadId: event.payload.threadId,
          message: {
            // Continues the work that asked, as an action approval's answer does.
            messageId: MessageId.make(
              `${ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX}${event.payload.requestId}`,
            ),
            role: "user",
            text: credentialRequestContinuationMessage({
              requestId: event.payload.requestId,
              activities: thread.activities,
              answers: event.payload.answers,
            }),
            attachments: [],
          },
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: event.payload.createdAt,
        });
        return;
      }

      if (hasResolvedProviderRequest(thread.activities, resolvedRequest)) {
        return;
      }
      const deliverAsMessage = recordOwnerDecision(
        deliverUnroutableUserInputAnswers({
          threadId,
          requestId,
          answers,
          createdAt,
          automatic,
        }).pipe(Effect.as(true)),
      );
      if (isAsyncQuestionRequestId(event.payload.requestId)) {
        yield* deliverAsMessage;
        return yield* recordAutoAnswer(thread);
      }
      const hasSession = thread.session && thread.session.status !== "stopped";
      if (!hasSession) {
        // There is no session to route this into, but the answer is still
        // the user's and the turn.start below brings a session back with it.
        yield* deliverAsMessage;
        return yield* recordAutoAnswer(thread);
      }

      const delivered = yield* recordOwnerDecision(
        providerService
          .respondToUserInput({
            threadId: event.payload.threadId,
            requestId: event.payload.requestId,
            answers: event.payload.answers,
            ...(automatic ? { automatic } : {}),
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause((cause) => {
              const stale = isUnknownPendingUserInputRequestError(cause);
              if (!stale) {
                return appendProviderFailureActivity({
                  threadId: event.payload.threadId,
                  kind: "provider.user-input.respond.failed",
                  summary: "Provider user input response failed",
                  detail: Cause.pretty(cause),
                  turnId: null,
                  createdAt: event.payload.createdAt,
                  requestId: event.payload.requestId,
                }).pipe(Effect.as(false));
              }
              return Effect.gen(function* () {
                const refreshed = yield* resolveThread(event.payload.threadId);
                if (
                  refreshed &&
                  hasResolvedProviderRequest(refreshed.activities, resolvedRequest)
                ) {
                  return false;
                }
                // Settle first: the callbacks are gone, so the session that
                // owned them has to be retired before a new turn can carry the
                // answer. Then deliver it rather than dropping it — a stale
                // request is the one case where the person has already done
                // their part and only the plumbing expired.
                yield* settleThreadAfterStaleRequest({
                  threadId: event.payload.threadId,
                  ...resolvedRequest,
                  createdAt: event.payload.createdAt,
                });
                yield* deliverUnroutableUserInputAnswers({
                  threadId: event.payload.threadId,
                  requestId: event.payload.requestId,
                  answers: event.payload.answers,
                  createdAt: event.payload.createdAt,
                  automatic,
                });
                return true;
              });
            }),
          ),
      );
      if (delivered) yield* recordAutoAnswer(thread);
    },
  );

  /**
   * Re-derive the plan's task list from the conversation.
   *
   * Runs entirely outside the turn stream: nothing is sent to the provider
   * session and no message is added to the thread, so this is safe to trigger
   * while a turn is in flight. Progress is reported through the same
   * `task.started` / `task.completed` activities the background-tasks panel
   * already renders, so a refresh is visible while it runs and a failure is
   * visible rather than silent.
   */
  const processPlanRefreshRequested = Effect.fn("processPlanRefreshRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.plan-refresh-requested" }>,
  ) {
    const threadId = event.payload.threadId;
    // The client snapshot, not resolveThread: it pins the task list the panel
    // shows, which a tool-heavy thread's recent-activity window can miss.
    const thread = yield* projectionSnapshotQuery
      .getThreadDetailSnapshot(threadId)
      .pipe(Effect.map((snapshot) => Option.getOrUndefined(snapshot)?.thread));
    if (!thread) return;

    const taskId = RuntimeTaskId.make(`plan-refresh:${event.eventId}`);
    const startedAt = event.payload.createdAt;

    const appendActivity = (input: {
      readonly kind: string;
      readonly tone: "info" | "error";
      readonly summary: string;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly createdAt: string;
    }) =>
      Effect.gen(function* () {
        yield* orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: yield* serverCommandId(`plan-refresh-${input.kind}`),
          threadId,
          activity: {
            id: EventId.make(`${event.eventId}:${input.kind}`),
            tone: input.tone,
            kind: input.kind,
            summary: input.summary,
            payload: input.payload,
            turnId: null,
            createdAt: input.createdAt,
          },
          createdAt: input.createdAt,
        });
      });

    yield* appendActivity({
      kind: "task.started",
      tone: "info",
      summary: "Refreshing tasks",
      payload: {
        taskId,
        taskType: "plan-refresh",
        detail: "Re-reading the conversation to update the task list",
      },
      createdAt: startedAt,
    });

    yield* Effect.gen(function* () {
      const modelSelection = resolveUtilityAiModelSelection(
        yield* serverSettingsService.getSettings,
      );

      const currentSteps = derivePlanRefreshCurrentSteps(thread.activities, thread.proposedPlans);
      const proposedPlanMarkdown = derivePlanRefreshProposedPlan(thread.proposedPlans);
      const transcript = buildPlanRefreshTranscript(thread.messages);
      if (transcript.trim().length === 0) {
        // Nothing to read yet — refreshing would only invent work.
        yield* appendActivity({
          kind: "task.completed",
          tone: "info",
          summary: "Task refresh skipped",
          payload: { taskId, status: "completed", summary: "No conversation to read yet" },
          createdAt: yield* nowIso,
        });
        return;
      }

      const project = yield* resolveProject(thread.projectId);
      const generated = yield* textGeneration.generatePlanRefresh({
        cwd:
          resolveThreadWorkspaceCwd({ thread, projects: project ? [project] : [] }) ??
          process.cwd(),
        transcript,
        currentSteps,
        ...(proposedPlanMarkdown === undefined ? {} : { proposedPlanMarkdown }),
        modelSelection,
      });

      const completedAt = yield* nowIso;
      if (generated.steps.length > 0) {
        // Written as the same activity a provider emits, so the plan panel picks
        // it up through the existing derivation with no special-casing.
        yield* appendActivity({
          kind: "turn.plan.updated",
          tone: "info",
          summary: "Tasks updated",
          payload: {
            plan: generated.steps.map((entry) => ({ step: entry.step, status: entry.status })),
            explanation: "Refreshed from the conversation.",
          },
          createdAt: completedAt,
        });
      }

      yield* appendActivity({
        kind: "task.completed",
        tone: "info",
        summary: "Tasks refreshed",
        payload: {
          taskId,
          status: "completed",
          summary:
            generated.steps.length > 0
              ? `Updated ${generated.steps.length} step${generated.steps.length === 1 ? "" : "s"}`
              : "No changes",
        },
        createdAt: completedAt,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("provider command reactor failed to refresh plan", {
            threadId,
            cause: Cause.pretty(cause),
          });
          yield* appendActivity({
            kind: "task.completed",
            tone: "error",
            summary: "Task refresh failed",
            payload: { taskId, status: "failed", summary: "Could not refresh the task list" },
            createdAt: yield* nowIso,
          }).pipe(Effect.ignoreCause({ log: true }));
        }),
      ),
    );
  });

  const processSessionStopRequested = Effect.fn("processSessionStopRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.session-stop-requested" }>,
  ) {
    forceSendBursts.delete(String(event.payload.threadId));
    const isDeployRotationArchive =
      event.commandId !== null &&
      (event.commandId.startsWith("server:vibe-rotate-deploy:") ||
        event.commandId.startsWith("vibe-rotate-deploy:"));
    if (isVibeDeployThreadId(event.payload.threadId) && !isDeployRotationArchive) {
      // Persist explicit cancellation BEFORE stopping the provider session so
      // startup recovery never reattaches or restarts a cancelled deploy.
      // Rotating an idle saturated Deploy epoch (`server:vibe-rotate-deploy:*`)
      // is not a deploy cancellation.
      yield* vibeStore
        .recordDeployStopIntent({
          threadId: event.payload.threadId,
          intent: "cancelled",
          recordedAt: IsoDateTime.make(event.payload.createdAt),
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    // Archiving emits `thread.session-stop-requested` and `thread.archived` in
    // one transaction, so the thread is often already archived by the time
    // this async reactor runs. Include archived rows so teardown never skips.
    const thread = yield* resolveThread(event.payload.threadId, { includeArchived: true });
    if (!thread) {
      // Even if the thread was deleted before this reactor drained, still stop
      // any surviving provider process so it cannot outlive the chat.
      yield* stopProviderSession({ threadId: event.payload.threadId }).pipe(
        Effect.timeout("5 seconds"),
        Effect.catchCause((cause) =>
          Effect.logWarning("provider session stop did not settle before the deadline", {
            threadId: event.payload.threadId,
            cause,
          }),
        ),
      );
      return;
    }

    const now = event.payload.createdAt;
    // The session projector applies this request before the async reactor
    // handles it, so the read model already says `stopped` here. Presence of
    // a session—not its projected status—is the signal that the provider
    // process still needs the requested stop side effect.
    if (thread.session) {
      yield* stopProviderSession({ threadId: thread.id }).pipe(
        // A provider stop is best-effort from this reactor: the projection
        // has already made the session locally stopped. Never let a provider
        // that ignores cancellation pin this thread's control lane forever.
        Effect.timeout("5 seconds"),
        Effect.catchCause((cause) =>
          Effect.logWarning("provider session stop did not settle before the deadline", {
            threadId: thread.id,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    }

    yield* setThreadSession({
      threadId: thread.id,
      session: {
        threadId: thread.id,
        status: "stopped",
        providerName: thread.session?.providerName ?? null,
        ...(thread.session?.providerInstanceId !== undefined
          ? { providerInstanceId: thread.session.providerInstanceId }
          : {}),
        runtimeMode: thread.session?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        activeTurnId: null,
        lastError: null,
        updatedAt: now,
      },
      createdAt: now,
    });
  });

  const processThreadForked = (event: Extract<ProviderIntentEvent, { type: "thread.forked" }>) =>
    materializeThreadFork(event).pipe(Effect.ensuring(settlePendingFork(event.payload.threadId)));

  const materializeThreadFork = Effect.fn("materializeThreadFork")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.forked" }>,
  ) {
    if (!providerService.forkSessionBinding) {
      yield* Effect.logWarning("provider service does not support conversation forking", {
        threadId: event.payload.threadId,
        sourceThreadId: event.payload.sourceThreadId,
      });
      return;
    }
    const sourceThread = yield* resolveThread(event.payload.sourceThreadId);
    if (!sourceThread) {
      yield* Effect.logWarning("thread fork source is unavailable for provider session cloning", {
        threadId: event.payload.threadId,
        sourceThreadId: event.payload.sourceThreadId,
      });
      return;
    }
    if (sourceThread.modelSelection.instanceId !== event.payload.modelSelection.instanceId) {
      // Provider-native conversation ids are scoped to a configured provider
      // instance. A side chat that selects another provider must start fresh;
      // copying the source binding would make (for example) Claude try to
      // resume a Codex conversation id and can race the target turn startup.
      yield* Effect.logInfo("skipping provider session clone across provider instances", {
        threadId: event.payload.threadId,
        sourceThreadId: event.payload.sourceThreadId,
        sourceProviderInstanceId: sourceThread.modelSelection.instanceId,
        targetProviderInstanceId: event.payload.modelSelection.instanceId,
      });
      return;
    }
    const forkedSession = yield* providerService
      .forkSessionBinding({
        sourceThreadId: event.payload.sourceThreadId,
        targetThreadId: event.payload.threadId,
        runtimeMode: event.payload.runtimeMode,
      })
      .pipe(
        Effect.catchCause(
          Effect.fn("recordForkSessionFailure")(function* (cause) {
            const target = yield* resolveThread(event.payload.threadId);
            const session = target?.session;
            if (target && !session?.activeTurnId && (!session || session.status === "starting")) {
              const now = yield* nowIso;
              yield* setThreadSession({
                threadId: target.id,
                session: {
                  threadId: target.id,
                  status: "error",
                  providerName: session?.providerName ?? sourceThread.session?.providerName ?? null,
                  providerInstanceId: event.payload.modelSelection.instanceId,
                  runtimeMode: event.payload.runtimeMode,
                  activeTurnId: null,
                  lastError: `Could not prepare the conversation fork. ${formatFailureDetail(cause)}`,
                  updatedAt: now,
                },
                ...(session
                  ? {
                      expectedSession: {
                        updatedAt: session.updatedAt,
                        activeTurnId: session.activeTurnId,
                      },
                    }
                  : {}),
                createdAt: now,
              });
            }
            return yield* Effect.failCause(cause);
          }),
        ),
      );
    if (!forkedSession) {
      yield* Effect.logWarning("thread fork has no forkable persisted provider session", {
        threadId: event.payload.threadId,
        sourceThreadId: event.payload.sourceThreadId,
      });
      return;
    }
    if (forkedSession.providerInstanceId === undefined) {
      return yield* new ProviderAdapterRequestError({
        provider: providerErrorLabel(forkedSession.provider),
        method: "thread.fork",
        detail: `Forked provider session '${forkedSession.threadId}' is missing a provider instance id.`,
      });
    }
    // The fork only describes a thread that has not started yet. A turn that
    // got going first owns the session; writing the fork's idle state over it
    // settled that live turn as finished.
    const target = yield* resolveThread(event.payload.threadId);
    const current = target?.session;
    if (current && (current.activeTurnId !== null || current.status === "running")) {
      yield* Effect.logWarning("provider.fork.session-already-running", {
        threadId: event.payload.threadId,
        activeTurnId: current.activeTurnId,
      });
      return;
    }
    yield* setThreadSession({
      threadId: event.payload.threadId,
      session: {
        threadId: event.payload.threadId,
        status: mapProviderSessionStatusToOrchestrationStatus(forkedSession.status),
        providerName: forkedSession.provider,
        providerInstanceId: forkedSession.providerInstanceId,
        runtimeMode: forkedSession.runtimeMode,
        activeTurnId: null,
        lastError: forkedSession.lastError ?? null,
        updatedAt: forkedSession.updatedAt,
      },
      ...(current
        ? {
            expectedSession: { updatedAt: current.updatedAt, activeTurnId: current.activeTurnId },
          }
        : {}),
      createdAt: event.occurredAt,
    });
  });

  return {
    deliverUnroutableUserInputAnswers,
    settleThreadAfterStaleRequest,
    processApprovalResponseRequested,
    processUserInputResponseRequested,
    processPlanRefreshRequested,
    processSessionStopRequested,
    processThreadForked,
    materializeThreadFork,
  };
}

export type ApprovalAndForkHandlers = ReturnType<typeof makeApprovalAndForkHandlers>;

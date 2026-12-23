import type {
  ApprovalRequestId,
  EnvironmentId,
  OrchestrationThreadActivity,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { prioritizeNotificationRequest } from "@t3tools/client-runtime/state/thread-notifications";
import { isActionApprovalQuestion } from "@t3tools/shared/actionApproval";
import { callReplyDraft } from "@t3tools/shared/agentCallReply";
import { isResponseApprovalQuestion } from "@t3tools/shared/responseApprovalPrompt";
import { isPersonOnlyQuestionRequestId } from "@t3tools/shared/userQuestionPrompt";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { buildAgentAnswers, isAgentMode } from "../../agentMode";
import { useReadAskFewerQuestions } from "../../hooks/useSettings";
import {
  buildPendingUserInputAnswers,
  derivePendingUserInputProgress,
  findFirstUnansweredPendingUserInputQuestionIndex,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  withAskFewerQuestionsNote,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import { derivePendingApprovals, derivePendingUserInputs } from "../../session-logic";
import { useNotificationHighlight } from "../../state/threadNotifications";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ChatComposerHandle } from "./ChatComposer";
import {
  clearPendingAnswerDraft,
  readPendingAnswerDraft,
  writePendingAnswerDraft,
} from "./pendingAnswerDrafts";

const EMPTY_PENDING_USER_INPUT_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};

export interface UseChatPendingRequestsInput {
  readonly environmentId: EnvironmentId;
  readonly worktreePath: string | null;
  readonly activeThreadId: ThreadId | null;
  readonly activeLatestTurnId: TurnId | null;
  readonly threadActivities: ReadonlyArray<OrchestrationThreadActivity>;
  readonly interactionMode: ProviderInteractionMode;
  readonly askFewerQuestionsAvailable: boolean;
  readonly serverAnswersForAgentMode: boolean;
  readonly activeEnvironmentConnectionPhase: EnvironmentConnectionPhase;
  readonly promptRef: RefObject<string>;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly setThreadErrorRef: RefObject<(threadId: ThreadId, error: string | null) => void>;
}

/**
 * Owns pending approval and structured user-input request derivation, draft
 * answer state, submission handlers, and legacy client-side agent-mode auto-answering.
 */
export function useChatPendingRequests(input: UseChatPendingRequestsInput) {
  const {
    environmentId,
    worktreePath,
    activeThreadId,
    activeLatestTurnId,
    threadActivities,
    interactionMode,
    askFewerQuestionsAvailable,
    serverAnswersForAgentMode,
    activeEnvironmentConnectionPhase,
    promptRef,
    composerRef,
    setThreadErrorRef,
  } = input;

  const respondToThreadApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToThreadUserInput = useAtomCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const readAskFewerQuestions = useReadAskFewerQuestions(environmentId);

  const [respondingRequestIds, setRespondingRequestIds] = useState<ApprovalRequestId[]>([]);
  const [respondingUserInputRequestIds, setRespondingUserInputRequestIds] = useState<
    ApprovalRequestId[]
  >([]);
  const [pendingUserInputAnswersByRequestId, setPendingUserInputAnswersByRequestId] = useState<
    Record<string, Record<string, PendingUserInputDraftAnswer>>
  >({});
  const [pendingUserInputQuestionIndexByRequestId, setPendingUserInputQuestionIndexByRequestId] =
    useState<Record<string, number>>({});

  const pendingApprovals = useMemo(
    () => derivePendingApprovals(threadActivities),
    [threadActivities],
  );
  const targetedInputId = useNotificationHighlight(({ selected }) =>
    selected?.kind === "input" &&
    selected.environmentId === environmentId &&
    selected.threadId === activeThreadId
      ? (selected.requestId ?? null)
      : null,
  );
  const pendingUserInputs = useMemo(
    () =>
      prioritizeNotificationRequest(
        derivePendingUserInputs(threadActivities, activeLatestTurnId),
        targetedInputId,
      ),
    [activeLatestTurnId, targetedInputId, threadActivities],
  );

  useEffect(() => {
    const pendingRequestIds = new Set(pendingApprovals.map((request) => request.requestId));
    setRespondingRequestIds((existing) => {
      const retained = existing.filter((requestId) => pendingRequestIds.has(requestId));
      return retained.length === existing.length ? existing : retained;
    });
  }, [pendingApprovals]);

  useEffect(() => {
    const pendingRequestIds = new Set(pendingUserInputs.map((request) => request.requestId));
    setRespondingUserInputRequestIds((existing) => {
      const retained = existing.filter((requestId) => pendingRequestIds.has(requestId));
      return retained.length === existing.length ? existing : retained;
    });
  }, [pendingUserInputs]);

  const activePendingUserInput = pendingUserInputs[0] ?? null;
  // Bring back an answer typed before a reload, then keep the stored copy in
  // step with what is typed.
  const activePendingRequestId = activePendingUserInput?.requestId ?? null;
  useEffect(() => {
    if (activeThreadId === null || activePendingRequestId === null) return;
    const stored = readPendingAnswerDraft<Record<string, PendingUserInputDraftAnswer>>(
      environmentId,
      activeThreadId,
      activePendingRequestId,
    );
    if (stored === null) return;
    setPendingUserInputAnswersByRequestId((existing) =>
      existing[activePendingRequestId] !== undefined
        ? existing
        : { ...existing, [activePendingRequestId]: stored },
    );
  }, [activePendingRequestId, activeThreadId, environmentId]);
  const activeTypedAnswers =
    activePendingRequestId === null
      ? undefined
      : pendingUserInputAnswersByRequestId[activePendingRequestId];
  useEffect(() => {
    if (activeThreadId === null || activePendingRequestId === null) return;
    if (activeTypedAnswers === undefined) return;
    writePendingAnswerDraft(
      environmentId,
      activeThreadId,
      activePendingRequestId,
      activeTypedAnswers,
    );
  }, [activePendingRequestId, activeThreadId, activeTypedAnswers, environmentId]);

  const callDraft = useMemo(
    () =>
      activePendingUserInput
        ? callReplyDraft(threadActivities, activePendingUserInput.requestId)
        : EMPTY_PENDING_USER_INPUT_ANSWERS,
    [activePendingUserInput, threadActivities],
  );
  const activePendingDraftAnswers = useMemo(
    () =>
      activePendingUserInput
        ? { ...callDraft, ...pendingUserInputAnswersByRequestId[activePendingUserInput.requestId] }
        : EMPTY_PENDING_USER_INPUT_ANSWERS,
    [activePendingUserInput, callDraft, pendingUserInputAnswersByRequestId],
  );
  const activePendingQuestionIndex = activePendingUserInput
    ? (pendingUserInputQuestionIndexByRequestId[activePendingUserInput.requestId] ??
      (Object.keys(callDraft).length > 0
        ? findFirstUnansweredPendingUserInputQuestionIndex(
            activePendingUserInput.questions,
            activePendingDraftAnswers,
          )
        : 0))
    : 0;
  const activePendingProgress = useMemo(
    () =>
      activePendingUserInput
        ? derivePendingUserInputProgress(
            activePendingUserInput.questions,
            activePendingDraftAnswers,
            activePendingQuestionIndex,
          )
        : null,
    [activePendingDraftAnswers, activePendingQuestionIndex, activePendingUserInput],
  );
  const activePendingResolvedAnswers = useMemo(
    () =>
      activePendingUserInput
        ? buildPendingUserInputAnswers(activePendingUserInput.questions, activePendingDraftAnswers)
        : null,
    [activePendingDraftAnswers, activePendingUserInput],
  );
  const activePendingIsResponding = activePendingUserInput
    ? respondingUserInputRequestIds.includes(activePendingUserInput.requestId)
    : false;

  const onRespondToApproval = useCallback(
    async (requestId: ApprovalRequestId, decision: ProviderApprovalDecision) => {
      if (!activeThreadId) return;

      setRespondingRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      const result = await respondToThreadApproval({
        environmentId,
        input: {
          threadId: activeThreadId,
          requestId,
          decision,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadErrorRef.current(
          activeThreadId,
          error instanceof Error ? error.message : "Failed to submit approval decision.",
        );
      }
      if (result._tag === "Failure") {
        setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
      }
      return result;
    },
    [activeThreadId, environmentId, respondToThreadApproval, setThreadErrorRef],
  );

  const onRespondToUserInput = useCallback(
    async (requestId: ApprovalRequestId, answers: Record<string, unknown>) => {
      if (!activeThreadId) return;

      setRespondingUserInputRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      const result = await respondToThreadUserInput({
        environmentId,
        input: {
          threadId: activeThreadId,
          requestId,
          answers,
        },
      });
      if (result._tag === "Success") {
        clearPendingAnswerDraft(environmentId, activeThreadId, requestId);
      } else {
        // An interrupted send is usually a dropped link, not a choice. Silence
        // here read as "sent" while the answer never arrived (2026-12-09).
        const error = isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result);
        setThreadErrorRef.current(
          activeThreadId,
          error instanceof Error
            ? `Your answer was not sent: ${error.message} It is still in the card; press Submit again.`
            : "Your answer may not have been sent. It is still in the card; press Submit again if the question is still showing.",
        );
        setRespondingUserInputRequestIds((existing) => existing.filter((id) => id !== requestId));
      }
      return result;
    },
    [activeThreadId, environmentId, respondToThreadUserInput, setThreadErrorRef],
  );

  const setActivePendingUserInputQuestionIndex = useCallback(
    (nextQuestionIndex: number) => {
      if (!activePendingUserInput) {
        return;
      }
      setPendingUserInputQuestionIndexByRequestId((existing) => ({
        ...existing,
        [activePendingUserInput.requestId]: nextQuestionIndex,
      }));
    },
    [activePendingUserInput],
  );

  const onSelectActivePendingUserInputOption = useCallback(
    (questionId: string, optionLabel: string) => {
      if (!activePendingUserInput) {
        return;
      }
      setPendingUserInputAnswersByRequestId((existing) => {
        const question =
          (activePendingProgress?.activeQuestion?.id === questionId
            ? activePendingProgress.activeQuestion
            : undefined) ??
          activePendingUserInput.questions.find((entry) => entry.id === questionId);
        if (!question) {
          return existing;
        }

        return {
          ...existing,
          [activePendingUserInput.requestId]: {
            ...existing[activePendingUserInput.requestId],
            [questionId]: togglePendingUserInputOptionSelection(
              question,
              existing[activePendingUserInput.requestId]?.[questionId],
              optionLabel,
            ),
          },
        };
      });
      promptRef.current = "";
      composerRef.current?.resetCursorState({ cursor: 0 });
    },
    [activePendingProgress?.activeQuestion, activePendingUserInput, composerRef, promptRef],
  );

  const onChangeActivePendingUserInputCustomAnswer = useCallback(
    (
      questionId: string,
      value: string,
      nextCursor: number,
      expandedCursor: number,
      _cursorAdjacentToMention: boolean,
    ) => {
      if (!activePendingUserInput) {
        return;
      }
      promptRef.current = value;
      setPendingUserInputAnswersByRequestId((existing) => ({
        ...existing,
        [activePendingUserInput.requestId]: {
          ...existing[activePendingUserInput.requestId],
          [questionId]: setPendingUserInputCustomAnswer(
            existing[activePendingUserInput.requestId]?.[questionId],
            value,
          ),
        },
      }));
      const snapshot = composerRef.current?.readSnapshot();
      if (
        snapshot?.value !== value ||
        snapshot.cursor !== nextCursor ||
        snapshot.expandedCursor !== expandedCursor
      ) {
        composerRef.current?.focusAt(nextCursor);
      }
    },
    [activePendingUserInput, composerRef, promptRef],
  );

  const onAdvanceActivePendingUserInput = useCallback(() => {
    if (!activePendingUserInput || !activePendingProgress) {
      return;
    }
    if (activePendingProgress.isLastQuestion) {
      if (activePendingResolvedAnswers) {
        const nudge =
          readAskFewerQuestions() &&
          askFewerQuestionsAvailable &&
          !activePendingUserInput.credentialRequest &&
          !activePendingUserInput.responseApproval &&
          !activePendingUserInput.questions.some(
            (question) =>
              isActionApprovalQuestion(question) || isResponseApprovalQuestion(question),
          );
        void onRespondToUserInput(
          activePendingUserInput.requestId,
          nudge
            ? withAskFewerQuestionsNote(
                activePendingUserInput.questions,
                activePendingResolvedAnswers,
                activeThreadId ? { id: activeThreadId, worktreePath } : undefined,
              )
            : activePendingResolvedAnswers,
        );
      }
      return;
    }
    setActivePendingUserInputQuestionIndex(activePendingProgress.questionIndex + 1);
  }, [
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingUserInput,
    activeThreadId,
    worktreePath,
    readAskFewerQuestions,
    askFewerQuestionsAvailable,
    onRespondToUserInput,
    setActivePendingUserInputQuestionIndex,
  ]);

  const onPreviousActivePendingUserInputQuestion = useCallback(() => {
    if (!activePendingProgress) {
      return;
    }
    setActivePendingUserInputQuestionIndex(Math.max(activePendingProgress.questionIndex - 1, 0));
  }, [activePendingProgress, setActivePendingUserInputQuestionIndex]);

  const agentAnsweredRequestIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isAgentMode(interactionMode) || serverAnswersForAgentMode) return;
    if (!activePendingUserInput) {
      agentAnsweredRequestIdRef.current = null;
      return;
    }
    if (activePendingUserInput.credentialRequest || activePendingUserInput.responseApproval) return;
    if (isPersonOnlyQuestionRequestId(activePendingUserInput.requestId)) return;
    if (activeEnvironmentConnectionPhase !== "connected") return;
    const requestId = String(activePendingUserInput.requestId);
    if (agentAnsweredRequestIdRef.current === requestId) return;
    if (respondingUserInputRequestIds.includes(activePendingUserInput.requestId)) return;

    agentAnsweredRequestIdRef.current = requestId;
    void onRespondToUserInput(
      activePendingUserInput.requestId,
      buildAgentAnswers(activePendingUserInput.questions),
    ).catch(() => {
      agentAnsweredRequestIdRef.current = null;
    });
  }, [
    activeEnvironmentConnectionPhase,
    activePendingUserInput,
    interactionMode,
    onRespondToUserInput,
    respondingUserInputRequestIds,
    serverAnswersForAgentMode,
  ]);

  return {
    pendingApprovals,
    pendingUserInputs,
    respondingRequestIds,
    respondingUserInputRequestIds,
    activePendingUserInput,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingIsResponding,
    onRespondToApproval,
    onRespondToUserInput,
    setActivePendingUserInputQuestionIndex,
    onSelectActivePendingUserInputOption,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
  };
}

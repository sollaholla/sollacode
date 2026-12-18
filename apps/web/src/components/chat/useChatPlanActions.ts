import {
  type EnvironmentId,
  type ModelSelection,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { truncate } from "@t3tools/shared/String";
import { useCallback, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";

import { newMessageId, newThreadId } from "~/lib/utils";
import {
  buildPlanImplementationPrompt,
  buildPlanImplementationThreadTitle,
} from "../../proposedPlan";
import { useRightPanelStore } from "../../rightPanelStore";
import type { ChatMessage, Project, ProposedPlan, Thread } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "./ChatComposer";
import { formatOutgoingPrompt } from "./chatViewHelpers";
import type { ProposedPlanImplementTarget } from "./ProposedPlanCard";
import { useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";

export interface UseChatPlanActionsInput {
  readonly environmentId: EnvironmentId;
  readonly activeThread: Thread | null | undefined;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeThreadKey: string | null;
  readonly activeThreadKeyRef: RefObject<string | null>;
  readonly activeThreadBranch: string | null;
  readonly activeProject: Project | null;
  readonly activeProposedPlan: ProposedPlan | null;
  readonly isServerThread: boolean;
  readonly isSendBusy: boolean;
  readonly isConnecting: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly autoOpenPlanSidebar: boolean;
  readonly chatViewMountedRef: RefObject<boolean>;
  readonly composerSendScopeRef: RefObject<number>;
  readonly sendInFlightRef: RefObject<boolean>;
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly planSidebarDismissedForTurnRef: RefObject<string | null>;
  readonly planSidebarOpenOnNextThreadRef: RefObject<boolean>;
  readonly beginLocalDispatch: (options: { readonly preparingWorktree: boolean }) => void;
  readonly resetLocalDispatch: () => void;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
  readonly prepareTimelineForSend: (messageId: ChatMessage["id"]) => void;
  readonly setOptimisticUserMessages: Dispatch<SetStateAction<ChatMessage[]>>;
  readonly setComposerDraftInteractionMode: (
    target: ScopedThreadRef,
    mode: ProviderInteractionMode,
  ) => void;
  readonly startThreadTurn: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly message: {
        readonly messageId: ChatMessage["id"];
        readonly role: "user";
        readonly text: string;
        readonly attachments: [];
      };
      readonly modelSelection: ModelSelection;
      readonly titleSeed: string;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
      readonly sourceProposedPlan: {
        readonly threadId: ThreadId;
        readonly planId: string;
      };
      readonly createdAt: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly createThread: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly threadId: ThreadId;
      readonly projectId: Project["id"];
      readonly title: string;
      readonly modelSelection: ModelSelection;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
      readonly branch: string | null;
      readonly worktreePath: string | null;
      readonly createdAt: string;
    };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly deleteThread: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: ThreadId };
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly navigateToThread: (params: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }) => Promise<unknown>;
}

export interface ChatPlanActions {
  readonly onImplementProposedPlan: (plan: ProposedPlan) => Promise<boolean>;
  readonly onImplementProposedPlanInNewThread: (plan: ProposedPlan) => Promise<void>;
  readonly onImplementPlanInNewThread: () => Promise<void>;
  readonly onImplementTimelinePlan: (planId: string, target: ProposedPlanImplementTarget) => void;
}

/**
 * Orchestrates implementing a proposed plan either in the active thread or in
 * a newly spawned sibling thread, keeping timeline callbacks identity-stable.
 */
export function useChatPlanActions(input: UseChatPlanActionsInput): ChatPlanActions {
  const {
    environmentId,
    activeThread,
    activeThreadRef,
    activeThreadKey,
    activeThreadKeyRef,
    activeThreadBranch,
    activeProject,
    activeProposedPlan,
    isServerThread,
    isSendBusy,
    isConnecting,
    activeEnvironmentUnavailable,
    runtimeMode,
    interactionMode,
    autoOpenPlanSidebar,
    chatViewMountedRef,
    composerSendScopeRef,
    sendInFlightRef,
    composerRef,
    planSidebarDismissedForTurnRef,
    planSidebarOpenOnNextThreadRef,
    beginLocalDispatch,
    resetLocalDispatch,
    setThreadError,
    prepareTimelineForSend,
    setOptimisticUserMessages,
    setComposerDraftInteractionMode,
    startThreadTurn,
    createThread,
    deleteThread,
    navigateToThread,
  } = input;

  const onImplementProposedPlan = useCallback(
    async (plan: ProposedPlan) => {
      if (
        !activeThread ||
        !isServerThread ||
        isSendBusy ||
        isConnecting ||
        sendInFlightRef.current
      ) {
        return false;
      }

      const nextInteractionMode: ProviderInteractionMode =
        interactionMode === "agent" ? "agent" : "default";
      const trimmed = buildPlanImplementationPrompt(plan.planMarkdown);

      const sendCtx = composerRef.current?.getSendContext();
      if (!sendCtx?.providerAvailable) {
        return false;
      }
      const {
        selectedProvider: ctxSelectedProvider,
        selectedModel: ctxSelectedModel,
        selectedProviderModels: ctxSelectedProviderModels,
        selectedPromptEffort: ctxSelectedPromptEffort,
        selectedModelSelection: ctxSelectedModelSelection,
      } = sendCtx;

      const threadIdForSend = activeThread.id;
      const messageIdForSend = newMessageId();
      const messageCreatedAt = new Date().toISOString();
      const outgoingMessageText = formatOutgoingPrompt({
        provider: ctxSelectedProvider,
        model: ctxSelectedModel,
        models: ctxSelectedProviderModels,
        effort: ctxSelectedPromptEffort,
        text: trimmed,
      });

      const sendScope = composerSendScopeRef.current;
      const ownsComposer = () =>
        chatViewMountedRef.current &&
        activeThreadKeyRef.current === activeThreadKey &&
        composerSendScopeRef.current === sendScope;
      sendInFlightRef.current = true;
      beginLocalDispatch({ preparingWorktree: false });
      setThreadError(threadIdForSend, null);

      prepareTimelineForSend(messageIdForSend);

      setOptimisticUserMessages((existing) => [
        ...existing,
        {
          id: messageIdForSend,
          role: "user",
          text: outgoingMessageText,
          turnId: null,
          createdAt: messageCreatedAt,
          updatedAt: messageCreatedAt,
          streaming: false,
        },
      ]);

      setComposerDraftInteractionMode(
        scopeThreadRef(activeThread.environmentId, threadIdForSend),
        nextInteractionMode,
      );

      const startResult = await startThreadTurn({
        environmentId,
        input: {
          threadId: threadIdForSend,
          message: {
            messageId: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            attachments: [],
          },
          modelSelection: ctxSelectedModelSelection,
          titleSeed: activeThread.title,
          runtimeMode,
          interactionMode: nextInteractionMode,
          sourceProposedPlan: {
            threadId: activeThread.id,
            planId: plan.id,
          },
          createdAt: messageCreatedAt,
        },
      });
      const failure: AtomCommandResult<unknown, unknown> | null =
        startResult._tag === "Failure" ? startResult : null;

      if (failure === null) {
        if (autoOpenPlanSidebar) {
          planSidebarDismissedForTurnRef.current = null;
          if (activeThreadRef) {
            useRightPanelStore.getState().open(activeThreadRef, "plan");
          }
        }
        if (ownsComposer()) {
          sendInFlightRef.current = false;
          resetLocalDispatch();
        }
        return true;
      }

      setOptimisticUserMessages((existing) =>
        existing.filter((message) => message.id !== messageIdForSend),
      );
      if (!isAtomCommandInterrupted(failure)) {
        const error = squashAtomCommandFailure(failure);
        setThreadError(
          threadIdForSend,
          error instanceof Error ? error.message : "Failed to send plan follow-up.",
        );
      }
      if (ownsComposer()) {
        sendInFlightRef.current = false;
        resetLocalDispatch();
      }
      return false;
    },
    [
      activeThread,
      activeThreadKey,
      activeThreadKeyRef,
      activeThreadRef,
      autoOpenPlanSidebar,
      beginLocalDispatch,
      chatViewMountedRef,
      composerRef,
      composerSendScopeRef,
      environmentId,
      interactionMode,
      isConnecting,
      isSendBusy,
      isServerThread,
      planSidebarDismissedForTurnRef,
      prepareTimelineForSend,
      resetLocalDispatch,
      runtimeMode,
      sendInFlightRef,
      setComposerDraftInteractionMode,
      setOptimisticUserMessages,
      setThreadError,
      startThreadTurn,
    ],
  );

  const onImplementProposedPlanInNewThread = useCallback(
    async (plan: ProposedPlan) => {
      if (
        !activeThread ||
        !activeProject ||
        !isServerThread ||
        isSendBusy ||
        isConnecting ||
        activeEnvironmentUnavailable ||
        sendInFlightRef.current
      ) {
        return;
      }

      const sendCtx = composerRef.current?.getSendContext();
      if (!sendCtx?.providerAvailable) {
        return;
      }
      const {
        selectedProvider: ctxSelectedProvider,
        selectedModel: ctxSelectedModel,
        selectedProviderModels: ctxSelectedProviderModels,
        selectedPromptEffort: ctxSelectedPromptEffort,
        selectedModelSelection: ctxSelectedModelSelection,
      } = sendCtx;

      const createdAt = new Date().toISOString();
      const nextThreadId = newThreadId();
      const planMarkdown = plan.planMarkdown;
      const implementationInteractionMode: ProviderInteractionMode =
        interactionMode === "agent" ? "agent" : "default";
      const implementationPrompt = buildPlanImplementationPrompt(planMarkdown);
      const outgoingImplementationPrompt = formatOutgoingPrompt({
        provider: ctxSelectedProvider,
        model: ctxSelectedModel,
        models: ctxSelectedProviderModels,
        effort: ctxSelectedPromptEffort,
        text: implementationPrompt,
      });
      const nextThreadTitle = truncate(buildPlanImplementationThreadTitle(planMarkdown));
      const nextThreadModelSelection: ModelSelection = ctxSelectedModelSelection;

      const sendScope = composerSendScopeRef.current;
      const ownsComposer = () =>
        chatViewMountedRef.current &&
        activeThreadKeyRef.current === activeThreadKey &&
        composerSendScopeRef.current === sendScope;
      sendInFlightRef.current = true;
      beginLocalDispatch({ preparingWorktree: false });
      const finish = () => {
        if (ownsComposer()) {
          sendInFlightRef.current = false;
          resetLocalDispatch();
        }
      };

      const createResult = await createThread({
        environmentId,
        input: {
          threadId: nextThreadId,
          projectId: activeProject.id,
          title: nextThreadTitle,
          modelSelection: nextThreadModelSelection,
          runtimeMode,
          interactionMode: implementationInteractionMode,
          branch: activeThreadBranch,
          worktreePath: activeThread.worktreePath,
          createdAt,
        },
      });
      let failure: AtomCommandResult<unknown, unknown> | null =
        createResult._tag === "Failure" ? createResult : null;

      let saved = false;
      if (failure === null) {
        const startResult = await startThreadTurn({
          environmentId,
          input: {
            threadId: nextThreadId,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: outgoingImplementationPrompt,
              attachments: [],
            },
            modelSelection: ctxSelectedModelSelection,
            titleSeed: nextThreadTitle,
            runtimeMode,
            interactionMode: implementationInteractionMode,
            sourceProposedPlan: {
              threadId: activeThread.id,
              planId: plan.id,
            },
            createdAt,
          },
        });
        failure = startResult._tag === "Failure" ? startResult : null;
        saved = failure === null;
      }

      if (failure === null) {
        planSidebarOpenOnNextThreadRef.current = autoOpenPlanSidebar;
        const navigateResult = await settlePromise(() =>
          navigateToThread({
            environmentId: activeThread.environmentId,
            threadId: nextThreadId,
          }),
        );
        failure = navigateResult._tag === "Failure" ? navigateResult : null;
      }

      if (failure !== null && !saved) {
        const cleanupResult = await deleteThread({
          environmentId,
          input: {
            threadId: nextThreadId,
          },
        });
        if (cleanupResult._tag === "Failure" && !isAtomCommandInterrupted(cleanupResult)) {
          console.warn(
            "Failed to clean up implementation thread after start failure.",
            squashAtomCommandFailure(cleanupResult),
          );
        }
        if (!isAtomCommandInterrupted(failure)) {
          const error = squashAtomCommandFailure(failure);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not start implementation thread",
              description:
                error instanceof Error
                  ? error.message
                  : "An error occurred while creating the new thread.",
            }),
          );
        }
      }
      finish();
    },
    [
      activeEnvironmentUnavailable,
      activeProject,
      activeThread,
      activeThreadBranch,
      activeThreadKey,
      activeThreadKeyRef,
      autoOpenPlanSidebar,
      beginLocalDispatch,
      chatViewMountedRef,
      composerRef,
      composerSendScopeRef,
      createThread,
      deleteThread,
      environmentId,
      interactionMode,
      isConnecting,
      isSendBusy,
      isServerThread,
      navigateToThread,
      planSidebarOpenOnNextThreadRef,
      resetLocalDispatch,
      runtimeMode,
      sendInFlightRef,
      startThreadTurn,
    ],
  );

  const onImplementPlanInNewThread = useCallback(async () => {
    if (activeProposedPlan) await onImplementProposedPlanInNewThread(activeProposedPlan);
  }, [activeProposedPlan, onImplementProposedPlanInNewThread]);

  const implementTimelinePlanRef = useRef<
    (planId: string, target: ProposedPlanImplementTarget) => void
  >(() => {});
  useIsomorphicLayoutEffect(() => {
    implementTimelinePlanRef.current = (planId, target) => {
      const plan = activeThread?.proposedPlans.find((entry) => entry.id === planId);
      if (!plan) return;
      if (target === "new-thread") void onImplementProposedPlanInNewThread(plan);
      else void onImplementProposedPlan(plan);
    };
  });
  const onImplementTimelinePlan = useCallback(
    (planId: string, target: ProposedPlanImplementTarget) =>
      implementTimelinePlanRef.current(planId, target),
    [],
  );

  return {
    onImplementProposedPlan,
    onImplementProposedPlanInNewThread,
    onImplementPlanInNewThread,
    onImplementTimelinePlan,
  };
}

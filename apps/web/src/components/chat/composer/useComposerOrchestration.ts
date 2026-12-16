import type { ProviderInstanceId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  useCallback,
  useId,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";

import {
  type ComposerTrigger,
  collapseExpandedComposerCursor,
  detectComposerTrigger,
} from "../../../composer-logic";
import type { ComposerPromptEditorHandle } from "../../ComposerPromptEditor";
import {
  renderProviderTraitsMenuContent,
  renderProviderTraitsPicker,
} from "../composerProviderState";
import type { ChatComposerProps } from "./composerTypes";
import { useComposerAttachmentsAndTransfer } from "./useComposerAttachmentsAndTransfer";
import { useComposerCommandMenu } from "./useComposerCommandMenu";
import { useComposerDraftState } from "./useComposerDraftState";
import { useComposerModelAndContext } from "./useComposerModelAndContext";
import { useComposerPromptEditing } from "./useComposerPromptEditing";
import { useComposerSubmitAndHandle } from "./useComposerSubmitAndHandle";

export interface UseComposerOrchestrationParams {
  readonly props: ChatComposerProps;
  readonly isMobileViewport: boolean;
  readonly isComposerCollapsedMobile: boolean;
  readonly setIsComposerFocused: Dispatch<SetStateAction<boolean>>;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly composerFormRef: RefObject<HTMLFormElement | null>;
  readonly composerBlurFrameRef: RefObject<number | null>;
  readonly expandMobileComposerRef: RefObject<() => void>;
}

/**
 * Connects draft state, prompt editing, attachments/transfer, model & context
 * selection, command menu, submit/handle wiring, dialog state, and provider
 * traits controls for {@link ChatComposer}.
 */
export function useComposerOrchestration(params: UseComposerOrchestrationParams) {
  const {
    props,
    isMobileViewport,
    isComposerCollapsedMobile,
    setIsComposerFocused,
    composerEditorRef,
    composerFormRef,
    composerBlurFrameRef,
    expandMobileComposerRef,
  } = params;

  const {
    composerDraftTarget,
    environmentId,
    routeKind,
    routeThreadRef,
    draftId,
    activeThreadId,
    activeThread,
    isServerThread,
    acceptUntargetedQuotes = false,
    projectSelectionRequired,
    canReferenceLocalFiles,
    phase,
    isInterruptible,
    isConnecting,
    isSendBusy,
    sendDisabledReason,
    isPreparingWorktree,
    pushToTalkStatus,
    isInterrupting,
    hasQueuedSendNow,
    isPromotingQueued,
    environmentUnavailable,
    activePendingApproval,
    pendingUserInputs,
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingIsResponding,
    activePendingDraftAnswers,
    showPlanFollowUpPrompt,
    activeProposedPlan,
    activePlan,
    sidebarProposedPlan,
    planSidebarOpen,
    runtimeMode,
    interactionMode,
    lockedProvider,
    providerStatuses,
    activeProjectDefaultModelSelection,
    activeThreadModelSelection,
    activeThreadActivities,
    settings,
    gitCwd,
    promptRef,
    composerRef,
    composerImagesRef,
    composerTerminalContextsRef,
    composerElementContextsRef,
    onSend,
    onApplySettings,
    onPromoteQueued,
    onInterrupt,
    onImplementPlanInNewThread,
    onChangeActivePendingUserInputCustomAnswer,
    getModelDisabledReason,
    toggleInteractionMode,
    handleInteractionModeChange,
    scheduleComposerFocus,
    setThreadError,
    persistModelSelectionAsDefault,
  } = props;

  const [modelRestrictionsOpen, setModelRestrictionsOpen] = useState(false);

  const draft = useComposerDraftState({
    composerDraftTarget,
    routeKind,
    routeThreadRef,
  });

  const validationMessageId = useId();
  const noProviderMessageId = useId();

  const [composerCursor, setComposerCursor] = useState(() =>
    collapseExpandedComposerCursor(draft.prompt, draft.prompt.length),
  );
  const [composerTrigger, setComposerTrigger] = useState<ComposerTrigger | null>(() =>
    detectComposerTrigger(draft.prompt, draft.prompt.length),
  );
  const [isComposerModelPickerOpen, setIsComposerModelPickerOpen] = useState(false);

  const isComposerApprovalState = activePendingApproval !== null;
  const hasPendingComposerCard = activePendingApproval !== null || pendingUserInputs.length > 0;

  const editing = useComposerPromptEditing({
    composerDraftTarget,
    promptRef,
    composerEditorRef,
    expandMobileComposerRef,
    isComposerCollapsedMobile,
    isComposerApprovalState,
    isConnecting,
    projectSelectionRequired,
    composerCursor,
    composerTerminalContexts: draft.composerTerminalContexts,
    pendingUserInputsCount: pendingUserInputs.length,
    activePendingProgress,
    setComposerCursor,
    setComposerTrigger,
    setComposerDraftPrompt: draft.setComposerDraftPrompt,
    removeComposerDraftTerminalContext: draft.removeComposerDraftTerminalContext,
    setComposerDraftTerminalContexts: draft.setComposerDraftTerminalContexts,
    onChangeActivePendingUserInputCustomAnswer,
    scheduleComposerFocus,
  });

  const attachments = useComposerAttachmentsAndTransfer({
    composerDraftTarget,
    environmentId,
    draftKey: draft.draftKey,
    activeThreadId,
    composerImages: draft.composerImages,
    composerImagesRef,
    promptRef,
    composerEditorRef,
    expandMobileComposerRef,
    isComposerCollapsedMobile,
    hasPendingComposerCard,
    canReferenceLocalFiles,
    setComposerDraftPrompt: draft.setComposerDraftPrompt,
    addComposerDraftImage: draft.addComposerDraftImage,
    addComposerDraftImages: draft.addComposerDraftImages,
    removeComposerDraftImage: draft.removeComposerDraftImage,
    clearComposerDraftPersistedAttachments: draft.clearComposerDraftPersistedAttachments,
    clearComposerDraftPromptAndImages: draft.clearComposerDraftPromptAndImages,
    syncComposerDraftPersistedAttachments: draft.syncComposerDraftPersistedAttachments,
    getComposerDraft: draft.getComposerDraft,
    setComposerCursor,
    setComposerTrigger,
    syncEditorTextPresence: draft.syncEditorTextPresence,
    resolveTextTarget: editing.resolveTextTarget,
    applyPromptReplacement: editing.applyPromptReplacement,
    insertComposerTextAtEnd: editing.insertComposerTextAtEnd,
    scheduleComposerFocus,
    setThreadError,
  });

  const navigate = useNavigate();
  // Settings edit the primary environment only, so this follows
  // onManageProviderAccounts, which is undefined for other environments.
  const openSharedBackendSettings = useCallback(() => {
    void navigate({ to: "/settings/providers", hash: "setting-chat-mode" });
  }, [navigate]);

  const model = useComposerModelAndContext({
    composerDraftTarget,
    composerDraft: draft.composerDraft,
    prompt: draft.prompt,
    environmentId,
    activeThreadId,
    activeThread,
    isServerThread,
    lockedProvider,
    providerStatuses,
    activeProjectDefaultModelSelection,
    activeThreadModelSelection,
    activeThreadActivities,
    settings,
    runtimeMode,
    interactionMode,
    hasPendingImageDrops: attachments.hasPendingImageDrops,
    pendingUserInputsCount: pendingUserInputs.length,
    currentEditorPromptTooLong: draft.currentEditorPromptTooLong,
    sendDisabledReason,
    setComposerDraftModelSelection: draft.setComposerDraftModelSelection,
    setComposerDraftRuntimeMode: draft.setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode: draft.setComposerDraftInteractionMode,
    scheduleComposerFocus,
    onOpenSharedBackendSettings: props.onManageProviderAccounts
      ? openSharedBackendSettings
      : undefined,
  });

  const handleOpenModelPicker = useCallback(() => {
    setIsComposerModelPickerOpen(true);
  }, []);

  const handleOpenModelRestrictions = useCallback(() => {
    setModelRestrictionsOpen(true);
  }, []);

  const menu = useComposerCommandMenu({
    composerTrigger,
    environmentId,
    gitCwd,
    isServerThread,
    activeThreadId: activeThread?.id ?? null,
    routeThreadRef,
    rightPanelThreadRef: draft.rightPanelThreadRef,
    selectedProvider: model.selectedProvider,
    selectedProviderStatus: model.selectedProviderStatus,
    readComposerSnapshot: editing.readComposerSnapshot,
    applyPromptReplacement: editing.applyPromptReplacement,
    handleInteractionModeChange,
    onOpenModelPicker: handleOpenModelPicker,
  });

  const submit = useComposerSubmitAndHandle({
    composerDraftTarget,
    environmentId,
    draftId,
    activeThreadId,
    activeThread,
    isServerThread,
    acceptUntargetedQuotes,
    projectSelectionRequired,
    phase,
    isInterruptible,
    isConnecting,
    isSendBusy,
    isPreparingWorktree,
    pushToTalkStatus,
    isInterrupting,
    hasQueuedSendNow,
    isPromotingQueued,
    environmentUnavailable,
    prompt: draft.prompt,
    composerImages: draft.composerImages,
    composerTerminalContexts: draft.composerTerminalContexts,
    composerElementContexts: draft.composerElementContexts,
    composerPreviewAnnotations: draft.composerPreviewAnnotations,
    composerReviewComments: draft.composerReviewComments,
    nonPersistedComposerImageIds: draft.nonPersistedComposerImageIds,
    activePendingApproval,
    pendingUserInputs,
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingIsResponding,
    activePendingDraftAnswers,
    showPlanFollowUpPrompt,
    activeProposedPlan,
    activePlan,
    sidebarProposedPlan,
    planSidebarOpen,
    followUpSuggestionsEnabled: settings.followUpSuggestionsEnabled,
    isMobileViewport,
    isComposerCollapsedMobile,
    isComposerApprovalState,
    composerCursor,
    setComposerCursor,
    setComposerTrigger,
    setIsComposerFocused,
    isComposerModelPickerOpen,
    setIsComposerModelPickerOpen,
    composerEditorRef,
    composerFormRef,
    composerBlurFrameRef,
    expandMobileComposerRef,
    promptRef,
    composerImagesRef,
    composerTerminalContextsRef,
    composerElementContextsRef,
    composerRef,
    currentEditorHasText: draft.currentEditorHasText,
    currentEditorPromptTooLong: draft.currentEditorPromptTooLong,
    syncEditorTextPresence: draft.syncEditorTextPresence,
    hasPendingImageDropsForDraft: attachments.hasPendingImageDropsForDraft,
    addComposerFiles: attachments.addComposerFiles,
    handleClipboardPaste: (event: ClipboardEvent) =>
      attachments.onComposerPaste(event, { fallbackToPlainTextAtEnd: true }),
    resetDragState: attachments.resetDragState,
    noProviderAvailable: model.noProviderAvailable,
    isSendDisabled: model.isSendDisabled,
    settingsUpdateLabel: model.settingsUpdateLabel,
    selectedPromptEffort: model.selectedPromptEffort,
    selectedModelOptionsForDispatch: model.selectedModelOptionsForDispatch,
    selectedModelSelection: model.selectedModelSelection,
    selectedProvider: model.selectedProvider,
    selectedModel: model.selectedModel,
    selectedProviderModels: model.selectedProviderModels,
    composerMenuOpenRef: menu.composerMenuOpenRef,
    composerMenuItemsRef: menu.composerMenuItemsRef,
    activeComposerMenuItemRef: menu.activeComposerMenuItemRef,
    clearComposerHighlightedItem: menu.clearComposerHighlightedItem,
    resolveActiveComposerTrigger: menu.resolveActiveComposerTrigger,
    onSelectComposerItem: menu.onSelectComposerItem,
    nudgeComposerMenuHighlight: menu.nudgeComposerMenuHighlight,
    setPrompt: editing.setPrompt,
    setPromptFromTraits: editing.setPromptFromTraits,
    setComposerDraftPrompt: draft.setComposerDraftPrompt,
    insertComposerDraftTerminalContext: draft.insertComposerDraftTerminalContext,
    resolveTextTarget: editing.resolveTextTarget,
    applyPromptReplacement: editing.applyPromptReplacement,
    readComposerSnapshot: editing.readComposerSnapshot,
    insertComposerTextAtEnd: editing.insertComposerTextAtEnd,
    onSend,
    onPromoteQueued,
    onChangeActivePendingUserInputCustomAnswer,
    toggleInteractionMode,
    scheduleComposerFocus,
  });

  const composerAriaDescribedBy =
    [
      model.isSendDisabled ? validationMessageId : null,
      submit.showNoProviderInlineNotice ? noProviderMessageId : null,
    ]
      .filter((value): value is string => value !== null)
      .join(" ") || undefined;

  const providerTraitsMenuContent = renderProviderTraitsMenuContent({
    provider: model.selectedProvider,
    instanceId: model.selectedInstanceId,
    ...(routeKind === "server" ? { threadRef: routeThreadRef } : {}),
    ...(routeKind === "draft" && draftId ? { draftId } : {}),
    model: model.selectedModel,
    models: model.selectedProviderModels,
    modelOptions: model.composerModelOptions?.[model.selectedInstanceId],
    persistSticky: persistModelSelectionAsDefault,
    prompt: draft.prompt,
    onPromptChange: editing.setPromptFromTraits,
    sharedBackendScope: model.sharedBackendTraitsScope,
  });
  const providerTraitsPicker = renderProviderTraitsPicker({
    provider: model.selectedProvider,
    instanceId: model.selectedInstanceId,
    ...(routeKind === "server" ? { threadRef: routeThreadRef } : {}),
    ...(routeKind === "draft" && draftId ? { draftId } : {}),
    model: model.selectedModel,
    models: model.selectedProviderModels,
    modelOptions: model.composerModelOptions?.[model.selectedInstanceId],
    persistSticky: persistModelSelectionAsDefault,
    iconOnly: submit.composerFooterLayoutMode === "icons",
    prompt: draft.prompt,
    onPromptChange: editing.setPromptFromTraits,
    sharedBackendScope: model.sharedBackendTraitsScope,
  });

  const handleInterruptPrimaryAction = useCallback(() => {
    void onInterrupt();
  }, [onInterrupt]);
  const handleImplementPlanInNewThreadPrimaryAction = useCallback(() => {
    void onImplementPlanInNewThread();
  }, [onImplementPlanInNewThread]);
  const handleGetModelDisabledReason = useCallback(
    (instanceId: ProviderInstanceId, modelName: string) =>
      model.modelPolicy.disabledReason(instanceId, modelName) ??
      getModelDisabledReason?.(instanceId, modelName) ??
      null,
    [getModelDisabledReason, model.modelPolicy],
  );
  const handleApplySettingsAction = useCallback(() => {
    if (model.settingsUpdateLabel) onApplySettings(model.settingsUpdateLabel);
  }, [model.settingsUpdateLabel, onApplySettings]);

  return {
    validationMessageId,
    noProviderMessageId,
    modelRestrictionsOpen,
    setModelRestrictionsOpen,
    isComposerModelPickerOpen,
    setIsComposerModelPickerOpen,
    composerCursor,
    composerTrigger,
    isComposerApprovalState,
    hasPendingComposerCard,
    composerAriaDescribedBy,
    providerTraitsMenuContent,
    providerTraitsPicker,
    draft,
    editing,
    attachments,
    model,
    menu,
    submit,
    handleOpenModelPicker,
    handleOpenModelRestrictions,
    handleInterruptPrimaryAction,
    handleImplementPlanInNewThreadPrimaryAction,
    handleGetModelDisabledReason,
    handleApplySettingsAction,
  };
}

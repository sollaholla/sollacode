import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
} from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditor";
import { installMobileComposerTouchBoundary } from "./mobileComposerInteraction";
import { shouldCollapseMobileComposer } from "./mobileComposerPresentation";
import {
  ComposerCollapsedMobileView,
  ComposerEditorSection,
  ComposerHeaderPanels,
} from "./composer/ComposerBody";
import { ComposerDialogs } from "./composer/ComposerDialogs";
import { ComposerFooter } from "./composer/ComposerFooter";
import { ComposerSurfaceShell } from "./composer/ComposerSurfaceShell";
import {
  type ChatComposerHandle,
  type ChatComposerProps,
  isInsideComposerFloatingLayer,
} from "./composer/composerTypes";
import { useComposerMobileFocus } from "./composer/useComposerMobileFocus";
import { useComposerOrchestration } from "./composer/useComposerOrchestration";

export type { ChatComposerHandle, ChatComposerProps };

// --------------------------------------------------------------------------
// Component
// --------------------------------------------------------------------------

export const ChatComposer = memo(function ChatComposer(props: ChatComposerProps) {
  const {
    environmentId,
    routeKind,
    routeThreadRef,
    activeThreadId,
    isServerThread,
    forceExpandedOnMobile,
    projectSelectionRequired,
    isInterruptible,
    isConnecting,
    isSendBusy,
    isPreparingWorktree,
    pushToTalkStatus,
    pushToTalkDisabled,
    pushToTalkDisabledReason,
    isApplyingSettings,
    isInterrupting,
    hasQueuedSendNow,
    isPromotingQueued,
    activePendingApproval,
    pendingApprovals,
    pendingUserInputs,
    activePendingProgress,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    respondingRequestIds,
    respondingUserInputRequestIds,
    onRespondToActivePendingUserInput,
    showPlanFollowUpPrompt,
    activeProposedPlan,
    planSidebarLabel,
    planSidebarOpen,
    runtimeMode,
    interactionMode,
    lockedProvider,
    providerStatuses,
    resolvedTheme,
    settings,
    keybindings,
    terminalOpen,
    gitCwd,
    onPushToTalkToggle,
    activeProviderAccountSwitch,
    onSwitchProviderAccount,
    onPromoteQueued,
    onRespondToApproval,
    onSelectActivePendingUserInputOption,
    onAdvanceActivePendingUserInput,
    askFewerQuestionsAvailable = false,
    onPreviousActivePendingUserInputQuestion,
    onProviderModelSelect,
    setInteractionMode,
    handleRuntimeModeChange,
    togglePlanSidebar,
    onExpandImage,
  } = props;

  const [isComposerFocused, setIsComposerFocused] = useState(false);
  const [composerMenuAnchor, setComposerMenuAnchor] = useState<HTMLDivElement | null>(null);
  const isMobileViewport = useMediaQuery("max-sm");
  const isPortraitMobileViewport = useMediaQuery("(max-width: 639px) and (orientation: portrait)");
  // Set by the swipe-down gesture, cleared the moment the composer is opened
  // again. Held here rather than derived, because "put away" is a thing the
  // reader did, not a thing the current focus state can be read back from.
  const [swipeDismissedMobileComposer, setSwipeDismissedMobileComposer] = useState(false);
  const isComposerCollapsedMobile = shouldCollapseMobileComposer({
    isMobileViewport,
    isPortraitViewport: isPortraitMobileViewport,
    routeKind,
    forceExpandedOnMobile,
    isComposerFocused,
    voiceStatus: pushToTalkStatus,
    swipeDismissed: swipeDismissedMobileComposer,
  });

  const composerEditorRef = useRef<ComposerPromptEditorHandle>(null);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerSurfaceRef = useRef<HTMLDivElement>(null);
  const expandMobileComposerRef = useRef<() => void>(() => undefined);

  const clearSwipeDismiss = useCallback(() => {
    setSwipeDismissedMobileComposer(false);
  }, []);

  const {
    composerBlurFrameRef,
    expandMobileComposer,
    scheduleComposerCollapseCheck,
    cancelPendingBlurFrame,
  } = useComposerMobileFocus({
    isMobileViewport,
    composerEditorRef,
    composerSurfaceRef,
    expandMobileComposerRef,
    setIsComposerFocused,
    onClearSwipeDismiss: clearSwipeDismiss,
  });

  const {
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
  } = useComposerOrchestration({
    props,
    isMobileViewport,
    isComposerCollapsedMobile,
    setIsComposerFocused,
    composerEditorRef,
    composerFormRef,
    composerBlurFrameRef,
    expandMobileComposerRef,
  });

  const lockMessage = hasPendingComposerCard ? null : (props.vibeComposerLock?.message ?? null);
  /**
   * Swipe down on an unfocused composer to put it away.
   *
   * Read through a ref so the listeners are installed once per viewport rather
   * than re-bound every time the voice status or focus changes - re-installing
   * mid-gesture would drop the touch that is in progress.
   */
  const swipeDownDismissRef = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    swipeDownDismissRef.current = () => {
      // Not while the microphone is live: blurring during capture unmounts the
      // recorder controls, which is the one thing the collapse rules already go
      // out of their way to avoid.
      const activeElement = document.activeElement;
      if (
        pushToTalkStatus !== null ||
        (activeElement instanceof Element &&
          (composerSurfaceRef.current?.contains(activeElement) ||
            isInsideComposerFloatingLayer(activeElement)))
      ) {
        return;
      }
      // The expand animation can defer the blur state update by two frames.
      // A gesture confirmed unfocused by the boundary and live DOM owns collapse.
      setIsComposerFocused(false);
      setSwipeDismissedMobileComposer(true);
    };
  }, [pushToTalkStatus]);

  useEffect(() => {
    if (!isMobileViewport) return;
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    return installMobileComposerTouchBoundary(composerForm, {
      onSwipeDownDismiss: () => {
        swipeDownDismissRef.current();
      },
    });
  }, [isMobileViewport]);

  const handleSurfaceFocusCapture = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      const activeElement = event.target;
      if (
        isComposerCollapsedMobile &&
        activeElement instanceof HTMLElement &&
        activeElement.closest('[data-chat-composer-collapsed-controls="true"]')
      ) {
        return;
      }
      cancelPendingBlurFrame();
      setSwipeDismissedMobileComposer(false);
      setIsComposerFocused(true);
    },
    [cancelPendingBlurFrame, isComposerCollapsedMobile],
  );

  return (
    <form
      ref={composerFormRef}
      onSubmit={submit.submitComposer}
      className="chat-composer-measure min-w-0 overscroll-none"
      data-chat-composer-form="true"
    >
      <ComposerDialogs
        validationMessageId={validationMessageId}
        selectedModelBlockedReason={model.selectedModelBlockedReason}
        effectiveSendDisabledReason={lockMessage ? null : model.effectiveSendDisabledReason}
        currentEditorPromptTooLong={draft.currentEditorPromptTooLong}
        environmentId={environmentId}
        activeThreadId={activeThreadId}
        modelRestrictionsOpen={modelRestrictionsOpen}
        onModelRestrictionsOpenChange={setModelRestrictionsOpen}
      />
      <ComposerSurfaceShell
        isManualComposerLocked={!!lockMessage}
        composerSurfaceRef={composerSurfaceRef}
        composerFrameClassName={model.composerProviderState.composerFrameClassName}
        composerSurfaceClassName={model.composerProviderState.composerSurfaceClassName}
        isDragOverComposer={attachments.isDragOverComposer}
        projectSelectionRequired={projectSelectionRequired}
        hasPendingComposerCard={hasPendingComposerCard}
        showMobilePendingAnswerActions={submit.showMobilePendingAnswerActions}
        isComposerCollapsedMobile={isComposerCollapsedMobile}
        onComposerDragEnter={attachments.onComposerDragEnter}
        onComposerDragLeave={attachments.onComposerDragLeave}
        onComposerDragOver={attachments.onComposerDragOver}
        onComposerDrop={attachments.onComposerDrop}
        composerMentionDragHandlers={attachments.composerMentionDragHandlers}
        onComposerMentionDragLeaveCapture={attachments.onComposerMentionDragLeaveCapture}
        onSurfaceFocusCapture={handleSurfaceFocusCapture}
        onSurfaceBlurCapture={scheduleComposerCollapseCheck}
      >
        <ComposerHeaderPanels
          hasPendingComposerCard={hasPendingComposerCard}
          isComposerCollapsedMobile={isComposerCollapsedMobile}
          activePendingApproval={activePendingApproval}
          pendingApprovals={pendingApprovals}
          pendingUserInputs={pendingUserInputs}
          respondingUserInputRequestIds={respondingUserInputRequestIds}
          activePendingDraftAnswers={activePendingDraftAnswers}
          activePendingQuestionIndex={activePendingQuestionIndex}
          onSelectActivePendingUserInputOption={onSelectActivePendingUserInputOption}
          onAdvanceActivePendingUserInput={onAdvanceActivePendingUserInput}
          askFewerQuestionsAvailable={askFewerQuestionsAvailable}
          environmentId={environmentId}
          onRespondToActivePendingUserInput={onRespondToActivePendingUserInput}
          showMobilePendingAnswerActions={submit.showMobilePendingAnswerActions}
          routeKind={routeKind}
          routeThreadRef={routeThreadRef}
          showPlanFollowUpPrompt={showPlanFollowUpPrompt}
          activeProposedPlan={activeProposedPlan}
          planSidebarOpen={planSidebarOpen}
          togglePlanSidebar={togglePlanSidebar}
        />

        <ComposerCollapsedMobileView
          isComposerCollapsedMobile={isComposerCollapsedMobile}
          showCollapsedMobilePromptRow={submit.showCollapsedMobilePromptRow}
          activePendingApproval={activePendingApproval}
          pendingApprovals={pendingApprovals}
          respondingRequestIds={respondingRequestIds}
          onRespondToApproval={onRespondToApproval}
          pendingUserInputs={pendingUserInputs}
          respondingUserInputRequestIds={respondingUserInputRequestIds}
          activePendingDraftAnswers={activePendingDraftAnswers}
          activePendingQuestionIndex={activePendingQuestionIndex}
          onSelectActivePendingUserInputOption={onSelectActivePendingUserInputOption}
          onAdvanceActivePendingUserInput={onAdvanceActivePendingUserInput}
          askFewerQuestionsAvailable={askFewerQuestionsAvailable}
          environmentId={environmentId}
          onRespondToActivePendingUserInput={onRespondToActivePendingUserInput}
          routeKind={routeKind}
          routeThreadRef={routeThreadRef}
          activePendingProgress={activePendingProgress}
          expandMobileComposer={expandMobileComposer}
          pendingPrimaryAction={submit.pendingPrimaryAction}
          isSendBusy={isSendBusy}
          lockMessage={lockMessage}
          effectiveSendDisabledReason={model.effectiveSendDisabledReason}
          isConnecting={isConnecting}
          isEnvironmentUnavailable={submit.isEnvironmentUnavailable}
          unavailableReason={submit.unavailableReason}
          pushToTalkStatus={pushToTalkStatus}
          onPreviousActivePendingUserInputQuestion={onPreviousActivePendingUserInputQuestion}
          handleInterruptPrimaryAction={handleInterruptPrimaryAction}
          handleImplementPlanInNewThreadPrimaryAction={handleImplementPlanInNewThreadPrimaryAction}
          prompt={draft.prompt}
          noProviderAvailable={model.noProviderAvailable}
          canOpenProviderModelPicker={model.canOpenProviderModelPicker}
          collapsedComposerShowsStop={submit.collapsedComposerShowsStop}
          collapsedComposerPrimaryActionDisabled={submit.collapsedComposerPrimaryActionDisabled}
          collapsedComposerPrimaryActionLabel={submit.collapsedComposerPrimaryActionLabel}
          isInterrupting={isInterrupting}
          hasCurrentSendableContent={submit.hasCurrentSendableContent}
          canSendEmptyResume={submit.canSendEmptyResume}
          submitComposer={submit.submitComposer}
        />

        <ComposerEditorSection
          onMenuAnchorRef={setComposerMenuAnchor}
          composerMenuAnchor={composerMenuAnchor}
          hasPendingComposerCard={hasPendingComposerCard}
          hasComposerHeader={submit.hasComposerHeader}
          isComposerCollapsedMobile={isComposerCollapsedMobile}
          isComposerApprovalState={isComposerApprovalState}
          projectSelectionRequired={projectSelectionRequired}
          pendingUserInputsCount={pendingUserInputs.length}
          stashQueue={attachments.stashQueue}
          onRestoreStashEntry={attachments.restoreStashEntry}
          onDeleteStashEntry={attachments.deleteStashEntry}
          composerMenuOpen={menu.composerMenuOpen}
          environmentId={environmentId}
          composerMenuItems={menu.composerMenuItems}
          resolvedTheme={resolvedTheme}
          isComposerMenuLoading={menu.isComposerMenuLoading}
          composerTriggerKind={menu.composerTriggerKind}
          composerTrigger={composerTrigger}
          composerMenuEmptyState={menu.composerMenuEmptyState}
          activeComposerMenuItem={menu.activeComposerMenuItem}
          onComposerMenuItemHighlighted={menu.onComposerMenuItemHighlighted}
          onSelectComposerItem={menu.onSelectComposerItem}
          composerPreviewAnnotations={draft.composerPreviewAnnotations}
          composerReviewComments={draft.composerReviewComments}
          composerElementContexts={draft.composerElementContexts}
          composerImages={draft.composerImages}
          currentImageDrops={attachments.currentImageDrops}
          nonPersistedComposerImageIdSet={submit.nonPersistedComposerImageIdSet}
          gitCwd={gitCwd}
          openElementSourceFile={draft.openElementSourceFile}
          onRemovePreviewAnnotation={draft.handleRemovePreviewAnnotation}
          onRemoveReviewComment={draft.handleRemoveReviewComment}
          onRemoveElementContext={draft.handleRemoveElementContext}
          onRemoveImage={attachments.removeComposerImage}
          onRemovePendingImageDrop={attachments.removePendingImageDrop}
          onExpandImage={onExpandImage}
          followUpPreview={submit.followUpPreview}
          onAcceptFollowUpSuggestion={submit.acceptFollowUpSuggestion}
          showNoProviderInlineNotice={submit.showNoProviderInlineNotice}
          noProviderMessageId={noProviderMessageId}
          canOpenProviderModelPicker={model.canOpenProviderModelPicker}
          onOpenModelPicker={handleOpenModelPicker}
          onManageProviderAccounts={props.onManageProviderAccounts}
          composerEditorRef={composerEditorRef}
          composerAriaDescribedBy={composerAriaDescribedBy}
          currentEditorPromptTooLong={draft.currentEditorPromptTooLong}
          activePendingApproval={activePendingApproval}
          activePendingProgress={activePendingProgress}
          prompt={draft.prompt}
          composerCursor={composerCursor}
          composerTerminalContexts={draft.composerTerminalContexts}
          selectedProviderStatus={model.selectedProviderStatus}
          showComposerCutButton={submit.showComposerCutButton}
          onRemoveTerminalContext={editing.removeComposerTerminalContextFromDraft}
          onPromptChange={editing.onPromptChange}
          onTextPresenceChange={draft.setEditorHasText}
          onComposerCommandKey={submit.onComposerCommandKey}
          onComposerPaste={attachments.onComposerPaste}
          showPlanFollowUpPrompt={showPlanFollowUpPrompt}
          activeProposedPlan={activeProposedPlan}
          interactionMode={interactionMode}
          noProviderAvailable={model.noProviderAvailable}
          isConnecting={isConnecting}
          currentEditorHasText={draft.currentEditorHasText}
          onInsertComposerEmoji={editing.insertComposerEmoji}
          isCuttingComposerContents={attachments.isCuttingComposerContents}
          onCutComposerContents={() => void attachments.cutComposerContents()}
          showMobilePendingAnswerActions={submit.showMobilePendingAnswerActions}
          pendingPrimaryAction={submit.pendingPrimaryAction}
          isSendBusy={isSendBusy}
          lockMessage={lockMessage}
          effectiveSendDisabledReason={model.effectiveSendDisabledReason}
          isEnvironmentUnavailable={submit.isEnvironmentUnavailable}
          unavailableReason={submit.unavailableReason}
          pushToTalkStatus={pushToTalkStatus}
          onPreviousActivePendingUserInputQuestion={onPreviousActivePendingUserInputQuestion}
          handleInterruptPrimaryAction={handleInterruptPrimaryAction}
          handleImplementPlanInNewThreadPrimaryAction={handleImplementPlanInNewThreadPrimaryAction}
        />

        <ComposerFooter
          isComposerCollapsedMobile={isComposerCollapsedMobile}
          activePendingApproval={activePendingApproval}
          respondingRequestIds={respondingRequestIds}
          onRespondToApproval={onRespondToApproval}
          composerFooterLayoutMode={submit.composerFooterLayoutMode}
          hasPendingComposerCard={hasPendingComposerCard}
          pendingUserInputsCount={pendingUserInputs.length}
          showMobilePendingAnswerActions={submit.showMobilePendingAnswerActions}
          canOpenProviderModelPicker={model.canOpenProviderModelPicker}
          activeThreadProviderDisplayName={model.activeThreadProviderDisplayName}
          onManageProviderAccounts={props.onManageProviderAccounts}
          selectedInstanceId={
            model.sharedDisplay?.selection?.instanceId ?? model.selectedInstanceId
          }
          sharedDisplay={model.sharedDisplay}
          selectedModelForPickerWithCustomFallback={
            model.sharedDisplay?.selection?.model ?? model.selectedModelForPickerWithCustomFallback
          }
          lockedProvider={lockedProvider}
          lockedContinuationGroupKey={model.lockedContinuationGroupKey}
          providerInstanceEntries={model.providerInstanceEntries}
          keybindings={keybindings}
          modelOptionsByInstance={model.modelOptionsByInstance}
          terminalOpen={terminalOpen}
          isComposerModelPickerOpen={isComposerModelPickerOpen}
          noProviderAvailable={model.noProviderAvailable}
          selectedProviderEntry={model.selectedProviderEntry}
          modelPickerIconClassName={model.composerProviderState.modelPickerIconClassName}
          onModelPickerOpenChange={setIsComposerModelPickerOpen}
          getModelDisabledReason={handleGetModelDisabledReason}
          isServerThread={isServerThread}
          activeThreadId={activeThreadId}
          onOpenModelRestrictions={handleOpenModelRestrictions}
          onProviderModelSelect={onProviderModelSelect}
          onSwitchProviderAccount={onSwitchProviderAccount}
          showPlanSidebarToggle={submit.showPlanSidebarToggle}
          interactionMode={interactionMode}
          planSidebarLabel={planSidebarLabel}
          planSidebarOpen={planSidebarOpen}
          runtimeMode={runtimeMode}
          showInteractionModeToggle={model.composerProviderControls.showInteractionModeToggle}
          providerTraitsMenuContent={
            model.sharedDisplay?.selection ? null : providerTraitsMenuContent
          }
          providerTraitsPicker={model.sharedDisplay?.selection ? null : providerTraitsPicker}
          setInteractionMode={setInteractionMode}
          togglePlanSidebar={togglePlanSidebar}
          handleRuntimeModeChange={handleRuntimeModeChange}
          activeContextWindow={model.activeContextWindow}
          activeThreadSupportsConfigurableAutoCompaction={
            model.activeThreadSupportsConfigurableAutoCompaction
          }
          autoCompactionThresholdPercentage={settings.autoCompactionThresholdPercentage}
          onAutoCompactionThresholdChange={model.onAutoCompactionThresholdChange}
          isInterruptible={isInterruptible}
          isComposerPrimaryActionsCompact={submit.isComposerPrimaryActionsCompact}
          idleCompactionTokens={model.idleCompactionTokens}
          idleCompactionKept={model.idleCompactionKept}
          isMobileViewport={isMobileViewport}
          isSendBusy={isSendBusy}
          isConnecting={isConnecting}
          setIdleCompactionKept={model.setIdleCompactionKept}
          providerStatuses={providerStatuses}
          activeProviderAccountSwitch={activeProviderAccountSwitch}
          pendingPrimaryAction={submit.pendingPrimaryAction}
          sendWhileRunning={submit.sendWhileRunning}
          showPlanFollowUpPrompt={showPlanFollowUpPrompt}
          currentEditorHasText={draft.currentEditorHasText}
          lockMessage={lockMessage}
          effectiveSendDisabledReason={model.effectiveSendDisabledReason}
          isEnvironmentUnavailable={submit.isEnvironmentUnavailable}
          unavailableReason={submit.unavailableReason}
          isPreparingWorktree={isPreparingWorktree}
          hasCurrentSendableContent={submit.hasCurrentSendableContent}
          canSendEmptyResume={submit.canSendEmptyResume}
          pushToTalkStatus={pushToTalkStatus}
          pushToTalkDisabled={pushToTalkDisabled}
          pushToTalkDisabledReason={pushToTalkDisabledReason}
          pushToTalkAutoSend={settings.autoSendVoiceTranscription}
          settingsUpdateLabel={model.settingsUpdateLabel}
          isApplyingSettings={isApplyingSettings}
          isInterrupting={isInterrupting}
          hasQueuedSendNow={hasQueuedSendNow}
          isPromotingQueued={isPromotingQueued}
          onPushToTalkToggle={onPushToTalkToggle}
          onEmptyResumeClick={submit.handleEmptyResumeClick}
          onApplySettings={handleApplySettingsAction}
          onRevertSettings={model.revertSettingsToThread}
          onPromoteQueued={onPromoteQueued}
          selectedModel={model.selectedModel}
          onSignInProviderAccount={props.onSignInProviderAccount}
          addingProviderAccount={props.addingProviderAccount}
          onAddProviderAccount={props.onAddProviderAccount}
          onRemoveProviderAccount={props.onRemoveProviderAccount}
          onShowProviderAccountSwitch={props.onShowProviderAccountSwitch}
          environmentId={environmentId}
          onPreviousActivePendingUserInputQuestion={onPreviousActivePendingUserInputQuestion}
          handleInterruptPrimaryAction={handleInterruptPrimaryAction}
          handleImplementPlanInNewThreadPrimaryAction={handleImplementPlanInNewThreadPrimaryAction}
        />
      </ComposerSurfaceShell>
    </form>
  );
});

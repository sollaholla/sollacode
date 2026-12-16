import {
  formatPreviewHandBackActionLabel,
  formatPreviewTabLabel,
} from "@t3tools/client-runtime/preview/tab-control";
import { canResumeFailedThreadSession } from "@t3tools/client-runtime/state/thread-activity";
import type { ThreadSharedBackendState } from "@t3tools/client-runtime/state/shared-backend-selectors";
import type { MessageId, SharedBackendStatusSnapshot } from "@t3tools/contracts";
import type { ShipItCtaItem } from "@t3tools/shared/shipIt";
import { IconRocket } from "@tabler/icons-react-native";
import * as Haptics from "expo-haptics";
import type { RefObject } from "react";
import { Pressable, Text, useColorScheme, View, type LayoutChangeEvent } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import Animated, { FadeInDown, FadeOut } from "react-native-reanimated";

import { SymbolView } from "../../../components/AppSymbol";
import type { ComposerEditorHandle } from "../../../components/ComposerEditor";
import { useThemeColor } from "../../../lib/useThemeColor";
import { ComposerAgentCall } from "../../agentCalls/ComposerAgentCall";
import { PendingApprovalCard } from "../PendingApprovalCard";
import { ClosedPlanNotice, PendingPlanCard } from "../PendingPlanCard";
import { PendingUserInputCard } from "../PendingUserInputCard";
import { ThreadComposer } from "../ThreadComposer";
import { ThreadPausedCard } from "../ThreadPausedCard";
import type { ThreadDetailScreenProps, ThreadDetailSyncPhase } from "./types";

/** The provider the chat stopped on, for the paused card's title. */
function pausedProviderLabel(screenProps: ThreadDetailScreenProps): string {
  const thread = screenProps.selectedThread;
  const instanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
  const provider = screenProps.serverConfig?.providers.find(
    (entry) => entry.instanceId === instanceId,
  );
  return provider ? (provider.displayName ?? provider.driver) : "The provider";
}

export interface ThreadDetailComposerDockProps {
  readonly screenProps: ThreadDetailScreenProps;
  readonly isFocused: boolean;
  readonly contentMaxWidth: number | undefined;
  readonly composerOverlayRef: RefObject<View | null>;
  readonly composerEditorRef: RefObject<ComposerEditorHandle | null>;
  readonly composerBottomInset: number;
  readonly visibleThreadSyncPhase: ThreadDetailSyncPhase;
  readonly sharedBackendSnapshot?: SharedBackendStatusSnapshot | null;
  readonly threadSharedBackendState?: ThreadSharedBackendState | null;
  readonly shipItSubmitting: boolean;
  readonly onComposerLayout: (event: LayoutChangeEvent) => void;
  readonly onSendMessage: (options?: {
    readonly allowEmptyResume?: boolean;
    readonly promptOverride?: string;
  }) => Promise<MessageId | null>;
  readonly onPressShipIt: (cta: ShipItCtaItem) => void;
  readonly onExpandedChange: (expanded: boolean) => void;
}

export function ThreadDetailComposerDock(props: ThreadDetailComposerDockProps) {
  const { screenProps } = props;
  const amberIconTint = useColorScheme() === "dark" ? "#fbbf24" : "#b45309";
  const iconSubtleColor = useThemeColor("--color-icon-subtle");

  return (
    <KeyboardStickyView
      style={{ position: "absolute", bottom: 0, left: 0, right: 0 }}
      offset={{ closed: 0, opened: 0 }}
    >
      {/* No paddingTop here: the overlay's measured height becomes the
          list's bottom inset, so any padding above the pill/composer
          pushes the resting content floor up by the same amount. */}
      <View ref={props.composerOverlayRef} onLayout={props.onComposerLayout} className="w-full">
        <View className="w-full self-center" style={{ maxWidth: props.contentMaxWidth }}>
          {props.isFocused ? (
            <ComposerAgentCall
              environmentId={screenProps.environmentId}
              threadId={screenProps.selectedThread.id}
            />
          ) : null}
          {screenProps.activePendingApproval ||
          screenProps.activePendingUserInput ||
          screenProps.pendingProposedPlan ||
          screenProps.recentlyClosedProposedPlan ? (
            <Animated.View
              className="shrink-0 gap-3 px-4 pb-3"
              entering={FadeInDown.duration(220)}
              exiting={FadeOut.duration(140)}
            >
              {screenProps.activePendingApproval ? (
                <PendingApprovalCard
                  approval={screenProps.activePendingApproval}
                  respondingApprovalId={screenProps.respondingApprovalId}
                  onRespond={screenProps.onRespondToApproval}
                />
              ) : null}
              {screenProps.activePendingUserInput ? (
                <PendingUserInputCard
                  pendingUserInput={screenProps.activePendingUserInput}
                  drafts={screenProps.activePendingUserInputDrafts}
                  answers={screenProps.activePendingUserInputAnswers}
                  respondingUserInputId={screenProps.respondingUserInputId}
                  onSelectOption={screenProps.onSelectUserInputOption}
                  onChangeCustomAnswer={screenProps.onChangeUserInputCustomAnswer}
                  onSubmit={screenProps.onSubmitUserInput}
                  environmentId={screenProps.environmentId}
                  threadId={screenProps.selectedThread.id}
                />
              ) : null}
              {screenProps.pendingProposedPlan &&
              !screenProps.activePendingApproval &&
              !screenProps.activePendingUserInput ? (
                <PendingPlanCard
                  key={screenProps.pendingProposedPlan.id}
                  plan={screenProps.pendingProposedPlan}
                  isImplementing={screenProps.isImplementingProposedPlan}
                  implementDisabled={
                    screenProps.connectionStateLabel !== "connected" || screenProps.activeThreadBusy
                  }
                  repliesRefine={screenProps.composerInteractionMode === "plan"}
                  onImplement={() => void screenProps.onImplementProposedPlan()}
                  onClose={() => void screenProps.onCloseProposedPlan()}
                />
              ) : null}
              {screenProps.recentlyClosedProposedPlan &&
              !screenProps.pendingProposedPlan &&
              !screenProps.activePendingApproval &&
              !screenProps.activePendingUserInput ? (
                <ClosedPlanNotice
                  key={screenProps.recentlyClosedProposedPlan.id}
                  plan={screenProps.recentlyClosedProposedPlan}
                  onReopen={() => void screenProps.onReopenProposedPlan()}
                />
              ) : null}
            </Animated.View>
          ) : null}
        </View>

        {canResumeFailedThreadSession(screenProps.selectedThread) && screenProps.pauseDraft ? (
          <ThreadPausedCard
            lastError={screenProps.selectedThread.session?.lastError ?? ""}
            providerLabel={pausedProviderLabel(screenProps)}
            draft={screenProps.pauseDraft}
            resuming={screenProps.isResumingSession}
            disabled={
              screenProps.connectionStateLabel !== "connected" || screenProps.activeThreadBusy
            }
            onStageProvider={(instanceId) => screenProps.stagePausedProvider?.(instanceId)}
            onStageModel={(model) => screenProps.stagePausedModel?.(model)}
            onStageEffort={(effort) => screenProps.stagePausedEffort?.(effort)}
            onUndoStaged={() => screenProps.undoPausedStaged?.()}
            onResetSession={
              screenProps.onResetSession ? () => void screenProps.onResetSession!() : undefined
            }
            otherPausedCount={
              screenProps.serverConfig?.environment.capabilities.pausedThreadBulkResume === true
                ? screenProps.otherPausedThreadCount
                : 0
            }
            onResume={() => void screenProps.onResumeAllPaused()}
          />
        ) : null}

        {screenProps.activeBulkResume && screenProps.onStopResumingThreads ? (
          <View className="mb-2 items-center px-3">
            <View className="max-w-full flex-row items-center gap-2 rounded-full border border-border bg-card py-1 pl-3 pr-1">
              <Text
                numberOfLines={1}
                className="min-w-0 shrink font-t3-medium text-xs text-foreground"
              >
                {screenProps.activeBulkResume.count === 1
                  ? screenProps.activeBulkResume.mode === "switch"
                    ? "Switched 1 other chat"
                    : "1 other chat resumes next"
                  : screenProps.activeBulkResume.mode === "switch"
                    ? `Switched ${screenProps.activeBulkResume.count} other chats`
                    : `${screenProps.activeBulkResume.count} other chats resume next`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  screenProps.activeBulkResume.mode === "switch"
                    ? "Stop switching other chats"
                    : "Stop resuming other chats"
                }
                accessibilityState={{ disabled: screenProps.isStoppingBulkResume === true }}
                hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
                disabled={screenProps.isStoppingBulkResume === true}
                onPress={() => {
                  void Haptics.selectionAsync();
                  void screenProps.onStopResumingThreads?.();
                }}
                className="min-h-8 flex-row items-center justify-center rounded-full border border-border bg-secondary px-3 py-1 active:opacity-80 disabled:opacity-50"
              >
                <Text className="font-t3-semibold text-xs text-foreground">
                  {screenProps.isStoppingBulkResume ? "Stopping…" : "Stop"}
                </Text>
              </Pressable>
              {screenProps.onDismissBulkResume ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss bulk resume status"
                  hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
                  onPress={screenProps.onDismissBulkResume}
                  className="h-8 w-8 items-center justify-center rounded-full active:opacity-60"
                >
                  <SymbolView
                    name="xmark"
                    size={12}
                    tintColor={iconSubtleColor}
                    type="monochrome"
                  />
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}

        {screenProps.takenOverPreviewTabs &&
        screenProps.takenOverPreviewTabs.length > 0 &&
        screenProps.onHandBackPreviewTabs ? (
          <View className="mb-2 items-center px-3">
            <View className="max-w-full flex-row items-center gap-2 rounded-full border border-border bg-card py-1 pl-3 pr-1">
              <SymbolView
                name="hand.raised"
                size={13}
                tintColor={amberIconTint}
                type="monochrome"
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  screenProps.takenOverPreviewTabs.length === 1
                    ? `Open controlled tab ${formatPreviewTabLabel(screenProps.takenOverPreviewTabs[0]!)}`
                    : `Open one of ${screenProps.takenOverPreviewTabs.length} controlled tabs`
                }
                hitSlop={{ top: 12, bottom: 12, left: 6, right: 6 }}
                onPress={() =>
                  screenProps.onFocusTakenOverPreviewTab?.(screenProps.takenOverPreviewTabs![0]!)
                }
                className="min-w-0 shrink flex-row items-center gap-1 py-0.5 active:opacity-70"
              >
                {screenProps.takenOverPreviewTabs.length === 1 ? (
                  <>
                    <Text className="text-xs text-foreground-muted">Controlling</Text>
                    <Text
                      numberOfLines={1}
                      className="max-w-36 font-t3-medium text-xs text-foreground"
                    >
                      {formatPreviewTabLabel(screenProps.takenOverPreviewTabs[0]!)}
                    </Text>
                  </>
                ) : (
                  <Text className="font-t3-medium text-xs text-foreground">
                    Controlling {screenProps.takenOverPreviewTabs.length} tabs
                  </Text>
                )}
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={formatPreviewHandBackActionLabel(
                  screenProps.takenOverPreviewTabs.length,
                )}
                accessibilityState={{ disabled: screenProps.isHandingBackPreviewTabs === true }}
                hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                disabled={screenProps.isHandingBackPreviewTabs === true}
                onPress={() => {
                  void Haptics.selectionAsync();
                  screenProps.onHandBackPreviewTabs?.();
                }}
                className="flex-row items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/15 px-3 py-1.5 active:opacity-80 disabled:opacity-50"
              >
                <SymbolView
                  name="arrow.uturn.backward"
                  size={11}
                  tintColor={amberIconTint}
                  type="monochrome"
                />
                <Text className="font-t3-semibold text-xs text-amber-800 dark:text-amber-200">
                  {formatPreviewHandBackActionLabel(screenProps.takenOverPreviewTabs.length)}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {screenProps.activeShipItCta &&
        screenProps.activePendingApproval === null &&
        screenProps.activePendingUserInput === null ? (
          <View className="mb-2 items-center px-3">
            <View className="flex-row items-center gap-1.5 rounded-full border border-amber-500/40 bg-card p-1 pl-1.5">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={screenProps.activeShipItCta.label}
                accessibilityState={{ disabled: props.shipItSubmitting }}
                disabled={props.shipItSubmitting}
                onPress={() => props.onPressShipIt(screenProps.activeShipItCta!)}
                className="flex-row items-center gap-1.5 rounded-full bg-amber-400 px-4 py-2 active:opacity-85 disabled:opacity-60"
                style={{
                  shadowColor: "#f59e0b",
                  shadowOpacity: 0.55,
                  shadowRadius: 12,
                  shadowOffset: { width: 0, height: 0 },
                  elevation: 6,
                }}
              >
                <IconRocket size={14} color="#451a03" strokeWidth={2.2} />
                <Text className="font-t3-bold text-xs text-amber-950">
                  {screenProps.activeShipItCta.label}
                </Text>
              </Pressable>
              {screenProps.activeShipItCta.summary ? (
                <Text
                  numberOfLines={1}
                  className="max-w-44 px-1 text-xs text-neutral-600 dark:text-neutral-300"
                >
                  {screenProps.activeShipItCta.summary}
                </Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Dismiss ${screenProps.activeShipItCta.label}`}
                onPress={() => screenProps.onDismissShipItCta?.(screenProps.activeShipItCta!.ctaId)}
                hitSlop={8}
                className="h-7 w-7 items-center justify-center rounded-full active:opacity-60"
              >
                <SymbolView name="xmark" size={12} tintColor={iconSubtleColor} type="monochrome" />
              </Pressable>
            </View>
          </View>
        ) : null}

        <ThreadComposer
          editorRef={props.composerEditorRef}
          draftMessage={screenProps.draftMessage}
          draftAttachments={screenProps.draftAttachments}
          placeholder="Ask the repo agent, or run a command…"
          contentMaxWidth={props.contentMaxWidth}
          connectionState={screenProps.connectionStateLabel}
          connectionError={screenProps.connectionError}
          environmentLabel={screenProps.environmentLabel}
          threadSyncPhase={props.visibleThreadSyncPhase}
          selectedThread={screenProps.selectedThread}
          serverConfig={screenProps.serverConfig}
          sharedBackendSnapshot={props.sharedBackendSnapshot}
          threadSharedBackendState={props.threadSharedBackendState}
          queueCount={screenProps.selectedThreadQueueCount}
          hasQueuedSendNow={screenProps.hasQueuedSendNow}
          isPromotingQueuedMessages={screenProps.isPromotingQueuedMessages}
          activeThreadBusy={screenProps.activeThreadBusy}
          canResumeOnEmpty={
            screenProps.selectedThreadFeed.some((entry) => entry.type === "message") ||
            screenProps.selectedThread.latestTurn !== null
          }
          environmentId={screenProps.environmentId}
          projectCwd={screenProps.projectWorkspaceRoot}
          bottomInset={props.composerBottomInset}
          onChangeDraftMessage={screenProps.onChangeDraftMessage}
          onPickDraftImages={screenProps.onPickDraftImages}
          onNativePasteImages={screenProps.onNativePasteImages}
          onRemoveDraftImage={screenProps.onRemoveDraftImage}
          onStopThread={screenProps.onStopThread}
          onSendMessage={props.onSendMessage}
          onPromoteQueuedMessages={screenProps.onPromoteQueuedMessages}
          onReconnectEnvironment={screenProps.onReconnectEnvironment}
          onUpdateModelSelection={screenProps.onUpdateThreadModelSelection}
          onUpdateRuntimeMode={screenProps.onUpdateThreadRuntimeMode}
          onUpdateInteractionMode={screenProps.onUpdateThreadInteractionMode}
          onExpandedChange={props.onExpandedChange}
        />
      </View>
    </KeyboardStickyView>
  );
}

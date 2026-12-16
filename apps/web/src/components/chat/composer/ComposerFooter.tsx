import type { RequestProviderAccountAction } from "../providerAccountActions";
import { usePrimaryEnvironmentId } from "../../../state/environments";
import type {
  ApprovalRequestId,
  EnvironmentId,
  ProviderAccountSwitchState,
  ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInteractionMode,
  ResolvedKeybindingsConfig,
  RuntimeMode,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { CircleAlertIcon, ListTodoIcon } from "lucide-react";
import { memo, type ReactNode } from "react";
import { cn } from "~/lib/utils";
import {
  type deriveLatestContextWindowSnapshot,
  formatProviderDisplayName,
} from "../../../lib/contextWindow";
import type { AppModelOption } from "../../../modelSelection";
import {
  NO_PROVIDER_MODEL_SELECTION,
  type ProviderInstanceEntry,
} from "../../../providerInstances";
import type { PendingApproval } from "../../../session-logic";
import type { ComposerFooterLayoutMode } from "../../composerFooterLayout";
import { Button } from "../../ui/button";
import { Select, SelectItem, SelectPopup, SelectValue } from "../../ui/select";
import { Separator } from "../../ui/separator";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { CompactComposerControlsMenu } from "../CompactComposerControlsMenu";
import { ComposerControl, ComposerControlIcon, ComposerSelectControl } from "../ComposerControl";
import { ComposerPendingApprovalActions } from "../ComposerPendingApprovalActions";
import {
  ComposerPrimaryActions,
  type ComposerSendUnavailableReason,
} from "../ComposerPrimaryActions";
import { ContextWindowMeter, type SharedBackendContextMeterInfo } from "../ContextWindowMeter";
import { IdleCompactionChip } from "../IdleCompactionChip";
import { ProviderAccountSwitcher } from "../ProviderAccountSwitcher";
import { ProviderModelPicker } from "../ProviderModelPicker";
import type { SharedBackendModelPickerConfig } from "../SharedBackendModelPickerView";
import { interactionModeConfig, interactionModeOptions } from "../interactionModes";
import { runtimeModeConfig, runtimeModeDangerClasses, runtimeModeOptions } from "../runtimeModes";
import type { ChatComposerProps, PendingPrimaryActionState } from "./composerTypes";

const ComposerFooterModeControls = memo(function ComposerFooterModeControls(props: {
  iconOnly: boolean;
  showInteractionModeToggle: boolean;
  interactionMode: ProviderInteractionMode;
  runtimeMode: RuntimeMode;
  showPlanToggle: boolean;
  planSidebarLabel: string;
  planSidebarOpen: boolean;
  onInteractionModeChange: (mode: ProviderInteractionMode) => void;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
  onTogglePlanSidebar: () => void;
}) {
  const runtimeModeOption = runtimeModeConfig[props.runtimeMode];
  const runtimeModeIsDangerous = runtimeModeOption.tone === "danger";
  const RuntimeModeIcon = runtimeModeOption.icon;
  const interactionModeOption = interactionModeConfig[props.interactionMode];
  const InteractionModeIcon = interactionModeOption.icon;
  const planSidebarTooltip = props.planSidebarOpen
    ? `Hide ${props.planSidebarLabel.toLowerCase()} sidebar`
    : `Show ${props.planSidebarLabel.toLowerCase()} sidebar`;

  // A picker rather than a cycling button: with more than two modes, clicking
  // to advance one step makes the current mode hard to predict and impossible
  // to jump between directly.
  const interactionModeToggle = props.showInteractionModeToggle ? (
    <>
      <Separator
        orientation="vertical"
        className={cn("mx-0.5 hidden h-4 sm:block", props.iconOnly && "sm:hidden")}
      />
      <Tooltip>
        <Select
          value={props.interactionMode}
          onValueChange={(value) => props.onInteractionModeChange(value!)}
        >
          <TooltipTrigger
            render={
              <ComposerSelectControl
                className={cn(
                  "font-medium",
                  props.iconOnly &&
                    "size-8 justify-center px-0 [&_[data-slot=select-icon]]:hidden [&_[data-slot=select-value]]:hidden",
                  props.interactionMode !== "default" &&
                    "bg-gold-500/10 text-gold-700 hover:bg-gold-500/15 hover:text-gold-800 dark:text-gold-400 dark:hover:text-gold-300",
                )}
                aria-label={`Interaction mode: ${interactionModeOption.label}`}
                data-chat-composer-control-display={props.iconOnly ? "icon" : "label"}
              />
            }
          >
            <ComposerControlIcon
              icon={InteractionModeIcon}
              className={
                props.interactionMode !== "default" ? "text-current opacity-100" : undefined
              }
            />
            <SelectValue>{interactionModeOption.label}</SelectValue>
          </TooltipTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {interactionModeOptions.map((mode) => {
              const option = interactionModeConfig[mode];
              const OptionIcon = option.icon;
              return (
                <SelectItem key={mode} value={mode} hideIndicator className="min-w-64 py-2">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="grid min-w-0 flex-1 gap-0.5">
                      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                        <OptionIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        {option.label}
                      </span>
                      <span className="text-muted-foreground text-xs leading-4">
                        {option.description}
                      </span>
                    </div>
                  </div>
                </SelectItem>
              );
            })}
          </SelectPopup>
        </Select>
        <TooltipPopup side="top">
          {props.iconOnly
            ? `${interactionModeOption.label}: ${interactionModeOption.description}`
            : interactionModeOption.description}
        </TooltipPopup>
      </Tooltip>
    </>
  ) : null;

  return (
    <>
      <Separator
        orientation="vertical"
        className={cn("mx-0.5 hidden h-4 sm:block", props.iconOnly && "sm:hidden")}
      />

      <Tooltip>
        <Select
          value={props.runtimeMode}
          onValueChange={(value) => props.onRuntimeModeChange(value!)}
        >
          <TooltipTrigger
            render={
              <ComposerSelectControl
                className={cn(
                  "font-medium",
                  props.iconOnly &&
                    "size-8 justify-center px-0 [&_[data-slot=select-icon]]:hidden [&_[data-slot=select-value]]:hidden",
                  runtimeModeIsDangerous && runtimeModeDangerClasses.control,
                )}
                aria-label={`Runtime mode: ${runtimeModeOption.label}`}
                data-chat-composer-control-display={props.iconOnly ? "icon" : "label"}
              />
            }
          >
            <ComposerControlIcon
              icon={RuntimeModeIcon}
              className={runtimeModeIsDangerous ? "text-current opacity-100" : undefined}
            />
            <SelectValue>{runtimeModeOption.label}</SelectValue>
          </TooltipTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {runtimeModeOptions.map((mode) => {
              const option = runtimeModeConfig[mode];
              const OptionIcon = option.icon;
              const optionIsDangerous = option.tone === "danger";
              return (
                <SelectItem
                  key={mode}
                  value={mode}
                  hideIndicator
                  className={cn(
                    "min-w-64 py-2",
                    optionIsDangerous && runtimeModeDangerClasses.item,
                  )}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="grid min-w-0 flex-1 gap-0.5">
                      <span
                        className={cn(
                          "inline-flex items-center gap-1.5 font-medium",
                          optionIsDangerous ? runtimeModeDangerClasses.label : "text-foreground",
                        )}
                      >
                        <OptionIcon
                          className={cn(
                            "size-3.5 shrink-0",
                            optionIsDangerous
                              ? runtimeModeDangerClasses.icon
                              : "text-muted-foreground",
                          )}
                        />
                        {option.label}
                      </span>
                      <span
                        className={cn(
                          "text-xs leading-4",
                          optionIsDangerous
                            ? runtimeModeDangerClasses.description
                            : "text-muted-foreground",
                        )}
                      >
                        {option.description}
                      </span>
                    </div>
                  </div>
                </SelectItem>
              );
            })}
          </SelectPopup>
        </Select>
        <TooltipPopup side="top">
          {props.iconOnly
            ? `${runtimeModeOption.label}: ${runtimeModeOption.description}`
            : runtimeModeOption.description}
        </TooltipPopup>
      </Tooltip>

      {interactionModeToggle}

      {props.showPlanToggle ? (
        <>
          <Separator
            orientation="vertical"
            className={cn("mx-0.5 hidden h-4 sm:block", props.iconOnly && "sm:hidden")}
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <ComposerControl
                  className={cn(
                    "shrink-0 whitespace-nowrap",
                    props.iconOnly && "size-8 justify-center px-0",
                    props.planSidebarOpen
                      ? "bg-gold-500/10 text-gold-700 hover:bg-gold-500/15 hover:text-gold-800 dark:text-gold-400 dark:hover:text-gold-300"
                      : "text-muted-foreground hover:text-foreground/90",
                  )}
                  type="button"
                  onClick={props.onTogglePlanSidebar}
                  aria-label={planSidebarTooltip}
                  data-chat-composer-control-display={props.iconOnly ? "icon" : "label"}
                />
              }
            >
              <ComposerControlIcon
                icon={ListTodoIcon}
                className={props.planSidebarOpen ? "text-current opacity-100" : undefined}
              />
              <span className={props.iconOnly ? "sr-only" : "sr-only sm:not-sr-only"}>
                {props.planSidebarLabel}
              </span>
            </TooltipTrigger>
            <TooltipPopup side="top">{planSidebarTooltip}</TooltipPopup>
          </Tooltip>
        </>
      ) : null}
    </>
  );
});

const ComposerFooterPrimaryActions = memo(function ComposerFooterPrimaryActions(props: {
  compact: boolean;
  providers: ReadonlyArray<ServerProvider>;
  activeProviderInstanceId: ProviderInstanceId;
  activeProviderAccountSwitch: ProviderAccountSwitchState | null;
  activeContextWindow: ReturnType<typeof deriveLatestContextWindowSnapshot>;
  sharedBackendContext?: SharedBackendContextMeterInfo | null | undefined;
  activeThreadProviderDisplayName: string | null;
  activeThreadSupportsConfigurableAutoCompaction: boolean;
  autoCompactionThresholdPercentage: UnifiedSettings["autoCompactionThresholdPercentage"];
  onAutoCompactionThresholdChange: (
    value: UnifiedSettings["autoCompactionThresholdPercentage"],
  ) => void;
  isPreparingWorktree: boolean;
  pendingAction: PendingPrimaryActionState | null;
  isRunning: boolean;
  sendWhileRunning: boolean;
  showPlanFollowUpPrompt: boolean;
  planFollowUpRefines: boolean;
  promptHasText: boolean;
  isSendBusy: boolean;
  sendDisabledReason: string | null;
  isConnecting: boolean;
  isEnvironmentUnavailable: boolean;
  unavailableReason?: ComposerSendUnavailableReason | null;
  hasSendableContent: boolean;
  canSendEmptyResume: boolean;
  pushToTalkStatus: "recording" | "loading" | "transcribing" | "refining" | null;
  pushToTalkDisabled: boolean;
  pushToTalkDisabledReason: string | null;
  pushToTalkAutoSend: boolean;
  settingsUpdateLabel: string | null;
  isApplyingSettings: boolean;
  isInterrupting: boolean;
  hasQueuedSendNow: boolean;
  isPromotingQueued: boolean;
  preserveComposerFocusOnPointerDown?: boolean;
  onPushToTalkToggle: () => void;
  onEmptyResumeClick: () => void;
  onApplySettings: () => void;
  onRevertSettings: () => void;
  onPromoteQueued: () => void;
  onSwitchProviderAccount: RequestProviderAccountAction;
  activeModel: string;
  onUseProviderAccount: (instanceId: ProviderInstanceId, model: string) => void;
  onSignInProviderAccount: (instanceId: ProviderInstanceId) => void;
  addingProviderAccount?: boolean | undefined;
  onAddProviderAccount: () => Promise<boolean>;
  onRemoveProviderAccount: (instanceId: ProviderInstanceId) => void;
  onManageProviderAccounts?: (() => void) | undefined;
  onShowProviderAccountSwitch: () => void;
  environmentId: EnvironmentId;
  onPreviousPendingQuestion: () => void;
  onInterrupt: () => void;
  onImplementPlanInNewThread: () => void;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  return (
    <>
      {props.activeContextWindow || props.sharedBackendContext ? (
        <ContextWindowMeter
          usage={props.activeContextWindow}
          sharedBackendContext={props.sharedBackendContext}
          providerDisplayName={props.activeThreadProviderDisplayName}
          configurableAutoCompaction={props.activeThreadSupportsConfigurableAutoCompaction}
          autoCompactionThresholdPercentage={props.autoCompactionThresholdPercentage}
          onAutoCompactionThresholdChange={props.onAutoCompactionThresholdChange}
          autoCompactionDisabledReason={
            props.isRunning ? "Finish the active turn to change this threshold." : null
          }
        />
      ) : null}
      {props.isPreparingWorktree ? (
        <span className="text-muted-foreground text-xs">Preparing worktree...</span>
      ) : null}
      <ProviderAccountSwitcher
        providers={props.providers}
        activeInstanceId={props.activeProviderInstanceId}
        activeSwitch={props.activeProviderAccountSwitch}
        onSwitchUser={props.onSwitchProviderAccount}
        activeModel={props.activeModel}
        onUseAccount={props.onUseProviderAccount}
        onSignInAccount={props.onSignInProviderAccount}
        addingAccount={props.addingProviderAccount === true}
        onAddAccount={props.onAddProviderAccount}
        onRemoveAccount={props.onRemoveProviderAccount}
        onManageAccounts={
          primaryEnvironmentId === props.environmentId ? props.onManageProviderAccounts : undefined
        }
        onShowAccountSwitch={props.onShowProviderAccountSwitch}
        environmentId={props.environmentId}
      />
      <ComposerPrimaryActions
        compact={props.compact}
        pendingAction={props.pendingAction}
        isRunning={props.isRunning}
        sendWhileRunning={props.sendWhileRunning}
        showPlanFollowUpPrompt={props.showPlanFollowUpPrompt}
        planFollowUpRefines={props.planFollowUpRefines}
        promptHasText={props.promptHasText}
        isSendBusy={props.isSendBusy}
        sendDisabledReason={props.sendDisabledReason}
        isConnecting={props.isConnecting}
        isEnvironmentUnavailable={props.isEnvironmentUnavailable}
        unavailableReason={props.unavailableReason ?? null}
        isPreparingWorktree={props.isPreparingWorktree}
        hasSendableContent={props.hasSendableContent}
        canSendEmptyResume={props.canSendEmptyResume}
        pushToTalkStatus={props.pushToTalkStatus}
        pushToTalkDisabled={props.pushToTalkDisabled}
        pushToTalkDisabledReason={props.pushToTalkDisabledReason}
        pushToTalkAutoSend={props.pushToTalkAutoSend}
        settingsUpdateLabel={props.settingsUpdateLabel}
        isApplyingSettings={props.isApplyingSettings}
        isInterrupting={props.isInterrupting}
        hasQueuedSendNow={props.hasQueuedSendNow}
        isPromotingQueued={props.isPromotingQueued}
        preserveComposerFocusOnPointerDown={props.preserveComposerFocusOnPointerDown ?? false}
        onPushToTalkToggle={props.onPushToTalkToggle}
        onEmptyResumeClick={props.onEmptyResumeClick}
        onApplySettings={props.onApplySettings}
        onRevertSettings={props.onRevertSettings}
        onPromoteQueued={props.onPromoteQueued}
        onPreviousPendingQuestion={props.onPreviousPendingQuestion}
        onInterrupt={props.onInterrupt}
        onImplementPlanInNewThread={props.onImplementPlanInNewThread}
      />
    </>
  );
});

export interface ComposerFooterProps {
  isComposerCollapsedMobile: boolean;
  activePendingApproval: PendingApproval | null;
  respondingRequestIds: ApprovalRequestId[];
  onRespondToApproval: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  composerFooterLayoutMode: ComposerFooterLayoutMode;
  hasPendingComposerCard: boolean;
  pendingUserInputsCount: number;
  showMobilePendingAnswerActions: boolean;
  canOpenProviderModelPicker: boolean;
  activeThreadProviderDisplayName: string | null;
  onManageProviderAccounts?: (() => void) | undefined;
  selectedInstanceId: ProviderInstanceId;
  selectedModelForPickerWithCustomFallback: string;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey: string | null;
  providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  keybindings: ResolvedKeybindingsConfig;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  terminalOpen: boolean;
  isComposerModelPickerOpen: boolean;
  noProviderAvailable: boolean;
  selectedProviderEntry: ProviderInstanceEntry | undefined;
  modelPickerIconClassName: string | undefined;
  onModelPickerOpenChange: (open: boolean) => void;
  getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  isServerThread: boolean;
  activeThreadId: ThreadId | null;
  onOpenModelRestrictions: () => void;
  onProviderModelSelect: (instanceId: ProviderInstanceId, model: string) => void;
  onSwitchProviderAccount: RequestProviderAccountAction;
  showPlanSidebarToggle: boolean;
  interactionMode: ProviderInteractionMode;
  planSidebarLabel: string;
  planSidebarOpen: boolean;
  runtimeMode: RuntimeMode;
  showInteractionModeToggle: boolean;
  providerTraitsMenuContent: ReactNode;
  providerTraitsPicker: ReactNode;
  setInteractionMode: (mode: ProviderInteractionMode) => void;
  togglePlanSidebar: () => void;
  handleRuntimeModeChange: (mode: RuntimeMode) => void;
  activeContextWindow: ReturnType<typeof deriveLatestContextWindowSnapshot>;
  sharedBackendPickerConfig?: SharedBackendModelPickerConfig | undefined;
  sharedBackendContext?: SharedBackendContextMeterInfo | null | undefined;
  sharedBackendCompactLabel?: string | null | undefined;
  activeThreadSupportsConfigurableAutoCompaction: boolean;
  autoCompactionThresholdPercentage: UnifiedSettings["autoCompactionThresholdPercentage"];
  onAutoCompactionThresholdChange: (
    value: UnifiedSettings["autoCompactionThresholdPercentage"],
  ) => void;
  isInterruptible: boolean;
  isComposerPrimaryActionsCompact: boolean;
  idleCompactionTokens: number | null;
  idleCompactionKept: boolean;
  isMobileViewport: boolean;
  isSendBusy: boolean;
  isConnecting: boolean;
  setIdleCompactionKept: (keep: boolean) => void;
  providerStatuses: ReadonlyArray<ServerProvider>;
  activeProviderAccountSwitch: ProviderAccountSwitchState | null;
  pendingPrimaryAction: PendingPrimaryActionState | null;
  sendWhileRunning: boolean;
  showPlanFollowUpPrompt: boolean;
  currentEditorHasText: boolean;
  effectiveSendDisabledReason: string | null;
  isEnvironmentUnavailable: boolean;
  unavailableReason: ComposerSendUnavailableReason | null;
  isPreparingWorktree: boolean;
  hasCurrentSendableContent: boolean;
  canSendEmptyResume: boolean;
  pushToTalkStatus: ChatComposerProps["pushToTalkStatus"];
  pushToTalkDisabled: boolean;
  pushToTalkDisabledReason: string | null;
  pushToTalkAutoSend: boolean;
  settingsUpdateLabel: string | null;
  isApplyingSettings: boolean;
  isInterrupting: boolean;
  hasQueuedSendNow: boolean;
  isPromotingQueued: boolean;
  onPushToTalkToggle: () => void;
  onEmptyResumeClick: () => void;
  onApplySettings: () => void;
  onRevertSettings: () => void;
  onPromoteQueued: () => void;
  selectedModel: string;
  onSignInProviderAccount: (instanceId: ProviderInstanceId) => void;
  addingProviderAccount?: boolean | undefined;
  onAddProviderAccount: () => Promise<boolean>;
  onRemoveProviderAccount: (instanceId: ProviderInstanceId) => void;
  onShowProviderAccountSwitch: () => void;
  environmentId: EnvironmentId;
  onPreviousActivePendingUserInputQuestion: () => void;
  handleInterruptPrimaryAction: () => void;
  handleImplementPlanInNewThreadPrimaryAction: () => void;
}

export const ComposerFooter = memo(function ComposerFooter(props: ComposerFooterProps) {
  if (props.isComposerCollapsedMobile) {
    return null;
  }

  if (props.activePendingApproval) {
    return (
      <div className="shrink-0 rounded-b-[21px] border-t border-border/60 bg-muted/20 px-4 py-3 sm:px-5">
        <ComposerPendingApprovalActions
          requestId={props.activePendingApproval.requestId}
          isResponding={props.respondingRequestIds.includes(props.activePendingApproval.requestId)}
          onRespondToApproval={props.onRespondToApproval}
        />
      </div>
    );
  }

  return (
    <div
      data-chat-composer-footer="true"
      data-chat-composer-footer-layout={props.composerFooterLayoutMode}
      data-chat-composer-footer-compact={
        props.composerFooterLayoutMode === "overflow" ? "true" : "false"
      }
      className={cn(
        "flex min-w-0 flex-nowrap items-center justify-between gap-2 overflow-visible px-2 pb-2 sm:px-3 sm:pb-3",
        props.hasPendingComposerCard && "shrink-0",
        props.pendingUserInputsCount > 0 && "pt-2",
        props.composerFooterLayoutMode === "full" ? "gap-2 sm:gap-0" : "gap-1.5",
        props.showMobilePendingAnswerActions && "hidden sm:flex",
      )}
    >
      <div className="-m-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto p-1 max-md:mx-0 max-md:-my-1 max-md:min-h-8 max-md:gap-1 max-md:px-0 max-md:py-1 pointer-coarse:mx-0 pointer-coarse:-my-1 pointer-coarse:min-h-8 pointer-coarse:gap-1 pointer-coarse:px-0 pointer-coarse:py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {!props.canOpenProviderModelPicker ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-chat-provider-unavailable="true"
            aria-label={
              props.activeThreadProviderDisplayName
                ? `${props.activeThreadProviderDisplayName} unavailable${props.onManageProviderAccounts ? " — open provider settings" : ""}`
                : `No provider available${props.onManageProviderAccounts ? " — open provider settings" : ""}`
            }
            disabled={!props.onManageProviderAccounts}
            onClick={props.onManageProviderAccounts}
            className={cn(
              "shrink-0 gap-1.5 text-muted-foreground hover:text-foreground",
              props.composerFooterLayoutMode === "full"
                ? "px-2 sm:px-3"
                : "max-sm:h-8 max-sm:gap-1 max-sm:rounded-full max-sm:border max-sm:border-amber-500/40 max-sm:bg-amber-500/10 max-sm:px-2.5 max-sm:text-amber-800 dark:max-sm:text-amber-300 px-2",
            )}
          >
            <CircleAlertIcon className="size-3.5 shrink-0 sm:size-4" />
            <span className="truncate text-xs max-sm:text-[11px]">
              {props.composerFooterLayoutMode === "full" ? (
                props.activeThreadProviderDisplayName ? (
                  `${props.activeThreadProviderDisplayName} unavailable`
                ) : (
                  "Configure providers"
                )
              ) : (
                <>
                  <span className="sm:hidden">Setup</span>
                  <span className="hidden sm:inline">
                    {props.activeThreadProviderDisplayName
                      ? `${props.activeThreadProviderDisplayName} · Off`
                      : "Providers"}
                  </span>
                </>
              )}
            </span>
          </Button>
        ) : (
          <ProviderModelPicker
            environmentId={props.environmentId}
            compact={props.composerFooterLayoutMode !== "full"}
            iconOnly={props.composerFooterLayoutMode !== "full"}
            activeInstanceId={props.selectedInstanceId}
            model={props.selectedModelForPickerWithCustomFallback}
            lockedProvider={props.lockedProvider}
            lockedContinuationGroupKey={props.lockedContinuationGroupKey}
            instanceEntries={props.providerInstanceEntries}
            keybindings={props.keybindings}
            modelOptionsByInstance={props.modelOptionsByInstance}
            terminalOpen={props.terminalOpen}
            open={props.isComposerModelPickerOpen}
            {...(props.noProviderAvailable
              ? {
                  unavailableLabel: props.selectedProviderEntry?.displayName
                    ? `${props.selectedProviderEntry.displayName} unavailable`
                    : props.activeThreadProviderDisplayName
                      ? `${props.activeThreadProviderDisplayName} unavailable`
                      : props.selectedInstanceId !== NO_PROVIDER_MODEL_SELECTION.instanceId
                        ? `${formatProviderDisplayName(props.selectedInstanceId)} unavailable`
                        : "Provider unavailable",
                }
              : {})}
            {...(props.modelPickerIconClassName
              ? {
                  activeProviderIconClassName: props.modelPickerIconClassName,
                }
              : {})}
            onOpenChange={props.onModelPickerOpenChange}
            getModelDisabledReason={props.getModelDisabledReason}
            {...(props.isServerThread && props.activeThreadId
              ? { onManageModelRestrictions: props.onOpenModelRestrictions }
              : {})}
            onInstanceModelChange={props.onProviderModelSelect}
            onSwitchProviderAccount={props.onSwitchProviderAccount}
            {...(props.sharedBackendPickerConfig
              ? { sharedBackend: props.sharedBackendPickerConfig }
              : {})}
          />
        )}

        {props.composerFooterLayoutMode === "overflow" ? (
          <CompactComposerControlsMenu
            activePlan={props.showPlanSidebarToggle}
            interactionMode={props.interactionMode}
            planSidebarLabel={props.planSidebarLabel}
            planSidebarOpen={props.planSidebarOpen}
            runtimeMode={props.runtimeMode}
            showInteractionModeToggle={props.showInteractionModeToggle}
            traitsMenuContent={props.providerTraitsMenuContent}
            {...(props.sharedBackendCompactLabel
              ? { sharedBackendStatusLabel: props.sharedBackendCompactLabel }
              : {})}
            {...(props.sharedBackendPickerConfig?.onOpenSettings
              ? { onOpenSharedBackendSettings: props.sharedBackendPickerConfig.onOpenSettings }
              : {})}
            onInteractionModeChange={props.setInteractionMode}
            onTogglePlanSidebar={props.togglePlanSidebar}
            onRuntimeModeChange={props.handleRuntimeModeChange}
          />
        ) : (
          <>
            {props.providerTraitsPicker ? (
              <>
                <Separator
                  orientation="vertical"
                  className={cn(
                    "mx-0.5 hidden h-4 sm:block",
                    props.composerFooterLayoutMode === "icons" && "sm:hidden",
                  )}
                />
                {props.providerTraitsPicker}
              </>
            ) : null}
            <ComposerFooterModeControls
              iconOnly={props.composerFooterLayoutMode === "icons"}
              showInteractionModeToggle={props.showInteractionModeToggle}
              interactionMode={props.interactionMode}
              runtimeMode={props.runtimeMode}
              showPlanToggle={props.showPlanSidebarToggle}
              planSidebarLabel={props.planSidebarLabel}
              planSidebarOpen={props.planSidebarOpen}
              onInteractionModeChange={props.setInteractionMode}
              onRuntimeModeChange={props.handleRuntimeModeChange}
              onTogglePlanSidebar={props.togglePlanSidebar}
            />
          </>
        )}
        {props.composerFooterLayoutMode !== "full" &&
        (props.activeContextWindow || props.sharedBackendContext) ? (
          // Once the footer is too narrow for labels, the context
          // meter joins the secondary controls instead of sitting
          // between the two clusters. The right cluster cannot shrink
          // (send, mic, pending-settings actions), so a meter placed
          // there was the first thing wedged into the mode buttons in
          // a vertical split (reported 2026-09-04). Over here it
          // scrolls with its neighbours and never crowds a primary
          // action.
          <ContextWindowMeter
            align="start"
            usage={props.activeContextWindow}
            sharedBackendContext={props.sharedBackendContext}
            providerDisplayName={props.activeThreadProviderDisplayName}
            configurableAutoCompaction={props.activeThreadSupportsConfigurableAutoCompaction}
            autoCompactionThresholdPercentage={props.autoCompactionThresholdPercentage}
            onAutoCompactionThresholdChange={props.onAutoCompactionThresholdChange}
            autoCompactionDisabledReason={
              props.isInterruptible ? "Finish the active turn to change this threshold." : null
            }
          />
        ) : null}
      </div>

      {/* Right side: send / stop button */}
      <div
        data-chat-composer-actions="right"
        data-chat-composer-primary-actions-compact={
          props.isComposerPrimaryActionsCompact ? "true" : "false"
        }
        className="flex shrink-0 flex-nowrap items-center justify-end gap-1.5 sm:gap-2"
      >
        {props.idleCompactionTokens !== null && !props.isInterruptible ? (
          <IdleCompactionChip
            usedTokens={props.idleCompactionTokens}
            kept={props.idleCompactionKept}
            compact={
              props.isComposerPrimaryActionsCompact || props.composerFooterLayoutMode !== "full"
            }
            iconOnly={props.isMobileViewport}
            disabled={props.isSendBusy || props.isConnecting}
            onKeptChange={props.setIdleCompactionKept}
          />
        ) : null}
        <ComposerFooterPrimaryActions
          compact={props.isComposerPrimaryActionsCompact}
          providers={props.providerStatuses}
          activeProviderInstanceId={props.selectedInstanceId}
          activeProviderAccountSwitch={props.activeProviderAccountSwitch}
          activeContextWindow={
            props.composerFooterLayoutMode === "full" ? props.activeContextWindow : null
          }
          sharedBackendContext={
            props.composerFooterLayoutMode === "full" ? props.sharedBackendContext : null
          }
          activeThreadProviderDisplayName={props.activeThreadProviderDisplayName}
          activeThreadSupportsConfigurableAutoCompaction={
            props.activeThreadSupportsConfigurableAutoCompaction
          }
          autoCompactionThresholdPercentage={props.autoCompactionThresholdPercentage}
          onAutoCompactionThresholdChange={props.onAutoCompactionThresholdChange}
          pendingAction={props.pendingPrimaryAction}
          isRunning={props.isInterruptible}
          sendWhileRunning={props.sendWhileRunning}
          showPlanFollowUpPrompt={
            props.pendingUserInputsCount === 0 && props.showPlanFollowUpPrompt
          }
          planFollowUpRefines={props.interactionMode === "plan"}
          promptHasText={props.currentEditorHasText}
          isSendBusy={props.isSendBusy}
          sendDisabledReason={props.effectiveSendDisabledReason}
          isConnecting={props.isConnecting}
          isEnvironmentUnavailable={props.isEnvironmentUnavailable}
          unavailableReason={props.unavailableReason}
          isPreparingWorktree={props.isPreparingWorktree}
          hasSendableContent={props.hasCurrentSendableContent}
          canSendEmptyResume={props.canSendEmptyResume}
          pushToTalkStatus={props.pushToTalkStatus}
          pushToTalkDisabled={props.pushToTalkDisabled}
          pushToTalkDisabledReason={props.pushToTalkDisabledReason}
          pushToTalkAutoSend={props.pushToTalkAutoSend}
          settingsUpdateLabel={props.settingsUpdateLabel}
          isApplyingSettings={props.isApplyingSettings}
          isInterrupting={props.isInterrupting}
          hasQueuedSendNow={props.hasQueuedSendNow}
          isPromotingQueued={props.isPromotingQueued}
          preserveComposerFocusOnPointerDown={props.isMobileViewport}
          onPushToTalkToggle={props.onPushToTalkToggle}
          onEmptyResumeClick={props.onEmptyResumeClick}
          onApplySettings={props.onApplySettings}
          onRevertSettings={props.onRevertSettings}
          onPromoteQueued={props.onPromoteQueued}
          onSwitchProviderAccount={props.onSwitchProviderAccount}
          activeModel={props.selectedModel}
          onUseProviderAccount={props.onProviderModelSelect}
          onSignInProviderAccount={props.onSignInProviderAccount}
          addingProviderAccount={props.addingProviderAccount}
          onAddProviderAccount={props.onAddProviderAccount}
          onRemoveProviderAccount={props.onRemoveProviderAccount}
          onManageProviderAccounts={props.onManageProviderAccounts}
          onShowProviderAccountSwitch={props.onShowProviderAccountSwitch}
          environmentId={props.environmentId}
          onPreviousPendingQuestion={props.onPreviousActivePendingUserInputQuestion}
          onInterrupt={props.handleInterruptPrimaryAction}
          onImplementPlanInNewThread={props.handleImplementPlanInNewThreadPrimaryAction}
        />
      </div>
    </div>
  );
});

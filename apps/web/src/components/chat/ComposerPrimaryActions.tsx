import type { ContextMenuItem } from "@t3tools/contracts";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEventHandler,
  type PointerEventHandler,
} from "react";
import {
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  MicIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { isElectron } from "../../env";
import { shouldOfferAppVoiceCapture } from "./appVoiceCaptureAvailability";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface PendingActionState {
  questionIndex: number;
  isLastQuestion: boolean;
  canAdvance: boolean;
  isResponding: boolean;
  isComplete: boolean;
  submitLabel?: string;
}

export function LockedComposerSend({ message }: { message: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label="Send message"
            aria-disabled="true"
            className="flex size-8 shrink-0 cursor-not-allowed items-center justify-center rounded-[9px] border border-input bg-muted text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
          />
        }
      >
        <ArrowUpIcon aria-hidden="true" className="size-4" />
      </TooltipTrigger>
      <TooltipPopup side="top">{message}</TooltipPopup>
    </Tooltip>
  );
}

export type ComposerSendUnavailableReason =
  | "environment-disconnected"
  | "no-provider"
  | "project-required";

export function formatSendUnavailableLabel(
  reason: ComposerSendUnavailableReason | null | undefined,
  isEnvironmentUnavailable: boolean,
): string | null {
  if (reason === "no-provider") return "No provider available";
  if (reason === "project-required") return "Select a project";
  if (reason === "environment-disconnected" || isEnvironmentUnavailable) {
    return "Environment disconnected";
  }
  return null;
}

interface ComposerPrimaryActionsProps {
  compact: boolean;
  pendingAction: PendingActionState | null;
  isRunning: boolean;
  sendWhileRunning?: boolean;
  showPlanFollowUpPrompt: boolean;
  /**
   * With a plan waiting, whether a typed message refines it (Plan mode) or is
   * goes with implementing it (Build or Agent).
   */
  planFollowUpRefines?: boolean;
  promptHasText: boolean;
  isSendBusy: boolean;
  lockMessage?: string | null;
  sendDisabledReason: string | null;
  isConnecting: boolean;
  isEnvironmentUnavailable: boolean;
  unavailableReason?: ComposerSendUnavailableReason | null;
  isPreparingWorktree: boolean;
  hasSendableContent: boolean;
  /**
   * When true and the composer is empty, the Send button stays enabled and
   * clicking it dispatches the default resume prompt (which collapses into the
   * Resume chip in the timeline).
   */
  canSendEmptyResume?: boolean;
  pushToTalkStatus?: "recording" | "loading" | "transcribing" | "refining" | null;
  pushToTalkDisabled?: boolean;
  pushToTalkDisabledReason?: string | null;
  pushToTalkAutoSend?: boolean;
  settingsUpdateLabel?: string | null;
  isApplyingSettings?: boolean;
  isInterrupting?: boolean;
  hasQueuedSendNow?: boolean;
  isPromotingQueued?: boolean;
  preserveComposerFocusOnPointerDown?: boolean;
  /** A tap on the microphone: starts a voice note, or ends the one being recorded. */
  onPushToTalkToggle?: () => void;
  onEmptyResumeClick?: () => void;
  onApplySettings?: () => void;
  onRevertSettings?: () => void;
  onPromoteQueued?: () => void;
  onPreviousPendingQuestion: () => void;
  onInterrupt: () => void;
  onImplementPlanInNewThread: () => void;
}

export const formatPendingPrimaryActionLabel = (input: {
  compact: boolean;
  isLastQuestion: boolean;
  isResponding: boolean;
  questionIndex: number;
  submitLabel?: string;
}) => {
  if (input.isResponding) {
    return "Submitting...";
  }
  if (input.compact) {
    return input.isLastQuestion ? "Submit" : "Next";
  }
  if (!input.isLastQuestion) {
    return "Next question";
  }
  if (input.submitLabel) {
    return input.submitLabel;
  }
  return input.questionIndex > 0 ? "Submit answers" : "Submit answer";
};

export const formatPushToTalkActionLabel = (
  status: "recording" | "loading" | "transcribing" | "refining" | null,
  platform: string | undefined,
  disabledReason?: string | null,
  _autoSend = false,
): string => {
  const shortcut = platform?.toLowerCase().includes("mac") === true ? "Cmd+D" : "Ctrl+D";
  switch (status) {
    case "recording":
      return `Tap to stop and attach the voice note (${shortcut})`;
    case "loading":
      return `Loading local transcription model (${shortcut})`;
    case "transcribing":
      return `Transcribing voice message (${shortcut})`;
    case "refining":
      return `Refining voice transcription (${shortcut})`;
    default:
      if (disabledReason) {
        return `${disabledReason} (${shortcut})`;
      }
      return `Tap to record a voice note (${shortcut})`;
  }
};

type SettingsUpdateContextMenuAction = "revert";

export const SETTINGS_UPDATE_CONTEXT_MENU_ITEMS = [
  { id: "revert", label: "Reset to defaults" },
] as const satisfies readonly ContextMenuItem<SettingsUpdateContextMenuAction>[];

export async function showSettingsUpdateContextMenu(input: {
  readonly position: { readonly x: number; readonly y: number };
  readonly showContextMenu: (
    items: readonly ContextMenuItem<SettingsUpdateContextMenuAction>[],
    position: { readonly x: number; readonly y: number },
  ) => Promise<SettingsUpdateContextMenuAction | null>;
  readonly onRevert: () => void;
}): Promise<void> {
  const action = await input.showContextMenu(SETTINGS_UPDATE_CONTEXT_MENU_ITEMS, input.position);
  if (action === "revert") input.onRevert();
}

const preventPointerFocus: PointerEventHandler<HTMLElement> = (event) => {
  event.preventDefault();
};

const noop = () => undefined;

export const ComposerPrimaryActions = memo(function ComposerPrimaryActions({
  compact,
  pendingAction,
  isRunning,
  sendWhileRunning = false,
  showPlanFollowUpPrompt,
  planFollowUpRefines = true,
  promptHasText,
  isSendBusy,
  lockMessage,
  sendDisabledReason,
  isConnecting,
  isEnvironmentUnavailable,
  unavailableReason = null,
  isPreparingWorktree,
  hasSendableContent,
  canSendEmptyResume = false,
  pushToTalkStatus = null,
  pushToTalkDisabled = true,
  pushToTalkDisabledReason = null,
  pushToTalkAutoSend = false,
  settingsUpdateLabel = null,
  isApplyingSettings = false,
  isInterrupting = false,
  hasQueuedSendNow: _hasQueuedSendNow = false,
  isPromotingQueued: _isPromotingQueued = false,
  preserveComposerFocusOnPointerDown = false,
  onPushToTalkToggle = noop,
  onEmptyResumeClick,
  onApplySettings = noop,
  onRevertSettings = noop,
  onPromoteQueued: _onPromoteQueued = noop,
  onPreviousPendingQuestion,
  onInterrupt,
  onImplementPlanInNewThread,
}: ComposerPrimaryActionsProps) {
  const pointerFocusProps = preserveComposerFocusOnPointerDown
    ? { onPointerDown: preventPointerFocus }
    : undefined;
  const hasCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const showAppMicrophone = shouldOfferAppVoiceCapture({
    isDesktopElectron: isElectron,
    hasCoarsePointer,
    // Phones record the attachment locally; transcription runs on the connected host.
    hasAudioCapture:
      typeof MediaRecorder !== "undefined" &&
      typeof navigator !== "undefined" &&
      typeof navigator.mediaDevices?.getUserMedia === "function",
  });
  const isSendDisabled = sendDisabledReason !== null;
  const pushToTalkActive = pushToTalkStatus === "recording";
  const microphoneDisabled = pushToTalkDisabled && !pushToTalkActive;
  const pushToTalkLabel = formatPushToTalkActionLabel(
    pushToTalkStatus,
    typeof navigator === "undefined" ? undefined : navigator.platform,
    microphoneDisabled ? pushToTalkDisabledReason : null,
    pushToTalkAutoSend,
  );
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const settingsHoldRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    pointerId: number;
    x: number;
    y: number;
  } | null>(null);
  const settingsTouchRef = useRef(false);
  const settingsHoldConsumedRef = useRef(false);
  const [settingsResetOpen, setSettingsResetOpen] = useState(false);
  const settingsDisabled =
    isApplyingSettings ||
    isSendBusy ||
    isConnecting ||
    isEnvironmentUnavailable ||
    isPreparingWorktree;
  const cancelSettingsHold = useCallback(() => {
    if (settingsHoldRef.current) clearTimeout(settingsHoldRef.current.timer);
    settingsHoldRef.current = null;
  }, []);
  useEffect(() => {
    setSettingsResetOpen(false);
    return cancelSettingsHold;
  }, [cancelSettingsHold, settingsUpdateLabel, settingsDisabled, pendingAction]);
  const startSettingsHold: PointerEventHandler<HTMLButtonElement> = (event) => {
    cancelSettingsHold();
    settingsHoldConsumedRef.current = false;
    settingsTouchRef.current = event.pointerType === "touch" || event.pointerType === "pen";
    if (preserveComposerFocusOnPointerDown) event.preventDefault();
    if (settingsDisabled || event.button !== 0 || !settingsTouchRef.current) return;
    settingsHoldRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      timer: setTimeout(() => {
        settingsHoldConsumedRef.current = true;
        setSettingsResetOpen(true);
      }, 450),
    };
  };
  const moveSettingsHold: PointerEventHandler<HTMLButtonElement> = (event) => {
    const hold = settingsHoldRef.current;
    if (
      hold &&
      (event.pointerId !== hold.pointerId ||
        Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > 10)
    ) {
      cancelSettingsHold();
    }
  };
  // One tap starts a voice note and the next ends it. Pointer down keeps focus
  // where it was, so the keyboard on a phone stays put while recording.
  const keepFocusOnMicrophone: PointerEventHandler<HTMLButtonElement> = (event) => {
    if (event.button === 0) event.preventDefault();
  };
  const togglePushToTalk = () => {
    if (microphoneDisabled) return;
    onPushToTalkToggle();
  };
  const showSettingsContextMenu: MouseEventHandler<HTMLButtonElement> = (event) => {
    event.preventDefault();
    event.stopPropagation();
    cancelSettingsHold();
    if (settingsTouchRef.current) {
      settingsHoldConsumedRef.current = true;
      setSettingsResetOpen(true);
      return;
    }
    const api = readLocalApi();
    if (!api) return;
    void showSettingsUpdateContextMenu({
      position: { x: event.clientX, y: event.clientY },
      showContextMenu: api.contextMenu.show,
      onRevert: onRevertSettings,
    });
  };
  const microphoneAction = showAppMicrophone ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={cn(
              "relative flex h-8 w-8 touch-none select-none items-center justify-center rounded-full border border-zinc-500 text-foreground/80 transition-colors duration-150 [-webkit-touch-callout:none] [-webkit-user-select:none] pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background enabled:cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-30",
              pushToTalkActive
                ? "border-destructive/70 bg-destructive/15 text-destructive"
                : "bg-surface-row hover:bg-surface-hover hover:text-foreground",
            )}
            aria-disabled={microphoneDisabled}
            aria-label={pushToTalkLabel}
            aria-pressed={pushToTalkActive}
            title={pushToTalkLabel}
            onPointerDown={keepFocusOnMicrophone}
            onClick={togglePushToTalk}
            onContextMenu={(event) => event.preventDefault()}
          />
        }
      >
        {pushToTalkStatus === "loading" ||
        pushToTalkStatus === "transcribing" ||
        pushToTalkStatus === "refining" ? (
          <Spinner className="size-3.5" aria-hidden="true" />
        ) : (
          <MicIcon
            className={cn("size-4", pushToTalkActive && "animate-pulse")}
            aria-hidden="true"
          />
        )}
      </TooltipTrigger>
      <TooltipPopup side="top">{pushToTalkLabel}</TooltipPopup>
    </Tooltip>
  ) : null;
  const settingsUpdateAction = settingsUpdateLabel ? (
    <Popover
      open={settingsResetOpen && !settingsDisabled}
      onOpenChange={(open, details) => {
        // The release click belongs to the hold, not to a new outside tap.
        if (
          !open &&
          details.reason === "outside-press" &&
          settingsHoldConsumedRef.current &&
          details.event.target instanceof Node &&
          settingsButtonRef.current?.contains(details.event.target)
        ) {
          details.cancel();
          return;
        }
        setSettingsResetOpen(open);
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              ref={settingsButtonRef}
              type="button"
              size="sm"
              variant="outline"
              className={cn(
                "h-8 shrink-0 touch-manipulation select-none rounded-full [-webkit-touch-callout:none]",
                compact ? "w-8 px-0" : "px-3",
              )}
              disabled={settingsDisabled}
              onPointerDown={startSettingsHold}
              onPointerMove={moveSettingsHold}
              onPointerUp={cancelSettingsHold}
              onPointerCancel={cancelSettingsHold}
              onPointerLeave={cancelSettingsHold}
              onClick={(event) => {
                if (settingsHoldConsumedRef.current) {
                  event.preventDefault();
                  event.stopPropagation();
                  return;
                }
                onApplySettings();
              }}
              onKeyDown={() => {
                settingsTouchRef.current = false;
                settingsHoldConsumedRef.current = false;
              }}
              onContextMenu={showSettingsContextMenu}
              aria-haspopup="dialog"
              aria-expanded={settingsResetOpen && !settingsDisabled}
              aria-label={`Apply conversation changes: ${settingsUpdateLabel}`}
            />
          }
        >
          {isApplyingSettings ? (
            <Spinner className="size-3.5" aria-hidden="true" />
          ) : (
            <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          )}
          <span className={compact ? "sr-only" : undefined}>
            {isApplyingSettings ? "Applying…" : "Apply changes"}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {settingsUpdateLabel}. Hold or right-click to reset changes.
        </TooltipPopup>
      </Tooltip>
      <PopoverPopup
        anchor={settingsButtonRef}
        side="top"
        align="end"
        initialFocus={false}
        aria-label="Reset conversation changes"
        viewportClassName="p-1"
      >
        <Button
          type="button"
          variant="ghost"
          className="min-h-9 w-full justify-start"
          onClick={() => {
            setSettingsResetOpen(false);
            onRevertSettings();
          }}
        >
          Reset to defaults
        </Button>
      </PopoverPopup>
    </Popover>
  ) : null;

  if (pendingAction) {
    return (
      <div className={cn("flex items-center justify-end", compact ? "gap-1.5" : "gap-2")}>
        {microphoneAction}
        {pendingAction.questionIndex > 0 ? (
          compact ? (
            <Button
              size="icon-sm"
              variant="outline"
              className="rounded-full"
              {...pointerFocusProps}
              onClick={onPreviousPendingQuestion}
              disabled={pendingAction.isResponding}
              aria-label="Previous question"
            >
              <ChevronLeftIcon className="size-3.5" />
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="rounded-full"
              {...pointerFocusProps}
              onClick={onPreviousPendingQuestion}
              disabled={pendingAction.isResponding}
            >
              Previous
            </Button>
          )
        ) : null}
        <Button
          type="submit"
          size="sm"
          className={cn("rounded-full", compact ? "px-3" : "px-4")}
          {...pointerFocusProps}
          disabled={
            isEnvironmentUnavailable ||
            pushToTalkStatus !== null ||
            pendingAction.isResponding ||
            (pendingAction.isLastQuestion ? !pendingAction.isComplete : !pendingAction.canAdvance)
          }
        >
          {formatPendingPrimaryActionLabel({
            compact,
            isLastQuestion: pendingAction.isLastQuestion,
            isResponding: pendingAction.isResponding,
            questionIndex: pendingAction.questionIndex,
            ...(pendingAction.submitLabel ? { submitLabel: pendingAction.submitLabel } : {}),
          })}
        </Button>
      </div>
    );
  }

  if (lockMessage && !isRunning) return <LockedComposerSend message={lockMessage} />;
  if (isRunning && !sendWhileRunning) {
    return (
      <div className="flex items-center justify-end gap-1.5">
        {settingsUpdateAction}
        {lockMessage ? <LockedComposerSend message={lockMessage} /> : microphoneAction}
        <button
          type="button"
          className="relative flex size-8 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white shadow-destructive/24 inset-shadow-[0_1px_--theme(--color-white/16%)] transition-[background-color,transform,box-shadow] duration-150 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-9 hover:bg-destructive hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background active:inset-shadow-[0_1px_--theme(--color-black/8%)] active:shadow-none"
          {...pointerFocusProps}
          onClick={onInterrupt}
          disabled={isInterrupting}
          aria-label={isInterrupting ? "Stopping generation" : "Stop generation"}
        >
          {isInterrupting ? (
            <Spinner className="size-3.5" aria-hidden="true" />
          ) : (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
              <rect x="2" y="2" width="8" height="8" rx="1.5" />
            </svg>
          )}
        </button>
      </div>
    );
  }

  if (showPlanFollowUpPrompt) {
    // Anything to send (text, an image, a context) is a message, not "implement".
    if (promptHasText || hasSendableContent) {
      return (
        <div className="flex items-center justify-end gap-1.5">
          {microphoneAction}
          <Button
            type="submit"
            size="sm"
            className={cn("rounded-full", compact ? "h-8 px-3" : "h-8 px-3.5")}
            {...pointerFocusProps}
            disabled={
              isSendBusy ||
              isSendDisabled ||
              isConnecting ||
              isEnvironmentUnavailable ||
              pushToTalkStatus !== null
            }
          >
            {isConnecting || isSendBusy ? "Sending..." : planFollowUpRefines ? "Refine" : "Send"}
          </Button>
        </div>
      );
    }

    return (
      <div className="flex items-center justify-end gap-1.5">
        {microphoneAction}
        <div data-chat-composer-implement-actions="true" className="flex items-center justify-end">
          <Button
            type="submit"
            size="sm"
            className="h-8 rounded-l-full rounded-r-none px-3.5"
            {...pointerFocusProps}
            disabled={
              isSendBusy ||
              isSendDisabled ||
              isConnecting ||
              isEnvironmentUnavailable ||
              pushToTalkStatus !== null
            }
          >
            {isConnecting || isSendBusy ? "Sending..." : "Implement"}
          </Button>
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="sm"
                  variant="default"
                  className="h-8 rounded-l-none rounded-r-full border-l-white/12 px-2"
                  aria-label="Implementation actions"
                  {...pointerFocusProps}
                  disabled={
                    isSendBusy || isSendDisabled || isConnecting || isEnvironmentUnavailable
                  }
                />
              }
            >
              <ChevronDownIcon className="size-3.5" />
            </MenuTrigger>
            <MenuPopup align="end" side="top">
              <MenuItem
                disabled={isSendBusy || isSendDisabled || isConnecting || isEnvironmentUnavailable}
                onClick={() => void onImplementPlanInNewThread()}
              >
                Implement in a new thread
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </div>
    );
  }

  const isEmptyResumeAction = !hasSendableContent && canSendEmptyResume;
  const unavailableLabel = formatSendUnavailableLabel(unavailableReason, isEnvironmentUnavailable);
  const isSendVisuallyUnavailable = unavailableLabel !== null;
  const emptyResumeTooltip =
    isEmptyResumeAction &&
    !isSendVisuallyUnavailable &&
    !sendDisabledReason &&
    pushToTalkStatus === null &&
    !isConnecting &&
    !isPreparingWorktree &&
    !isSendBusy
      ? "Resume conversation"
      : undefined;

  return (
    <div className="flex items-center justify-end gap-1.5">
      {settingsUpdateAction}
      {microphoneAction}

      <button
        type={isEmptyResumeAction && onEmptyResumeClick ? "button" : "submit"}
        onClick={isEmptyResumeAction && onEmptyResumeClick ? onEmptyResumeClick : undefined}
        className={cn(
          // The one gold square in the composer: every other control is a
          // circle, so the send button reads as the primary action on shape
          // alone, before colour. Flat, no scale or inset shine.
          // When sending cannot succeed (no provider, no project, or
          // disconnected), mute the button visually instead of advertising a
          // glowing active CTA, while keeping it clickable to explain why.
          "relative isolate flex h-8 w-8 items-center justify-center rounded-[9px] transition-[background-color,box-shadow,color] duration-200 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none",
          isSendVisuallyUnavailable
            ? "cursor-not-allowed border border-input bg-muted/90 text-muted-foreground hover:bg-muted disabled:opacity-60"
            : "bg-gold-500 text-(--gold-500-foreground) enabled:cursor-pointer enabled:shadow-[0_0_0_1px_color-mix(in_srgb,var(--gold-500)_35%,transparent),0_0_18px_-2px_color-mix(in_srgb,var(--gold-500)_60%,transparent)] enabled:hover:bg-gold-400 enabled:hover:shadow-[0_0_0_1px_color-mix(in_srgb,var(--gold-500)_50%,transparent),0_0_24px_-2px_color-mix(in_srgb,var(--gold-500)_80%,transparent)] disabled:text-(--gold-500-foreground)/45",
        )}
        {...pointerFocusProps}
        // Reconnecting and disconnected deliberately do NOT disable this. A
        // disabled button swallows the click outright, so pressing send while
        // the socket was down did nothing at all and gave no reason — reported
        // from mobile Safari as needing a force-quit to escape. Left enabled,
        // the press reaches onSend, which says why it could not go. What stays
        // disabled is only what the button itself already explains: a send in
        // flight, an empty composer on a thread with nothing to resume, or a
        // recording in progress.
        disabled={
          isSendBusy ||
          isSendDisabled ||
          pushToTalkStatus !== null ||
          (!hasSendableContent && !canSendEmptyResume)
        }
        aria-disabled={isSendVisuallyUnavailable ? true : undefined}
        title={unavailableLabel ?? sendDisabledReason ?? emptyResumeTooltip}
        aria-label={
          unavailableLabel
            ? unavailableLabel
            : sendDisabledReason
              ? sendDisabledReason
              : pushToTalkStatus !== null
                ? pushToTalkLabel
                : isConnecting
                  ? "Connecting"
                  : isPreparingWorktree
                    ? "Preparing worktree"
                    : isSendBusy
                      ? "Sending"
                      : isEmptyResumeAction
                        ? "Resume conversation"
                        : "Send message"
        }
      >
        {isConnecting || isSendBusy ? (
          <Spinner className="size-3.5" aria-hidden="true" />
        ) : (
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
            <path
              d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </button>
    </div>
  );
});

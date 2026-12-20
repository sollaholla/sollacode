import type {
  ApprovalRequestId,
  EnvironmentId,
  PreviewAnnotationPayload,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ScopedThreadRef,
  ServerProvider,
} from "@t3tools/contracts";
import { isActionApprovalQuestion } from "@t3tools/shared/actionApproval";
import { isCredentialRequestQuestion } from "@t3tools/shared/credentialRequest";
import { isResponseApprovalQuestion } from "@t3tools/shared/responseApprovalPrompt";
import { CircleAlertIcon, ImageIcon, ScissorsIcon, XIcon } from "lucide-react";
import { memo, type ReactNode, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "~/lib/utils";
import type { ComposerTrigger } from "../../../composer-logic";
import type { ComposerImageAttachment } from "../../../composerDraftStore";
import type { ElementContextDraft } from "../../../lib/elementContext";
import type { TerminalContextDraft } from "../../../lib/terminalContext";
import type { PendingUserInputDraftAnswer } from "../../../pendingUserInput";
import type { PromptStashEntry } from "../../../promptStashStore";
import { proposedPlanTitle } from "../../../proposedPlan";
import type { ReviewCommentContext } from "../../../reviewCommentContext";
import type { PendingApproval, PendingUserInput } from "../../../session-logic";
import type { Thread } from "../../../types";
import {
  ComposerFollowUpSuggestion,
  ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptPasteEvent,
} from "../../ComposerPromptEditor";
import { Button } from "../../ui/button";
import { Spinner } from "../../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { type ComposerCommandItem, ComposerCommandMenu } from "../ComposerCommandMenu";
import { ComposerEmojiPicker } from "../ComposerEmojiPicker";
import { ComposerPendingApprovalActions } from "../ComposerPendingApprovalActions";
import { ComposerPendingApprovalPanel } from "../ComposerPendingApprovalPanel";
import { ComposerPendingElementContexts } from "../ComposerPendingElementContexts";
import { ComposerPendingReviewComments } from "../ComposerPendingReviewComments";
import { ComposerPendingUserInputPanel } from "../ComposerPendingUserInputPanel";
import { ComposerPlanFollowUpBanner } from "../ComposerPlanFollowUpBanner";
import { ComposerPreviewAnnotationCards } from "../ComposerPreviewAnnotationCards";
import {
  LockedComposerSend,
  ComposerPrimaryActions,
  type ComposerSendUnavailableReason,
} from "../ComposerPrimaryActions";
import { ComposerStashRecovery } from "../ComposerStashRecovery";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "../ExpandedImagePreview";
import { VoiceNoteChip } from "../VoiceNoteChip";
import { type ComposerMenuPosition, observeComposerMenuPosition } from "../composerMenuPosition";
import {
  type ChatComposerProps,
  EMPTY_PROVIDER_SLASH_COMMANDS,
  type PendingImageDrop,
  type PendingPrimaryActionState,
} from "./composerTypes";

function ComposerCommandMenuLayer(props: { anchor: HTMLElement | null; children: ReactNode }) {
  const [position, setPosition] = useState<ComposerMenuPosition | null>(null);

  useLayoutEffect(() => {
    const anchor = props.anchor;
    if (!anchor) {
      setPosition(null);
      return;
    }

    return observeComposerMenuPosition(anchor, setPosition);
  }, [props.anchor]);

  if (!position) return null;

  return createPortal(
    <div
      className="pointer-events-auto fixed z-[70]"
      style={{
        bottom: position.bottom,
        left: position.left,
        maxHeight: position.maxHeight,
        width: position.width,
      }}
    >
      {props.children}
    </div>,
    document.body,
  );
}

export interface ComposerHeaderPanelsProps {
  hasPendingComposerCard: boolean;
  isComposerCollapsedMobile: boolean;
  activePendingApproval: PendingApproval | null;
  pendingApprovals: PendingApproval[];
  pendingUserInputs: PendingUserInput[];
  respondingUserInputRequestIds: ApprovalRequestId[];
  activePendingDraftAnswers: Record<string, PendingUserInputDraftAnswer>;
  activePendingQuestionIndex: number;
  onSelectActivePendingUserInputOption: (questionId: string, optionLabel: string) => void;
  onAdvanceActivePendingUserInput: () => void;
  askFewerQuestionsAvailable: boolean;
  environmentId: EnvironmentId;
  onRespondToActivePendingUserInput: (
    requestId: ApprovalRequestId,
    answers: Record<string, string>,
  ) => void;
  showMobilePendingAnswerActions: boolean;
  routeKind: "server" | "draft";
  routeThreadRef: ScopedThreadRef;
  showPlanFollowUpPrompt: boolean;
  activeProposedPlan: Thread["proposedPlans"][number] | null;
  planSidebarOpen: boolean;
  togglePlanSidebar: () => void;
}

export const ComposerHeaderPanels = memo(function ComposerHeaderPanels(
  props: ComposerHeaderPanelsProps,
) {
  return (
    <>
      {props.hasPendingComposerCard ? (
        <p className="px-3 pt-2 text-xs text-muted-foreground">
          Text-only request. You can attach images in chat after answering.
        </p>
      ) : null}
      {!props.isComposerCollapsedMobile &&
        (props.activePendingApproval ? (
          <div
            data-chat-composer-scroll-container="true"
            className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-y-contain rounded-t-[19px] bg-muted/15"
          >
            <ComposerPendingApprovalPanel
              approval={props.activePendingApproval}
              pendingCount={props.pendingApprovals.length}
            />
          </div>
        ) : props.pendingUserInputs.length > 0 ? (
          <div
            data-chat-composer-scroll-container="true"
            data-chat-pending-question-body="true"
            className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-y-contain rounded-t-[19px] border-b border-border bg-muted/20"
          >
            <ComposerPendingUserInputPanel
              pendingUserInputs={props.pendingUserInputs}
              respondingRequestIds={props.respondingUserInputRequestIds}
              answers={props.activePendingDraftAnswers}
              questionIndex={props.activePendingQuestionIndex}
              onToggleOption={props.onSelectActivePendingUserInputOption}
              onAdvance={props.onAdvanceActivePendingUserInput}
              askFewerQuestionsAvailable={props.askFewerQuestionsAvailable}
              environmentId={props.environmentId}
              onRespond={props.onRespondToActivePendingUserInput}
              scrollContextWithCard={props.showMobilePendingAnswerActions}
              threadId={props.routeKind === "server" ? props.routeThreadRef.threadId : null}
            />
          </div>
        ) : props.showPlanFollowUpPrompt && props.activeProposedPlan ? (
          <div className="rounded-t-[19px] border-b border-border bg-muted/20">
            <ComposerPlanFollowUpBanner
              key={props.activeProposedPlan.id}
              planTitle={proposedPlanTitle(props.activeProposedPlan.planMarkdown) ?? null}
              onOpenPlan={props.planSidebarOpen ? undefined : props.togglePlanSidebar}
              closeTarget={
                props.routeKind === "server"
                  ? { threadRef: props.routeThreadRef, planId: props.activeProposedPlan.id }
                  : undefined
              }
            />
          </div>
        ) : null)}
    </>
  );
});

export interface ComposerCollapsedMobileViewProps {
  isComposerCollapsedMobile: boolean;
  showCollapsedMobilePromptRow: boolean;
  activePendingApproval: PendingApproval | null;
  pendingApprovals: PendingApproval[];
  respondingRequestIds: ApprovalRequestId[];
  onRespondToApproval: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  pendingUserInputs: PendingUserInput[];
  respondingUserInputRequestIds: ApprovalRequestId[];
  activePendingDraftAnswers: Record<string, PendingUserInputDraftAnswer>;
  activePendingQuestionIndex: number;
  onSelectActivePendingUserInputOption: (questionId: string, optionLabel: string) => void;
  onAdvanceActivePendingUserInput: () => void;
  askFewerQuestionsAvailable: boolean;
  environmentId: EnvironmentId;
  onRespondToActivePendingUserInput: (
    requestId: ApprovalRequestId,
    answers: Record<string, string>,
  ) => void;
  routeKind: "server" | "draft";
  routeThreadRef: ScopedThreadRef;
  activePendingProgress: ChatComposerProps["activePendingProgress"];
  expandMobileComposer: () => void;
  pendingPrimaryAction: PendingPrimaryActionState | null;
  isSendBusy: boolean;
  lockMessage?: string | null;
  effectiveSendDisabledReason: string | null;
  isConnecting: boolean;
  isEnvironmentUnavailable: boolean;
  unavailableReason: ComposerSendUnavailableReason | null;
  pushToTalkStatus: ChatComposerProps["pushToTalkStatus"];
  onPreviousActivePendingUserInputQuestion: () => void;
  handleInterruptPrimaryAction: () => void;
  handleImplementPlanInNewThreadPrimaryAction: () => void;
  prompt: string;
  noProviderAvailable: boolean;
  canOpenProviderModelPicker: boolean;
  collapsedComposerShowsStop: boolean;
  collapsedComposerPrimaryActionDisabled: boolean;
  collapsedComposerPrimaryActionLabel: string;
  isInterrupting: boolean;
  hasCurrentSendableContent: boolean;
  canSendEmptyResume: boolean;
  submitComposer: (
    event?: { preventDefault: () => void },
    sendOptions?: { readonly allowEmptyResume?: boolean },
  ) => void;
}

export const ComposerCollapsedMobileView = memo(function ComposerCollapsedMobileView(
  props: ComposerCollapsedMobileViewProps,
) {
  return (
    <>
      {props.isComposerCollapsedMobile && props.activePendingApproval ? (
        <div
          className="flex min-h-0 flex-1 flex-col rounded-[21px] bg-muted/15"
          data-chat-composer-collapsed-controls="true"
        >
          <div
            data-chat-composer-scroll-container="true"
            className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-y-contain"
          >
            <ComposerPendingApprovalPanel
              approval={props.activePendingApproval}
              pendingCount={props.pendingApprovals.length}
            />
          </div>
          <div className="shrink-0 rounded-b-[21px] border-t border-border/60 bg-muted/20 px-4 py-3 sm:px-5">
            <ComposerPendingApprovalActions
              requestId={props.activePendingApproval.requestId}
              isResponding={props.respondingRequestIds.includes(
                props.activePendingApproval.requestId,
              )}
              onRespondToApproval={props.onRespondToApproval}
            />
          </div>
        </div>
      ) : props.isComposerCollapsedMobile && props.pendingUserInputs.length > 0 ? (
        <div
          className="flex min-h-0 flex-1 flex-col rounded-t-[19px] border-b border-border bg-muted/20"
          data-chat-composer-collapsed-controls="true"
        >
          <div
            data-chat-composer-scroll-container="true"
            className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-y-contain"
          >
            <ComposerPendingUserInputPanel
              pendingUserInputs={props.pendingUserInputs}
              respondingRequestIds={props.respondingUserInputRequestIds}
              answers={props.activePendingDraftAnswers}
              questionIndex={props.activePendingQuestionIndex}
              onToggleOption={props.onSelectActivePendingUserInputOption}
              onAdvance={props.onAdvanceActivePendingUserInput}
              askFewerQuestionsAvailable={props.askFewerQuestionsAvailable}
              environmentId={props.environmentId}
              onRespond={props.onRespondToActivePendingUserInput}
              scrollContextWithCard
              threadId={props.routeKind === "server" ? props.routeThreadRef.threadId : null}
            />
          </div>
          <div className="shrink-0 px-3 pb-3 sm:px-4">
            <div
              data-chat-composer-mobile-pending-compact="true"
              className={cn(
                "flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background/55 p-1.5 pl-3 transition-colors hover:bg-background/80",
                !props.activePendingProgress?.activeQuestion?.multiSelect && "p-0",
              )}
            >
              <button
                type="button"
                className={cn(
                  "min-w-0 flex-1 truncate bg-transparent py-1.5 text-left text-sm",
                  props.activePendingProgress?.customAnswer
                    ? "text-foreground"
                    : "text-muted-foreground",
                  !props.activePendingProgress?.activeQuestion?.multiSelect && "px-3 py-2",
                )}
                onPointerDown={(event) => event.preventDefault()}
                onClick={props.expandMobileComposer}
                aria-label="Write custom answer"
              >
                {props.activePendingProgress?.customAnswer || "Write custom answer"}
              </button>
              {props.activePendingProgress?.activeQuestion?.multiSelect ? (
                <ComposerPrimaryActions
                  compact
                  pendingAction={props.pendingPrimaryAction}
                  isRunning={false}
                  showPlanFollowUpPrompt={false}
                  promptHasText={false}
                  isSendBusy={props.isSendBusy}
                  sendDisabledReason={props.effectiveSendDisabledReason}
                  isConnecting={props.isConnecting}
                  isEnvironmentUnavailable={props.isEnvironmentUnavailable}
                  unavailableReason={props.unavailableReason}
                  isPreparingWorktree={false}
                  hasSendableContent={false}
                  pushToTalkStatus={props.pushToTalkStatus}
                  preserveComposerFocusOnPointerDown
                  onPreviousPendingQuestion={props.onPreviousActivePendingUserInputQuestion}
                  onInterrupt={props.handleInterruptPrimaryAction}
                  onImplementPlanInNewThread={props.handleImplementPlanInNewThreadPrimaryAction}
                />
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {props.showCollapsedMobilePromptRow ? (
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <button
            type="button"
            className={cn(
              "min-w-0 flex-1 truncate bg-transparent p-0 text-left text-[14px] focus:outline-none",
              (
                props.activePendingProgress
                  ? props.activePendingProgress.customAnswer
                  : props.prompt.trim()
              )
                ? "text-foreground"
                : "text-muted-foreground/35",
            )}
            onPointerDown={(event) => event.preventDefault()}
            onClick={props.expandMobileComposer}
            aria-label="Expand composer"
          >
            {props.activePendingProgress
              ? props.activePendingProgress.customAnswer ||
                "Type your own answer, or leave this blank to use the selected option"
              : props.prompt.trim() ||
                (props.noProviderAvailable
                  ? props.canOpenProviderModelPicker
                    ? "Selected provider unavailable — choose another"
                    : "Selected provider unavailable on this environment"
                  : "Ask anything...")}
          </button>

          {props.lockMessage ? <LockedComposerSend message={props.lockMessage} /> : null}
          {!props.lockMessage || props.collapsedComposerShowsStop ? (
            <button
              type="button"
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-full text-white disabled:opacity-30",
                props.collapsedComposerShowsStop
                  ? "bg-destructive/90"
                  : "bg-primary/90 text-primary-foreground",
              )}
              disabled={props.collapsedComposerPrimaryActionDisabled}
              aria-label={props.collapsedComposerPrimaryActionLabel}
              onPointerDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                if (props.collapsedComposerShowsStop) {
                  props.handleInterruptPrimaryAction();
                } else {
                  props.submitComposer(
                    undefined,
                    !props.hasCurrentSendableContent && props.canSendEmptyResume
                      ? { allowEmptyResume: true }
                      : undefined,
                  );
                }
              }}
            >
              {props.isInterrupting ? (
                <Spinner className="size-3.5" aria-hidden="true" />
              ) : props.collapsedComposerShowsStop ? (
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 12 12"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <rect x="2" y="2" width="8" height="8" rx="1.5" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M8 3L8 13M8 3L4 7M8 3L12 7"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
});

export interface ComposerAttachmentsStripProps {
  visible: boolean;
  composerPreviewAnnotations: PreviewAnnotationPayload[];
  composerReviewComments: ReviewCommentContext[];
  composerElementContexts: ElementContextDraft[];
  composerImages: ComposerImageAttachment[];
  currentImageDrops: Array<[string, PendingImageDrop]>;
  nonPersistedComposerImageIdSet: ReadonlySet<string>;
  gitCwd: string | null;
  openElementSourceFile: ((relativePath: string, line?: number) => void) | undefined;
  onRemovePreviewAnnotation: (annotationId: string) => void;
  onRemoveReviewComment: (commentId: string) => void;
  onRemoveElementContext: (contextId: string) => void;
  onRemoveImage: (imageId: string) => void;
  onRemovePendingImageDrop: (dropId: string) => void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
}

function ComposerImageThumbnail(props: {
  readonly image: ComposerImageAttachment;
  readonly onExpand: () => void;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const hasPreview = Boolean(props.image.previewUrl) && failedSrc !== props.image.previewUrl;

  if (!hasPreview) {
    return (
      <div
        className="flex h-full w-full flex-col items-center justify-center gap-0.5 px-1.5 text-center text-muted-foreground"
        title={props.image.name}
      >
        <ImageIcon className="size-4 shrink-0 opacity-70" aria-hidden="true" />
        <span className="w-full truncate text-[10px] leading-tight">{props.image.name}</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      className="h-full w-full cursor-zoom-in"
      aria-label={`Preview ${props.image.name}`}
      onClick={props.onExpand}
    >
      <img
        src={props.image.previewUrl}
        alt={props.image.name}
        className="h-full w-full object-cover"
        onError={() => setFailedSrc(props.image.previewUrl)}
      />
    </button>
  );
}

const ComposerAttachmentsStrip = memo(function ComposerAttachmentsStrip(
  props: ComposerAttachmentsStripProps,
) {
  if (!props.visible) return null;

  const nonAnnotationImages = props.composerImages.filter(
    (image) => !props.composerPreviewAnnotations.some((annotation) => annotation.id === image.id),
  );

  return (
    <>
      {props.composerPreviewAnnotations.length > 0 && (
        <ComposerPreviewAnnotationCards
          annotations={props.composerPreviewAnnotations}
          images={props.composerImages}
          workspaceRoot={props.gitCwd}
          onOpenSourceFile={props.openElementSourceFile}
          onRemove={props.onRemovePreviewAnnotation}
          onExpandImage={(imageId) => {
            const preview = buildExpandedImagePreview(props.composerImages, imageId);
            if (preview) props.onExpandImage(preview);
          }}
          className="mb-3"
        />
      )}

      {props.composerReviewComments.length > 0 && (
        <ComposerPendingReviewComments
          comments={props.composerReviewComments}
          onRemove={props.onRemoveReviewComment}
          className="mb-3"
        />
      )}

      {props.composerElementContexts.length > 0 && (
        <ComposerPendingElementContexts
          contexts={props.composerElementContexts}
          workspaceRoot={props.gitCwd}
          onOpenSourceFile={props.openElementSourceFile}
          onRemove={props.onRemoveElementContext}
          className="mb-3"
        />
      )}

      {(props.currentImageDrops.length > 0 || nonAnnotationImages.length > 0) && (
        <div className="mb-3 flex flex-wrap gap-2">
          {nonAnnotationImages.map((image) =>
            image.type === "audio" ? (
              <VoiceNoteChip
                key={image.id}
                src={image.previewUrl}
                durationMs={image.durationMs}
                onRemove={() => props.onRemoveImage(image.id)}
              />
            ) : (
              <div
                key={image.id}
                className="relative h-16 w-16 overflow-hidden rounded-lg border border-border bg-background"
              >
                <ComposerImageThumbnail
                  image={image}
                  onExpand={() => {
                    const preview = buildExpandedImagePreview(props.composerImages, image.id);
                    if (!preview) return;
                    props.onExpandImage(preview);
                  }}
                />
                {props.nonPersistedComposerImageIdSet.has(image.id) && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          role="img"
                          aria-label="Draft attachment may not persist"
                          className="absolute left-1 top-1 inline-flex items-center justify-center rounded bg-background/85 p-0.5 text-amber-700 dark:text-amber-400"
                        >
                          <CircleAlertIcon className="size-3" />
                        </span>
                      }
                    />
                    <TooltipPopup side="top" className="max-w-64 whitespace-normal leading-tight">
                      Draft attachment could not be saved locally and may be lost on navigation.
                    </TooltipPopup>
                  </Tooltip>
                )}
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="absolute right-1 top-1 bg-background/80 hover:bg-background/90"
                  onClick={() => props.onRemoveImage(image.id)}
                  aria-label={`Remove ${image.name}`}
                >
                  <XIcon />
                </Button>
              </div>
            ),
          )}
          {props.currentImageDrops.map(([id, drop]) => (
            <div
              key={id}
              className="relative size-16 overflow-hidden rounded-lg border border-border bg-background"
            >
              {drop.previewUrl && (
                <img src={drop.previewUrl} alt="" className="size-full object-cover opacity-60" />
              )}
              <span
                role="status"
                className="absolute bottom-1 left-1 flex size-5 items-center justify-center rounded bg-background/85"
              >
                <Spinner className="size-3.5" aria-hidden="true" />
                <span className="sr-only">Attaching {drop.name}</span>
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                className="absolute right-1 top-1 bg-background/80 hover:bg-background/90"
                onClick={() => props.onRemovePendingImageDrop(id)}
                aria-label={`Remove ${drop.name}`}
              >
                <XIcon />
              </Button>
            </div>
          ))}
        </div>
      )}
    </>
  );
});

export interface ComposerEditorSectionProps {
  onMenuAnchorRef: (node: HTMLDivElement | null) => void;
  composerMenuAnchor: HTMLDivElement | null;
  hasPendingComposerCard: boolean;
  hasComposerHeader: boolean;
  isComposerCollapsedMobile: boolean;
  isComposerApprovalState: boolean;
  projectSelectionRequired: boolean;
  pendingUserInputsCount: number;
  stashQueue: ReadonlyArray<PromptStashEntry>;
  onRestoreStashEntry: (entry: PromptStashEntry) => void;
  onDeleteStashEntry: (entry: PromptStashEntry) => void;
  composerMenuOpen: boolean;
  environmentId: EnvironmentId;
  composerMenuItems: ComposerCommandItem[];
  resolvedTheme: "light" | "dark";
  isComposerMenuLoading: boolean;
  composerTriggerKind: ComposerTrigger["kind"] | null;
  composerTrigger: ComposerTrigger | null;
  composerMenuEmptyState: string;
  activeComposerMenuItem: ComposerCommandItem | null;
  onComposerMenuItemHighlighted: (itemId: string | null) => void;
  onSelectComposerItem: (item: ComposerCommandItem) => void;
  composerPreviewAnnotations: PreviewAnnotationPayload[];
  composerReviewComments: ReviewCommentContext[];
  composerElementContexts: ElementContextDraft[];
  composerImages: ComposerImageAttachment[];
  currentImageDrops: Array<[string, PendingImageDrop]>;
  nonPersistedComposerImageIdSet: ReadonlySet<string>;
  gitCwd: string | null;
  openElementSourceFile: ((relativePath: string, line?: number) => void) | undefined;
  onRemovePreviewAnnotation: (annotationId: string) => void;
  onRemoveReviewComment: (commentId: string) => void;
  onRemoveElementContext: (contextId: string) => void;
  onRemoveImage: (imageId: string) => void;
  onRemovePendingImageDrop: (dropId: string) => void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
  followUpPreview: string | null;
  onAcceptFollowUpSuggestion: () => void;
  showNoProviderInlineNotice: boolean;
  noProviderMessageId: string;
  canOpenProviderModelPicker: boolean;
  onOpenModelPicker: () => void;
  onManageProviderAccounts?: (() => void) | undefined;
  composerEditorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  composerAriaDescribedBy: string | undefined;
  currentEditorPromptTooLong: boolean;
  activePendingApproval: PendingApproval | null;
  activePendingProgress: ChatComposerProps["activePendingProgress"];
  prompt: string;
  composerCursor: number;
  composerTerminalContexts: TerminalContextDraft[];
  selectedProviderStatus: ServerProvider | null;
  showComposerCutButton: boolean;
  onRemoveTerminalContext: (contextId: string) => void;
  onPromptChange: (
    nextPrompt: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    terminalContextIds: string[],
  ) => void;
  onTextPresenceChange: (hasText: boolean) => void;
  onComposerCommandKey: (
    key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab",
    event: KeyboardEvent,
  ) => boolean;
  onComposerPaste: (event: ComposerPromptPasteEvent) => boolean | void;
  showPlanFollowUpPrompt: boolean;
  activeProposedPlan: Thread["proposedPlans"][number] | null;
  interactionMode: ProviderInteractionMode;
  noProviderAvailable: boolean;
  isConnecting: boolean;
  currentEditorHasText: boolean;
  onInsertComposerEmoji: (emoji: string) => void;
  isCuttingComposerContents: boolean;
  onCutComposerContents: () => void;
  showMobilePendingAnswerActions: boolean;
  pendingPrimaryAction: PendingPrimaryActionState | null;
  isSendBusy: boolean;
  lockMessage?: string | null;
  effectiveSendDisabledReason: string | null;
  isEnvironmentUnavailable: boolean;
  unavailableReason: ComposerSendUnavailableReason | null;
  pushToTalkStatus: ChatComposerProps["pushToTalkStatus"];
  onPreviousActivePendingUserInputQuestion: () => void;
  handleInterruptPrimaryAction: () => void;
  handleImplementPlanInNewThreadPrimaryAction: () => void;
}

export const ComposerEditorSection = memo(function ComposerEditorSection(
  props: ComposerEditorSectionProps,
) {
  const placeholder = props.isComposerApprovalState
    ? (props.activePendingApproval?.detail ?? "Resolve this approval request to continue")
    : props.activePendingProgress
      ? isActionApprovalQuestion(props.activePendingProgress.activeQuestion)
        ? "Type corrections, or choose Approve above"
        : isResponseApprovalQuestion(props.activePendingProgress.activeQuestion)
          ? "Reply to this question, or choose Approve / Dismiss above"
          : isCredentialRequestQuestion(props.activePendingProgress.activeQuestion)
            ? "Reply to the agent. Never type a password here: this goes into the chat"
            : !props.activePendingProgress.activeQuestion?.options?.length
              ? "Type your answer"
              : "Type your own answer, or leave this blank to use the selected option"
      : props.showPlanFollowUpPrompt && props.activeProposedPlan
        ? props.interactionMode === "plan"
          ? "Add feedback to refine the plan, or leave this blank to implement it"
          : "Leave this blank to implement the plan, or add instructions for it"
        : props.projectSelectionRequired
          ? "Choose a project above to start a thread"
          : props.noProviderAvailable
            ? "Draft a message while you configure a provider…"
            : "Ask anything, @tag files/folders, $use skills, or / for commands";

  return (
    <div
      inert={!!props.lockMessage}
      ref={props.onMenuAnchorRef}
      className={cn(
        "relative px-3 pb-2 sm:px-4",
        props.hasPendingComposerCard && "shrink-0",
        props.hasComposerHeader ? "pt-2.5 sm:pt-3" : "pt-3.5 sm:pt-4",
        (props.isComposerCollapsedMobile || props.isComposerApprovalState) && "hidden",
      )}
    >
      {props.stashQueue.length > 0 &&
        !props.composerMenuOpen &&
        !props.isComposerApprovalState &&
        !props.projectSelectionRequired &&
        props.pendingUserInputsCount === 0 && (
          <ComposerStashRecovery
            entries={props.stashQueue}
            onRestore={props.onRestoreStashEntry}
            onDelete={props.onDeleteStashEntry}
          />
        )}

      {props.composerMenuOpen && !props.isComposerApprovalState && (
        <ComposerCommandMenuLayer anchor={props.composerMenuAnchor}>
          <ComposerCommandMenu
            environmentId={props.environmentId}
            items={props.composerMenuItems}
            resolvedTheme={props.resolvedTheme}
            isLoading={props.isComposerMenuLoading}
            triggerKind={props.composerTriggerKind}
            groupSlashCommandSections={
              props.composerTrigger?.kind === "slash-command" &&
              props.composerTrigger.query.trim().length === 0
            }
            emptyStateText={props.composerMenuEmptyState}
            activeItemId={props.activeComposerMenuItem?.id ?? null}
            onHighlightedItemChange={props.onComposerMenuItemHighlighted}
            onSelect={props.onSelectComposerItem}
          />
        </ComposerCommandMenuLayer>
      )}

      <ComposerAttachmentsStrip
        visible={
          !props.isComposerCollapsedMobile &&
          !props.isComposerApprovalState &&
          props.pendingUserInputsCount === 0
        }
        composerPreviewAnnotations={props.composerPreviewAnnotations}
        composerReviewComments={props.composerReviewComments}
        composerElementContexts={props.composerElementContexts}
        composerImages={props.composerImages}
        currentImageDrops={props.currentImageDrops}
        nonPersistedComposerImageIdSet={props.nonPersistedComposerImageIdSet}
        gitCwd={props.gitCwd}
        openElementSourceFile={props.openElementSourceFile}
        onRemovePreviewAnnotation={props.onRemovePreviewAnnotation}
        onRemoveReviewComment={props.onRemoveReviewComment}
        onRemoveElementContext={props.onRemoveElementContext}
        onRemoveImage={props.onRemoveImage}
        onRemovePendingImageDrop={props.onRemovePendingImageDrop}
        onExpandImage={props.onExpandImage}
      />

      {props.followUpPreview !== null && (
        <ComposerFollowUpSuggestion
          suggestion={props.followUpPreview}
          onAccept={props.onAcceptFollowUpSuggestion}
        />
      )}

      {props.showNoProviderInlineNotice ? (
        <div
          id={props.noProviderMessageId}
          role="status"
          data-chat-composer-no-provider-notice="true"
          className="mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground sm:mb-2 sm:flex-wrap sm:py-1.5"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <CircleAlertIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="truncate text-foreground/90 sm:hidden">
              {props.canOpenProviderModelPicker ? "Provider unavailable" : "No provider configured"}
            </span>
            <span className="hidden text-foreground/90 sm:inline">
              {props.canOpenProviderModelPicker
                ? "The selected provider is unavailable on this environment."
                : "No provider is available on this environment."}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {props.canOpenProviderModelPicker ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-7 px-2 text-xs sm:h-6 sm:text-[11px]"
                onClick={props.onOpenModelPicker}
              >
                <span className="sm:hidden">Choose</span>
                <span className="hidden sm:inline">Choose provider</span>
              </Button>
            ) : null}
            {props.onManageProviderAccounts ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="h-7 px-2 text-xs sm:h-6 sm:text-[11px]"
                onClick={props.onManageProviderAccounts}
              >
                <span className="sm:hidden">Configure</span>
                <span className="hidden sm:inline">Provider settings</span>
              </Button>
            ) : null}
          </span>
        </div>
      ) : null}

      <div className="relative">
        <ComposerPromptEditor
          editorRef={props.composerEditorRef}
          environmentId={props.environmentId}
          ariaDescribedBy={props.composerAriaDescribedBy}
          ariaInvalid={props.currentEditorPromptTooLong}
          value={
            props.isComposerApprovalState
              ? ""
              : props.activePendingProgress
                ? props.activePendingProgress.customAnswer
                : props.prompt
          }
          cursor={props.composerCursor}
          terminalContexts={
            !props.isComposerApprovalState && props.pendingUserInputsCount === 0
              ? props.composerTerminalContexts
              : []
          }
          skills={props.selectedProviderStatus?.skills ?? []}
          providerSlashCommands={
            props.isComposerApprovalState || props.activePendingProgress
              ? EMPTY_PROVIDER_SLASH_COMMANDS
              : (props.selectedProviderStatus?.slashCommands ?? EMPTY_PROVIDER_SLASH_COMMANDS)
          }
          className={props.showComposerCutButton ? "pr-24 sm:pr-24" : "pr-10 sm:pr-9"}
          onRemoveTerminalContext={props.onRemoveTerminalContext}
          onChange={props.onPromptChange}
          onTextPresenceChange={props.onTextPresenceChange}
          onCommandKeyDown={props.onComposerCommandKey}
          onPaste={props.onComposerPaste}
          placeholder={placeholder}
          disabled={
            !!props.lockMessage ||
            props.isConnecting ||
            props.isComposerApprovalState ||
            props.projectSelectionRequired
          }
        />
        {!props.isComposerApprovalState ? (
          <div
            data-chat-composer-top-actions="true"
            className="absolute right-0 top-0 z-10 flex items-center gap-1"
          >
            <ComposerEmojiPicker
              disabled={props.isConnecting || props.projectSelectionRequired}
              hasTextUnderlay={props.currentEditorHasText}
              onSelect={props.onInsertComposerEmoji}
            />
            {props.showComposerCutButton ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-chat-composer-cut="true"
                className={cn(
                  "h-7 shrink-0 gap-1 rounded-md bg-background/95 px-2 text-xs text-foreground/80 ring-1 ring-border transition-colors duration-150 hover:text-foreground",
                )}
                disabled={props.isCuttingComposerContents}
                aria-label="Cut draft text and attachments"
                onPointerDown={(event) => event.preventDefault()}
                onClick={props.onCutComposerContents}
              >
                <ScissorsIcon className="size-3" />
                Cut
              </Button>
            ) : null}
          </div>
        ) : null}
        {props.showMobilePendingAnswerActions ? (
          <div data-chat-composer-mobile-pending-actions="true" className="mt-1.5 flex justify-end">
            <ComposerPrimaryActions
              compact
              pendingAction={props.pendingPrimaryAction}
              isRunning={false}
              showPlanFollowUpPrompt={false}
              promptHasText={false}
              isSendBusy={props.isSendBusy}
              sendDisabledReason={props.effectiveSendDisabledReason}
              isConnecting={props.isConnecting}
              isEnvironmentUnavailable={props.isEnvironmentUnavailable}
              unavailableReason={props.unavailableReason}
              isPreparingWorktree={false}
              hasSendableContent={false}
              pushToTalkStatus={props.pushToTalkStatus}
              preserveComposerFocusOnPointerDown
              onPreviousPendingQuestion={props.onPreviousActivePendingUserInputQuestion}
              onInterrupt={props.handleInterruptPrimaryAction}
              onImplementPlanInNewThread={props.handleImplementPlanInNewThreadPrimaryAction}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
});

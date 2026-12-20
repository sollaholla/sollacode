import type { RequestProviderAccountAction } from "../providerAccountActions";
import type { VibeActiveComposerLock } from "@t3tools/shared/vibe";
import type {
  ApprovalRequestId,
  EnvironmentId,
  ModelSelection,
  PreviewAnnotationPayload,
  ProviderAccountSwitchState,
  ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInteractionMode,
  ResolvedKeybindingsConfig,
  RuntimeMode,
  ScopedThreadRef,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import type { ComposerImageAttachment, DraftId } from "../../../composerDraftStore";
import type { ElementContextDraft } from "../../../lib/elementContext";
import type { TerminalContextDraft, TerminalContextSelection } from "../../../lib/terminalContext";
import type { PendingUserInputDraftAnswer } from "../../../pendingUserInput";
import type { VoiceTranscriptInputTarget } from "../../../pushToTalkTranscription";
import type { ReviewCommentContext } from "../../../reviewCommentContext";
import type { PendingApproval, PendingUserInput } from "../../../session-logic";
import type { SessionPhase, Thread } from "../../../types";
import type { ExpandedImagePreview } from "../ExpandedImagePreview";

export const EMPTY_PROVIDER_SLASH_COMMANDS: ServerProvider["slashCommands"] = [];

export const COMPOSER_FLOATING_LAYER_SELECTOR = [
  '[data-slot="popover-popup"]',
  '[data-slot="menu-popup"]',
  '[data-slot="select-popup"]',
  '[data-slot="combobox-popup"]',
  '[data-slot="autocomplete-popup"]',
].join(",");

export const TEXT_ONLY_REQUEST_NOTICE =
  "This request accepts text only. Attach the image in chat after answering.";

export interface PendingImageDrop {
  draftKey: string;
  name: string;
  previewUrl: string | undefined;
  controller: AbortController;
}

export interface ComposerSnapshot {
  value: string;
  cursor: number;
  expandedCursor: number;
  terminalContextIds: string[];
}

export interface PendingPrimaryActionState {
  questionIndex: number;
  isLastQuestion: boolean;
  canAdvance: boolean;
  isResponding: boolean;
  isComplete: boolean;
  submitLabel?: string;
}

export const extendReplacementRangeForTrailingSpace = (
  text: string,
  rangeEnd: number,
  replacement: string,
): number => {
  if (!replacement.endsWith(" ")) {
    return rangeEnd;
  }
  return text[rangeEnd] === " " ? rangeEnd + 1 : rangeEnd;
};

export const syncTerminalContextsByIds = (
  contexts: ReadonlyArray<TerminalContextDraft>,
  ids: ReadonlyArray<string>,
): TerminalContextDraft[] => {
  const contextsById = new Map(contexts.map((context) => [context.id, context]));
  return ids.flatMap((id) => {
    const context = contextsById.get(id);
    return context ? [context] : [];
  });
};

export const terminalContextIdListsEqual = (
  contexts: ReadonlyArray<TerminalContextDraft>,
  ids: ReadonlyArray<string>,
): boolean =>
  contexts.length === ids.length && contexts.every((context, index) => context.id === ids[index]);

export function isInsideComposerFloatingLayer(element: Element): boolean {
  return element.closest(COMPOSER_FLOATING_LAYER_SELECTOR) !== null;
}

// --------------------------------------------------------------------------
// Handle exposed to ChatView
// --------------------------------------------------------------------------

export interface ChatComposerHandle {
  focusAtEnd: () => void;
  focusAt: (cursor: number) => void;
  insertTextAtEnd: (text: string, options?: { ensureLeadingBoundary?: boolean }) => boolean;
  handleClipboardPaste: (event: ClipboardEvent) => boolean;
  addFiles: (files: readonly File[]) => void;
  applyVoiceTranscript: (transcript: string) => {
    readonly prompt: string;
    readonly target: VoiceTranscriptInputTarget;
  };
  openModelPicker: () => void;
  toggleModelPicker: () => void;
  isModelPickerOpen: () => boolean;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    terminalContextIds: string[];
  };
  /** Reset composer cursor/trigger/highlight after external prompt mutations (e.g. onSend). */
  resetCursorState: (options?: {
    cursor?: number;
    prompt?: string;
    detectTrigger?: boolean;
  }) => void;
  /** Insert a terminal context from the terminal drawer. */
  addTerminalContext: (selection: TerminalContextSelection) => void;
  /** Get the current prompt/effort/model state for use in send. */
  getSendContext: () => {
    prompt: string;
    images: ComposerImageAttachment[];
    hasPendingImageDrops: boolean;
    terminalContexts: TerminalContextDraft[];
    elementContexts: ElementContextDraft[];
    previewAnnotations: PreviewAnnotationPayload[];
    reviewComments: ReviewCommentContext[];
    selectedPromptEffort: string | null;
    selectedModelOptionsForDispatch: unknown;
    selectedModelSelection: ModelSelection;
    providerAvailable: boolean;
    selectedProvider: ProviderDriverKind;
    selectedModel: string;
    selectedProviderModels: ReadonlyArray<ServerProvider["models"][number]>;
  };
}

// --------------------------------------------------------------------------
// Props
// --------------------------------------------------------------------------

export interface ChatComposerProps {
  composerDraftTarget: ScopedThreadRef | DraftId;
  environmentId: EnvironmentId;
  routeKind: "server" | "draft";
  routeThreadRef: ScopedThreadRef;
  draftId: DraftId | null;

  // Thread context
  activeThreadId: ThreadId | null;
  activeThreadEnvironmentId: EnvironmentId | undefined;
  activeThread: Thread | undefined;
  isServerThread: boolean;
  isLocalDraftThread: boolean;
  forceExpandedOnMobile: boolean;
  acceptUntargetedQuotes?: boolean;
  projectSelectionRequired: boolean;
  canReferenceLocalFiles: boolean;

  // Session phase
  phase: SessionPhase;
  isInterruptible: boolean;
  isConnecting: boolean;
  isSendBusy: boolean;
  sendDisabledReason: string | null;
  vibeComposerLock?: VibeActiveComposerLock | null | undefined;
  isPreparingWorktree: boolean;
  pushToTalkStatus: "recording" | "loading" | "transcribing" | "refining" | null;
  pushToTalkDisabled: boolean;
  pushToTalkDisabledReason: string | null;
  isApplyingSettings: boolean;
  isInterrupting: boolean;
  hasQueuedSendNow: boolean;
  isPromotingQueued: boolean;
  environmentUnavailable: {
    readonly label: string;
    readonly connection: EnvironmentConnectionPresentation;
  } | null;

  // Pending approvals / inputs
  activePendingApproval: PendingApproval | null;
  pendingApprovals: PendingApproval[];
  pendingUserInputs: PendingUserInput[];
  activePendingProgress: {
    questionIndex: number;
    isLastQuestion: boolean;
    canAdvance: boolean;
    customAnswer: string;
    activeQuestion: {
      id: string;
      multiSelect?: boolean | undefined;
      options?: ReadonlyArray<unknown> | undefined;
    } | null;
  } | null;
  activePendingResolvedAnswers: Record<string, unknown> | null;
  activePendingIsResponding: boolean;
  activePendingDraftAnswers: Record<string, PendingUserInputDraftAnswer>;
  activePendingQuestionIndex: number;
  respondingRequestIds: ApprovalRequestId[];
  respondingUserInputRequestIds: ApprovalRequestId[];
  onRespondToActivePendingUserInput: (
    requestId: ApprovalRequestId,
    answers: Record<string, string>,
  ) => void;

  // Plan
  showPlanFollowUpPrompt: boolean;
  activeProposedPlan: Thread["proposedPlans"][number] | null;
  /** The task list, if any; only its presence matters here. */
  activePlan: object | null;
  /** The plan the plan panel would show, if any; only its presence matters here. */
  sidebarProposedPlan: object | null;
  planSidebarLabel: string;
  planSidebarOpen: boolean;

  // Mode
  runtimeMode: RuntimeMode;
  interactionMode: ProviderInteractionMode;

  // Provider / model
  lockedProvider: ProviderDriverKind | null;
  providerStatuses: ServerProvider[];
  activeProjectDefaultModelSelection: ModelSelection | null | undefined;
  activeThreadModelSelection: ModelSelection | null | undefined;

  // Context window
  activeThreadActivities: Thread["activities"] | undefined;
  persistModelSelectionAsDefault: boolean;

  // Misc
  resolvedTheme: "light" | "dark";
  settings: UnifiedSettings;
  keybindings: ResolvedKeybindingsConfig;
  terminalOpen: boolean;
  gitCwd: string | null;

  // Refs the parent needs kept in sync
  promptRef: React.RefObject<string>;
  composerImagesRef: React.RefObject<ComposerImageAttachment[]>;
  composerTerminalContextsRef: React.RefObject<TerminalContextDraft[]>;
  composerElementContextsRef: React.RefObject<ElementContextDraft[]>;
  composerRef: React.RefObject<ChatComposerHandle | null>;

  // Callbacks
  onSend: (
    e?: { preventDefault: () => void },
    inputOrigin?: undefined,
    sendOptions?: {
      readonly sendNow?: boolean;
      readonly allowEmptyResume?: boolean;
      readonly promptOverride?: string;
    },
  ) => void;
  onPushToTalkToggle: () => void;
  activeProviderAccountSwitch: ProviderAccountSwitchState | null;
  onSwitchProviderAccount: RequestProviderAccountAction;
  onSignInProviderAccount: (instanceId: ProviderInstanceId) => void;
  addingProviderAccount?: boolean | undefined;
  onAddProviderAccount: () => Promise<boolean>;
  onRemoveProviderAccount: (instanceId: ProviderInstanceId) => void;
  onManageProviderAccounts?: (() => void) | undefined;
  onShowProviderAccountSwitch: () => void;
  onApplySettings: (description: string) => void;
  onPromoteQueued: () => void;
  onInterrupt: () => void;
  onImplementPlanInNewThread: () => void;
  onRespondToApproval: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  onSelectActivePendingUserInputOption: (questionId: string, optionLabel: string) => void;
  onAdvanceActivePendingUserInput: () => void;
  /** Whether this chat's provider reads free text in answers ("Ask fewer questions"). */
  askFewerQuestionsAvailable?: boolean;
  onPreviousActivePendingUserInputQuestion: () => void;
  onChangeActivePendingUserInputCustomAnswer: (
    questionId: string,
    value: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
  ) => void;

  onProviderModelSelect: (instanceId: ProviderInstanceId, model: string) => void;
  getModelDisabledReason?: (instanceId: ProviderInstanceId, model: string) => string | null;
  toggleInteractionMode: () => void;
  setInteractionMode: (mode: ProviderInteractionMode) => void;
  handleRuntimeModeChange: (mode: RuntimeMode) => void;
  handleInteractionModeChange: (mode: ProviderInteractionMode) => void;
  togglePlanSidebar: () => void;

  scheduleComposerFocus: () => void;
  setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
}

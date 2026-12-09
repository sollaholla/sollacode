import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { ThreadPauseDraftView } from "@t3tools/client-runtime/state/thread-pause-choices";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import type {
  ApprovalRequestId,
  EnvironmentId,
  MessageId,
  ModelSelection,
  OrchestrationProposedPlan,
  OrchestrationThreadShell,
  PreviewSessionSnapshot,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  RuntimeMode,
  ServerConfig as T3ServerConfig,
} from "@t3tools/contracts";
import type { ShipItActivityLike, ShipItCtaItem } from "@t3tools/shared/shipIt";

import type { StatusTone } from "../../../components/StatusPill";
import type { DraftComposerImageAttachment } from "../../../lib/composerImages";
import type { LayoutVariant } from "../../../lib/layout";
import type {
  PendingApproval,
  PendingUserInput,
  PendingUserInputDraftAnswer,
  ThreadFeedEntry,
} from "../../../lib/threadActivity";
import type { MobileUsageLockedThreadChoice } from "../SwitchUsageLockedThreadsModal";
import type { ThreadContentPresentation } from "../threadContentPresentation";

export interface ThreadDetailScreenProps {
  readonly selectedThread: OrchestrationThreadShell;
  readonly contentPresentation: ThreadContentPresentation;
  readonly screenTone: StatusTone;
  readonly connectionError: string | null;
  readonly environmentLabel: string | null;
  readonly selectedThreadFeed: ReadonlyArray<ThreadFeedEntry>;
  readonly hasOlderHistory: boolean;
  readonly olderHistoryMessageCount: number;
  readonly olderHistoryLoading: boolean;
  readonly onLoadOlderHistory: () => void;
  readonly activeWorkStartedAt: string | null;
  /** Tasks still running after the turn settled; null while the turn itself runs. */
  readonly backgroundWork: { readonly count: number; readonly startedAt: string } | null;
  readonly activePendingApproval: PendingApproval | null;
  readonly respondingApprovalId: ApprovalRequestId | null;
  readonly activePendingUserInput: PendingUserInput | null;
  readonly activePendingUserInputDrafts: Record<string, PendingUserInputDraftAnswer>;
  readonly activePendingUserInputAnswers: Record<string, string> | null;
  readonly respondingUserInputId: ApprovalRequestId | null;
  readonly draftMessage: string;
  readonly draftAttachments: ReadonlyArray<DraftComposerImageAttachment>;
  readonly connectionStateLabel: EnvironmentConnectionPhase;
  /** Message sync status for the selected thread (drives the composer status pill). */
  readonly threadSyncStatus?: EnvironmentThreadStatus;
  readonly activeThreadBusy: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectWorkspaceRoot: string | null;
  readonly threadCwd: string | null;
  readonly selectedThreadQueueCount: number;
  readonly hasQueuedSendNow: boolean;
  readonly isPromotingQueuedMessages: boolean;
  readonly composerFocusRequest: number | null;
  readonly onConsumeComposerFocusRequest: () => void;
  readonly serverConfig: T3ServerConfig | null;
  readonly layoutVariant?: LayoutVariant;
  readonly usesAutomaticContentInsets?: boolean;
  readonly notificationTopInset?: number;
  readonly localSearchOpen?: boolean;
  readonly onCloseLocalSearch?: () => void;
  readonly onReturnToParentChat?: (() => void) | undefined;
  readonly onHeaderMaterialVisibilityChange?: (visible: boolean) => void;
  readonly onOpenConnectionEditor: () => void;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onPickDraftImages: () => Promise<void>;
  readonly onNativePasteImages: (uris: ReadonlyArray<string>) => Promise<void>;
  readonly onRemoveDraftImage: (imageId: string) => void;
  readonly onStopThread: () => void;
  readonly onSendMessage: (options?: {
    readonly allowEmptyResume?: boolean;
    readonly promptOverride?: string;
  }) => Promise<MessageId | null>;
  readonly onEditMessage?:
    | ((input: {
        readonly messageId: MessageId;
        readonly originalText: string;
        readonly editedText: string;
      }) => Promise<boolean>)
    | undefined;
  readonly activeShipItCta?: ShipItCtaItem | null | undefined;
  readonly selectedThreadActivities?: ReadonlyArray<ShipItActivityLike> | undefined;
  readonly onConfirmShipIt?: ((cta: ShipItCtaItem) => Promise<boolean>) | undefined;
  readonly onDismissShipItCta?: ((ctaId: string) => void) | undefined;
  readonly takenOverPreviewTabs?: ReadonlyArray<PreviewSessionSnapshot> | undefined;
  readonly isHandingBackPreviewTabs?: boolean | undefined;
  readonly onHandBackPreviewTabs?: (() => void) | undefined;
  readonly onFocusTakenOverPreviewTab?: ((tab: PreviewSessionSnapshot) => void) | undefined;
  readonly onReplyToMessage?: ((text: string) => void) | undefined;
  /** The plan this thread is waiting on; shown when nothing else is asked. */
  readonly pendingProposedPlan: OrchestrationProposedPlan | null;
  readonly isImplementingProposedPlan: boolean;
  readonly onImplementProposedPlan: () => Promise<void>;
  /** Stops waiting on the plan without sending anything. */
  readonly onCloseProposedPlan: () => Promise<void>;
  /** The plan just closed on this phone, offered back until something replaces it. */
  readonly recentlyClosedProposedPlan: OrchestrationProposedPlan | null;
  readonly onReopenProposedPlan: () => Promise<void>;
  /** The composer's mode, which decides what a typed reply does to the plan. */
  readonly composerInteractionMode: ProviderInteractionMode | null;
  readonly onResumeSession: (modelSelection?: ModelSelection) => Promise<void>;
  readonly onResetSession?: () => Promise<void>;
  /** The paused card's staged choice; null when the chat is not paused. */
  readonly pauseDraft?: ThreadPauseDraftView | null;
  readonly stagePausedProvider?: (instanceId: string) => void;
  readonly stagePausedModel?: (model: string) => void;
  readonly stagePausedEffort?: (effort: string) => void;
  readonly undoPausedStaged?: () => void;
  /** Other chats in this environment stopped on the same model. */
  readonly otherPausedThreadCount: number;
  readonly onResumeAllPaused: () => Promise<void>;
  readonly activeBulkResume?: {
    readonly count: number;
    readonly mode: "resume" | "switch";
  } | null;
  readonly isStoppingBulkResume?: boolean;
  readonly onStopResumingThreads?: () => Promise<void>;
  readonly onDismissBulkResume?: () => void;
  readonly pendingUsageLockedSwitch?: {
    readonly kind: "usage-locked" | "similar-config";
    readonly sourceLabel?: string;
    readonly targetModelName: string;
    readonly threads: ReadonlyArray<MobileUsageLockedThreadChoice>;
    readonly mode: "before-switch" | "after-switch";
  } | null;
  readonly onConfirmUsageLockedSwitch?: (threadIds: ReadonlyArray<string>) => Promise<void>;
  readonly onCancelUsageLockedSwitch?: () => void;
  readonly isResumingSession: boolean;
  readonly onPromoteQueuedMessages: () => void;
  readonly onReconnectEnvironment: () => void;
  readonly onUpdateThreadModelSelection: (modelSelection: ModelSelection) => void;
  readonly onUpdateThreadRuntimeMode: (runtimeMode: RuntimeMode) => void;
  readonly onUpdateThreadInteractionMode: (interactionMode: ProviderInteractionMode) => void;
  readonly onRespondToApproval: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  readonly onSelectUserInputOption: (
    requestId: ApprovalRequestId,
    questionId: string,
    label: string,
  ) => void;
  readonly onChangeUserInputCustomAnswer: (
    requestId: ApprovalRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmitUserInput: (answersOverride?: Record<string, string>) => Promise<unknown>;
  readonly showContent?: boolean;
}

export interface ThreadDetailFeedSnapshot {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  readonly selectedThread: OrchestrationThreadShell;
  readonly threadCwd: string | null;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly contentPresentation: ThreadContentPresentation;
  readonly activeWorkStartedAt: string | null;
  readonly backgroundWork: { readonly count: number; readonly startedAt: string } | null;
  readonly hasOlderHistory: boolean;
  readonly olderHistoryMessageCount: number;
  readonly olderHistoryLoading: boolean;
}

export type ThreadDetailSyncPhase = "loading" | "syncing" | null;

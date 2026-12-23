import type { SlotHold } from "@t3tools/client-runtime/state/slot-wait";
import type { TimelineLatestTurn } from "@t3tools/client-runtime/state/thread-timeline";
import type { WorkLogImage } from "@t3tools/client-runtime/state/work-log-images";
import type { OrchestrationThread, TurnId, ProviderSharedTurnState } from "@t3tools/contracts";
import type {
  SollaToolCall,
  SollaToolIcon,
  SollaToolSentMessage,
} from "@t3tools/shared/sollaToolCall";
import type { ToolChangeDiffSummary } from "@t3tools/shared/toolChangeDiff";

export interface ThreadFeedFilePreview {
  readonly fileName: string;
  readonly directory: string | null;
  readonly extraFileCount: number;
}

export interface ThreadFeedActivity {
  readonly sourceActivityKind?: string;
  readonly id: string;
  readonly createdAt: string;
  readonly turnId: TurnId | null;
  readonly summary: string;
  readonly detail: string | null;
  readonly filePreview?: ThreadFeedFilePreview;
  readonly fileChangeDiff?: ToolChangeDiffSummary;
  readonly fileChangePaths?: ReadonlyArray<string>;
  readonly isFileChange?: boolean;
  readonly readImagePath?: string;
  readonly readImageSourceActivityId?: string;
  /** The image the tool returned, kept for when the file behind the path is gone. */
  readonly readImageInlineSrc?: string;
  /** The image the tool returned, stored by the host as an attachment. */
  readonly readImageAttachmentId?: string;
  /** The page a `preview_snapshot` call captured, as a `data:` URL (rows saved before 0.1.708). */
  readonly snapshotImageSrc?: string;
  /** The attachment the server stored a `preview_snapshot` call's page in. */
  readonly snapshotAttachmentId?: string;
  /** True when fuller activity output can be fetched on demand from the server. */
  readonly hasFullOutput?: boolean;
  readonly fullOutputSourceActivityId?: string;
  readonly outputFormat?: "markdown" | "plain";
  readonly canExpand: boolean;
  readonly getFullDetail: () => string | null;
  readonly getCopyText: () => string;
  readonly icon:
    | "agent"
    | "alert"
    | "check"
    | "command"
    | "edit"
    | "eye"
    | "globe"
    | "hammer"
    | "message"
    | "mouse"
    | "warning"
    | "wrench"
    | "zap";
  readonly toolLike: boolean;
  readonly status: "success" | "failure" | "neutral" | null;
  /** A call to one of Solla's own MCP tools: its icon, and the call to name its chat. */
  readonly sollaIcon?: SollaToolIcon;
  readonly sollaTool?: SollaToolCall;
  readonly sollaMessage?: SollaToolSentMessage;
}

export type RawThreadFeedEntry =
  /**
   * The model thinking out loud, carried outside the activity group so it is
   * readable without opening the work disclosure — and so it ends the run of
   * calls it was reasoning about, the way a provider's reasoning splits a
   * tool-call chain everywhere else.
   */
  | {
      readonly type: "thought";
      readonly id: string;
      readonly createdAt: string;
      readonly turnId: TurnId | null;
      readonly text: string;
      /** The model's own working (Gemini, DeepSeek): one line until opened. */
      readonly folded: boolean;
    }
  | {
      readonly type: "message";
      readonly id: string;
      readonly createdAt: string;
      readonly message: OrchestrationThread["messages"][number];
      readonly settingsUpdate?: { readonly description: string; readonly completed: boolean };
    }
  | {
      readonly type: "solla-tool-update";
      readonly id: string;
      readonly createdAt: string;
      readonly label: string;
      readonly toolNames: ReadonlyArray<string>;
      readonly prompt: string;
    }
  | {
      readonly type: "activity";
      readonly id: string;
      readonly createdAt: string;
      readonly turnId: TurnId | null;
      readonly activity: ThreadFeedActivity;
    };

export type ThreadFeedEntry =
  | Extract<RawThreadFeedEntry, { type: "message" | "thought" | "solla-tool-update" }>
  | {
      readonly type: "working";
      readonly sharedState?: ProviderSharedTurnState;
      /** The server's own limits hold the chat's next turn, so nothing is running. */
      readonly slotHold?: SlotHold;
      readonly id: string;
      readonly createdAt: string;
      /** Names the work when it is not the turn itself, e.g. background tasks. */
      readonly label?: string;
    }
  | {
      readonly type: "activity-group";
      readonly id: string;
      readonly createdAt: string;
      readonly turnId: TurnId | null;
      readonly activities: ReadonlyArray<ThreadFeedActivity>;
    }
  | {
      readonly type: "work-toggle";
      readonly id: string;
      readonly createdAt: string;
      readonly turnId: TurnId | null;
      readonly groupId: string;
      readonly hiddenCount: number;
      readonly images: readonly WorkLogImage[];
      readonly expanded: boolean;
      readonly onlyToolActivities: boolean;
    }
  | {
      readonly type: "turn-fold";
      readonly id: string;
      readonly createdAt: string;
      /** The turn the row is keyed by: the first of `turnIds`. */
      readonly turnId: TurnId;
      /**
       * Every turn the row stands for. More than one when folded turns with
       * nothing drawn between them were merged; opening the row opens them all.
       */
      readonly turnIds: readonly TurnId[];
      readonly label: string;
      readonly expanded: boolean;
      /** How long the row's turns worked, when known. */
      readonly elapsedMs: number | null;
      /** A plain "Worked for…" fold, which may merge with its neighbours. */
      readonly mergeable: boolean;
    };

export type ThreadFeedLatestTurn = TimelineLatestTurn;

import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  draftToVibeSchedule,
  getVibeItemSchedulePresentation,
  vibeScheduleToDraft,
  type VibeScheduleDraft,
} from "@t3tools/client-runtime/state/vibe-schedule";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  VIBE_ITEM_PRIORITIES,
  VIBE_ITEM_TYPES,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_MAX_TAGS_PER_ITEM,
  type ChatImageAttachment,
  type EnvironmentId,
  type UploadChatImageAttachment,
  type VibeDeviceHardwareSummary,
  type VibeHostResourceConfig,
  type VibeHostResourceState,
  type VibeItem,
  type VibeItemWait,
  type VibeMergeHeldItem,
  type VibeItemImage,
  type VibeItemPriority,
  type VibeItemType,
  type VibeNote,
  type VibeReleaseApprovalMode,
  type VibeReleaseHistoryEntry,
  type VibeResourceEstimate,
  type VibeResourceLeaseEntry,
  type VibeResourceLeaseId,
  type VibeReview,
  type VibeReviewerEditDiff,
  VibeReviewerEditStaleError,
  type VibeTag,
  type VibeTagStylesMap,
} from "@t3tools/contracts";
import {
  canAcceptVibeItem,
  describeVibeAcceptOutcome,
  describeVibeStuckWait,
  formatVibeItemStatusLabel,
  formatVibeResourceEstimate,
  formatVibeResourceWaitLabel,
  getVibeItemAcceptIneligibilityReason,
  isKnownVibeItemStatus,
  isVibeItemAcceptHeld,
  isVibeContained,
  isVibeItemWaiting,
  isVibeContainedUnreviewedBroken,
  isVibeMergeBlockedByLocalChanges,
  isVibeMergeCancelled,
  isVibeReviewAcceptable,
  isVibeReviewInvalidatedForAccept,
  latestAcceptableVibeReview,
  lowestVibeGrade,
  resolveVibeAllowedTags,
  resolveVibeItemWorkflowChats,
  vibeCheckLabel,
  vibeGradeMeetsTarget,
  vibeItemAwaitsReviewerEditDecision,
  vibeContainedIn,
  vibeItemCanReset,
  vibeItemHoldsAgentSlot,
  vibeItemHasBlockedCheckoutCommit,
  vibeHoldDecisionRefusal,
  vibeItemCanRequeue,
  vibeItemHoldVetoed,
  vibeRecoveryAwaitsRedeploy,
  vibeReviewPasses,
  isVibeWaitingForMergeGroup,
  vibeWaitsToMerge,
} from "@t3tools/shared/vibe";
import { describeVibeAttention } from "@t3tools/shared/vibeAttention";
import { isVibeSchedulePriority } from "@t3tools/shared/vibeSchedule";
import { Link } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  AlertTriangleIcon,
  ArchiveIcon,
  ArrowLeftRightIcon,
  ArrowLeftToLineIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleStopIcon,
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitMergeIcon,
  HardDriveIcon,
  ImageIcon,
  PaperclipIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RepeatIcon,
  RocketIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  TagIcon,
  Trash2Icon,
  XCircleIcon,
  XIcon,
  PackageIcon,
  Link2Icon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type RefObject,
} from "react";

import { displayAssetThumbnailUrl, markDisplayedImage, useAssetUrl } from "../../assets/assetUrls";
import { useLatestRef } from "../../hooks/useLatestRef";
import { useIsMobile, useMediaQuery } from "../../hooks/useMediaQuery";
import { extractTransferImages, readClipboardFiles } from "../../lib/clipboardFiles";
import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import {
  ExpandedImagePreviewProvider,
  expandedImagePreviewKey,
  type ExpandedImagePreview,
} from "../chat/ExpandedImagePreview";
import { COMPACT_MOBILE_IMAGE_VIEWER_MEDIA_QUERY } from "../chat/mobileImageViewer";
import ChatMarkdown from "../ChatMarkdown";
import { VibeItemReset } from "./VibeItemReset";
import { KeepWorktreeSwitch } from "./WorktreeStorage";
import { DurableJobs } from "./DurableJobs";
import { VibeHoldDecisionControls } from "./VibeHoldDecisionControls";
import {
  formatActivityTimestampDetail,
  formatCompactRelativeAgo,
  formatInterruptRollupSummary,
  formatWorkerActivityPresentation,
  getConsecutiveInterruptCount,
  groupActivityNotes,
  isStalledEscalation,
} from "./vibeWorkerActivity";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { useModalFocusTrap } from "../ui/modalInert";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { usePendingActionGuard } from "./usePendingActionGuard";
import { VibeBlockerTag } from "./VibeBlockerTag";
import { VibeCollapsibleText } from "./VibeCollapsibleText";
import { VibeMarkDeployedDialog } from "./VibeMarkDeployedDialog";
import { resolveDeployRecoveryCarriedProvenance } from "./vibeCarriedReleaseProvenance";
import { VibeRoleChatButtonContent, VibeWorkflowChatStrip } from "./VibeWorkflowChatLinks";
import { VibeInlineTagAdder } from "./VibeInlineTagAdder";
import { VibeItemRoleModelChip, type VibeItemRoleModelConfig } from "./VibeItemRoleModelChip";
import { VibeFastModeBadge, VibeItemFastModeSection } from "./VibeFastMode";
import {
  VibeItemPriorityAllocationSection,
  VibePriorityAllocationBadge,
  showsVibePriorityAllocationBadge,
} from "./VibePriorityAllocation";
import {
  VibeItemSkipReviewSection,
  VibeSkipReviewBadge,
  showsVibeSkipReviewBadge,
} from "./VibeSkipReview";
import { VibeRequiredResourcesSelector } from "./VibeHostResources";
import {
  VIBE_COMPACT_INPUT_CLASS,
  VIBE_COMPACT_INPUT_INNER_CLASS,
  VIBE_LONG_FORM_TEXTAREA_INNER_CLASS,
} from "./vibeFieldStyles";
import {
  useVibeItemSteer,
  VibeItemSteerPanel,
  VibeItemSteerTrigger,
  type VibeItemSteerOutcome,
} from "./VibeItemSteerControl";
import { VibeItemQuestionsSection } from "./VibeItemQuestions";
import {
  vibeUnblockLabel,
  VibeUnblockButton,
  type VibeStuckCardWait,
  type VibeUnblockHandler,
} from "./VibeStuckWait";
import {
  describeVibeEndedWait,
  VibeContinueAnywayDialog,
  vibeItemWait,
  vibeWaitBadgeLabel,
  VibeWaitSection,
} from "./VibeItemWait";
import { announceVibeComputerCheck, VibeComputerWaitSection } from "./VibeComputerWait";
import { VibeContainedInSection } from "./VibeContainedIn";
import { VibeMergeGroupSection } from "./VibeMergeGroup";
import { VibeMergeHoldSection } from "./VibeMergeHold";
import { VibeOwnerAttestation } from "./VibeOwnerAttestation";
import { VibeAddSlotMenuItem, type VibeAddSlotOffer } from "./VibeAddSlot";
import { VibeTechnicalNote } from "./VibeTechnicalNote";
import {
  VibeWorktreeSizePill,
  describeVibeStart,
  withVibeFinishedWorktrees,
} from "./VibeWorktreeSettings";
import { VibeScheduleEditor, VibeSchedulePriorityBadge } from "./VibeScheduleEditor";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  readImageFilesToUploads,
  resolveItemTypePresentation,
  resolvePriorityPresentation,
  vibeCustomTagClassName,
} from "./vibeTags";
import {
  VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
  VIBE_DETAIL_ACTION_CONTROL_CLASS,
} from "./vibeCardControls";

const ownerAttestedAtFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export const vibeItemCardFocusId = (itemId: VibeItem["itemId"]) => `vibe-item-card-${itemId}`;

interface HydratedVibeItemDetail {
  readonly itemId: VibeItem["itemId"];
  readonly notes: ReadonlyArray<VibeNote>;
  readonly reviews: ReadonlyArray<VibeReview>;
}

function VibeDoneItemDetailHydrator({
  environmentId,
  itemId,
  onDetail,
}: {
  readonly environmentId: EnvironmentId;
  readonly itemId: VibeItem["itemId"];
  readonly onDetail: (detail: HydratedVibeItemDetail | null) => void;
}) {
  const detailAtom = useMemo(
    () => vibeEnvironment.itemDetail({ environmentId, input: { itemId } }),
    [environmentId, itemId],
  );
  const detailResult = useAtomValue(detailAtom);
  const value = Option.getOrNull(AsyncResult.value(detailResult));
  useEffect(() => {
    if (!value) return;
    onDetail({
      itemId,
      notes: value.notes,
      reviews: value.reviews,
    });
  }, [itemId, onDetail, value]);
  return null;
}

/** A refusal from the Vibe board service, as opposed to a transport or protocol failure. */
function isVibeRpcFailure(failure: unknown): failure is Error {
  return (
    failure instanceof Error &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    failure._tag.startsWith("Vibe")
  );
}

/** "v1.0.17", "v1.0.17 and v1.0.18", or "v1.0.17 and 2 more". */
export function formatHeldDeployLabels(labels: ReadonlyArray<string>): string {
  if (labels.length <= 2) return labels.join(" and ");
  return `${labels[0]} and ${labels.length - 1} more`;
}

function statusMeta(
  item: VibeItem,
  mergeHeld = false,
): { readonly label: string; readonly className: string } {
  if (item.status === "working" && item.advisorThreadId !== null) {
    return {
      label: "Consulting advisor",
      className: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
    };
  }
  switch (item.status) {
    case "queued":
      return { label: "Queued", className: "bg-muted text-muted-foreground" };
    case "working":
      return {
        label: "In progress",
        className: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
      };
    case "waiting-resource":
      return {
        label: formatVibeResourceWaitLabel(item.resourceWait),
        className: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
      };
    case "waiting-merge":
      return {
        label: vibeWaitBadgeLabel(item),
        className: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
      };
    case "reviewing":
      return {
        label: "In review",
        className: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
      };
    case "ready-to-release":
      if (item.mergeAfter) {
        return {
          label: isVibeContained(item) ? "Contained" : "Merge held",
          className: "bg-muted text-muted-foreground",
        };
      }
      if (isVibeWaitingForMergeGroup(item)) {
        return {
          label: item.mergeGroup.merging ? "Merging together" : "Waits for its group",
          className: "bg-muted text-muted-foreground",
        };
      }
      return {
        label: "Ready to merge",
        className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "merging":
      if (item.computerWait && !mergeHeld) {
        return { label: "Waiting to merge", className: "bg-muted text-muted-foreground" };
      }
      return mergeHeld
        ? {
            label: "Waiting to merge",
            className: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
          }
        : {
            label: "Merging",
            className: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
          };
    case "done":
      return {
        label: "Staged",
        className: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "needs-you":
      if (item.attention?.kind === "reviewer-edit-cancelled") {
        return { label: "Cancelled", className: "bg-muted text-muted-foreground" };
      }
      if (item.attention?.kind === "owner-attestation") {
        return {
          label: "Awaiting attestation",
          className: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
        };
      }
      if (item.attention?.kind === "low-disk") {
        return {
          label: "Low disk",
          className: "bg-amber-500/20 text-amber-800 dark:text-amber-300",
        };
      }
      return item.attention?.kind === "usage-limit"
        ? {
            label: "Usage paused",
            className: "bg-amber-500/20 text-amber-800 dark:text-amber-300",
          }
        : {
            label: "Needs you",
            className: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
          };
    default:
      return {
        label: formatVibeItemStatusLabel(item.status),
        className: "bg-muted text-foreground/80",
      };
  }
}

function captureOpenerElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  if (
    !(active instanceof HTMLElement) ||
    active === document.body ||
    active.closest("[data-vibe-detail-panel]") !== null
  ) {
    return null;
  }
  return active;
}

interface VibeLightboxHostHandle {
  readonly open: (preview: ExpandedImagePreview) => void;
  readonly close: () => void;
}

const isReviewerEditStaleError = Schema.is(VibeReviewerEditStaleError);

/**
 * Isolates lightbox modal state from live Vibe detail panel updates so incoming
 * progress notes, reviews, or status changes never re-render ExpandedImageDialog.
 */
const VibeLightboxHost = memo(function VibeLightboxHost({
  fullScreenMobile,
  hostRef,
}: {
  readonly fullScreenMobile: boolean;
  readonly hostRef: RefObject<VibeLightboxHostHandle | null>;
}) {
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const dismissRef = useRef<(() => void) | null>(null);
  const handleClose = useCallback(() => setExpandedImage(null), []);

  useImperativeHandle(
    hostRef,
    () => ({
      open: (preview) => setExpandedImage(preview),
      close: () => {
        if (dismissRef.current) {
          dismissRef.current();
        } else {
          setExpandedImage(null);
        }
      },
    }),
    [],
  );

  if (!expandedImage) return null;
  return (
    <ExpandedImageDialog
      key={expandedImagePreviewKey(expandedImage)}
      preview={expandedImage}
      onClose={handleClose}
      fullScreenMobile={fullScreenMobile}
      dismissRef={dismissRef}
    />
  );
});

function buildAttachmentGalleryPreview(
  environmentId: EnvironmentId,
  entries: ReadonlyArray<{ readonly attachmentId: string; readonly name: string }>,
  index: number,
): ExpandedImagePreview | null {
  if (!entries[index]) return null;
  return {
    images: entries.map((entry) => ({
      name: entry.name,
      asset: {
        environmentId,
        resource: { _tag: "attachment" as const, attachmentId: entry.attachmentId },
        revision: "",
      },
    })),
    index,
  };
}

function VibeAttachmentTile({
  environmentId,
  attachment,
  canRemove,
  removing,
  onOpen,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly attachment: ChatImageAttachment;
  readonly canRemove: boolean;
  readonly removing: boolean;
  readonly onOpen: () => void;
  readonly onRemove: () => void;
}) {
  const resource = useMemo(
    () => ({ _tag: "attachment" as const, attachmentId: attachment.id }),
    [attachment.id],
  );
  const url = useAssetUrl(environmentId, resource);
  const thumbUrl = url ? displayAssetThumbnailUrl(url, "tile") : null;
  return (
    <div className="group relative flex flex-col overflow-hidden rounded-xl border border-border/80 bg-muted/30">
      <button
        type="button"
        disabled={!url}
        aria-label={`Preview ${attachment.name}`}
        onClick={onOpen}
        className="flex w-full flex-col text-left focus-visible:outline-2 focus-visible:outline-ring"
      >
        <div
          data-testid="vibe-attachment-media"
          className="aspect-video w-full shrink-0 overflow-hidden bg-muted/40"
        >
          {thumbUrl ? (
            <img
              src={thumbUrl}
              alt=""
              loading="lazy"
              decoding="async"
              onLoad={() => markDisplayedImage(thumbUrl)}
              className="size-full object-cover transition-transform group-hover:scale-[1.02]"
            />
          ) : (
            <div className="flex size-full items-center justify-center text-xs text-muted-foreground">
              <ImageIcon className="size-4 opacity-50" />
            </div>
          )}
        </div>
        <div className="shrink-0 truncate border-t border-border/70 bg-card/95 px-2.5 py-1.5 text-caption text-muted-foreground">
          {attachment.name}
        </div>
      </button>
      {canRemove ? (
        <button
          type="button"
          disabled={removing}
          aria-label={`Remove ${attachment.name}`}
          onClick={onRemove}
          className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-full bg-background/90 text-muted-foreground shadow-sm ring-1 ring-border/70 transition-colors hover:bg-destructive hover:text-destructive-foreground"
        >
          <XIcon className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

function VibeScreenshotTile({
  environmentId,
  image,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly image: VibeItemImage;
  readonly onOpen: () => void;
}) {
  const resource = useMemo(
    () => ({ _tag: "attachment" as const, attachmentId: image.attachmentId }),
    [image.attachmentId],
  );
  const url = useAssetUrl(environmentId, resource);
  if (!url) {
    return (
      <div className="flex aspect-video w-full shrink-0 items-center justify-center rounded-xl border border-border/80 bg-muted/40 text-xs text-muted-foreground">
        <ImageIcon className="size-4 opacity-50" />
      </div>
    );
  }
  const label = image.title ?? "Screenshot";
  const thumbUrl = displayAssetThumbnailUrl(url, "tile");
  return (
    <button
      type="button"
      aria-label={`Preview ${label}`}
      onClick={onOpen}
      className="group relative flex w-full flex-col overflow-hidden rounded-xl border border-border/80 bg-muted/30 text-left transition-colors hover:border-primary/40 focus-visible:outline-2 focus-visible:outline-ring"
    >
      <div
        data-testid="vibe-attachment-media"
        className="aspect-video w-full shrink-0 overflow-hidden bg-muted/40"
      >
        <img
          src={thumbUrl}
          alt=""
          loading="lazy"
          decoding="async"
          onLoad={() => markDisplayedImage(thumbUrl)}
          className={cn(
            "size-full",
            image.source === "display_image"
              ? "object-contain"
              : "object-cover transition-transform group-hover:scale-[1.02]",
          )}
        />
      </div>
      {image.title ? (
        <div className="w-full shrink-0 truncate border-t border-border/70 bg-card/95 px-2.5 py-1.5 text-caption text-muted-foreground">
          {image.title}
        </div>
      ) : null}
    </button>
  );
}

const detailActionButtonBaseClass = cn(
  VIBE_DETAIL_ACTION_CONTROL_CLASS,
  "transition-[color,background-color,border-color,box-shadow]",
);
const detailActionPrimarySkyClass = cn(
  detailActionButtonBaseClass,
  "border-sky-600/25 bg-sky-500/10 text-sky-700 [:hover,[data-pressed]]:border-sky-600/40 [:hover,[data-pressed]]:bg-sky-500/18 [:active,[data-pressed]]:bg-sky-500/22 dark:border-sky-400/30 dark:bg-sky-400/12 dark:text-sky-300 dark:[:hover,[data-pressed]]:border-sky-400/45 dark:[:hover,[data-pressed]]:bg-sky-400/20 dark:[:active,[data-pressed]]:bg-sky-400/25",
);
const detailActionPrimaryEmeraldClass = cn(
  detailActionButtonBaseClass,
  "border-emerald-600/25 bg-emerald-500/10 text-emerald-700 [:hover,[data-pressed]]:border-emerald-600/40 [:hover,[data-pressed]]:bg-emerald-500/18 [:active,[data-pressed]]:bg-emerald-500/22 dark:border-emerald-400/30 dark:bg-emerald-400/12 dark:text-emerald-300 dark:[:hover,[data-pressed]]:border-emerald-400/45 dark:[:hover,[data-pressed]]:bg-emerald-400/20 dark:[:active,[data-pressed]]:bg-emerald-400/25",
);
const detailActionNeutralClass = cn(
  detailActionButtonBaseClass,
  "border-border/80 bg-secondary text-foreground [:hover,[data-pressed]]:border-border [:hover,[data-pressed]]:bg-accent [:active,[data-pressed]]:bg-accent/80 dark:border-border/65 dark:[:hover,[data-pressed]]:border-border",
);

function VibeReviewCard({
  environmentId,
  markdownCwd,
  review,
  defaultExpanded,
  waitsForComputer,
  canAccept,
  acceptDisabledReason,
  acceptTooltip,
  onAcceptReview,
}: {
  readonly environmentId: EnvironmentId;
  readonly markdownCwd: string | undefined;
  readonly review: VibeReview;
  readonly defaultExpanded: boolean;
  /** The round is open only because its ticket waits for a busy computer. */
  readonly waitsForComputer: boolean;
  readonly canAccept: boolean;
  readonly acceptDisabledReason?: string | null | undefined;
  readonly acceptTooltip?: string | undefined;
  readonly onAcceptReview?: ((review: VibeReview) => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const bodyId = useId();
  const hasSummary = (review.summary?.trim().length ?? 0) > 0;
  const hasGrades = review.grades.length > 0;
  const checks = review.evidence?.checks ?? review.reportedChecks;
  const ownerAttestations = review.evidence?.ownerAttestations;
  const hasBodyContent =
    hasSummary ||
    hasGrades ||
    Boolean(checks?.length || review.ciReceipts?.length || ownerAttestations?.length);
  const isExpanded = hasBodyContent && expanded;
  const lowest = lowestVibeGrade(review.grades);
  const reviewThreadRef = useMemo(
    () => scopeThreadRef(environmentId, review.reviewerThreadId),
    [environmentId, review.reviewerThreadId],
  );
  const acceptEligible =
    canAccept &&
    onAcceptReview !== undefined &&
    hasGrades &&
    review.status !== "invalid" &&
    (waitsForComputer || (review.status !== "running" && review.status !== "paused"));

  const statusLabel = waitsForComputer
    ? "waiting"
    : review.status === "invalid"
      ? "interrupted"
      : review.status;
  const statusIcon = waitsForComputer ? (
    <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
  ) : review.status === "passed" ? (
    <CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-500" aria-hidden="true" />
  ) : review.status === "paused" ? (
    <AlertTriangleIcon className="size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
  ) : review.status === "invalid" ? (
    <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
  ) : review.status === "failed" ? (
    <XCircleIcon className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
  ) : null;

  const headerContent = (
    <>
      {statusIcon}
      <span
        className={cn(
          "min-w-0 wrap-anywhere",
          review.status === "invalid" && "text-muted-foreground",
        )}
      >
        Round {review.round} · {statusLabel}
        {review.status === "invalid" && !hasGrades ? " (not counted)" : ""}
        {lowest ? ` (min ${lowest} / target ${review.targetGrade})` : ""}
      </span>
      <VibeFastModeBadge
        fast={review.fastMode === true}
        inherited={false}
        description="Fast review: this round was graded statically, without test runs"
      />
    </>
  );

  return (
    <div className="flex flex-col rounded-xl border border-border/80 bg-background/70 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2.5">
        {hasBodyContent ? (
          <button
            type="button"
            aria-expanded={isExpanded}
            aria-controls={isExpanded ? bodyId : undefined}
            onClick={() => setExpanded((prev) => !prev)}
            className="flex min-w-0 flex-[1_1_10rem] items-center gap-1.5 rounded-sm text-left font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            {isExpanded ? (
              <ChevronDownIcon
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            ) : (
              <ChevronRightIcon
                className="size-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            )}
            {headerContent}
          </button>
        ) : (
          <div className="flex min-w-0 flex-[1_1_10rem] items-center gap-1.5 text-left font-medium text-foreground">
            {headerContent}
          </div>
        )}
        <div className="flex shrink-0 items-center gap-2">
          {acceptEligible ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    className="inline-flex rounded-md focus-visible:outline-2 focus-visible:outline-ring"
                    tabIndex={acceptDisabledReason ? 0 : undefined}
                    aria-label={
                      acceptDisabledReason
                        ? `Accept Round ${review.round} unavailable: ${acceptDisabledReason}`
                        : undefined
                    }
                  />
                }
              >
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={Boolean(acceptDisabledReason)}
                  className={cn(
                    detailActionPrimaryEmeraldClass,
                    VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                  )}
                  onClick={() => onAcceptReview(review)}
                >
                  <CheckCircle2Icon className="size-3" aria-hidden="true" />
                  Accept
                </Button>
              </TooltipTrigger>
              {acceptDisabledReason || acceptTooltip ? (
                <TooltipPopup>{acceptDisabledReason ?? acceptTooltip}</TooltipPopup>
              ) : null}
            </Tooltip>
          ) : null}
          {review.reviewerThreadExists !== false ? (
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(reviewThreadRef)}
              className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-primary hover:underline"
            >
              Review chat
              <ExternalLinkIcon className="size-3" aria-hidden="true" />
            </Link>
          ) : review.status === "running" ? (
            <span className="inline-flex shrink-0 items-center text-caption text-muted-foreground">
              Starting review…
            </span>
          ) : null}
        </div>
      </div>

      {isExpanded ? (
        <div id={bodyId} className="flex flex-col gap-2.5 border-t border-border/60 p-3">
          {checks?.length ? (
            <ul
              aria-label="Reported checks"
              className="space-y-1 text-xs leading-relaxed text-foreground"
            >
              {checks.map((check) => (
                <li
                  key={check.criterion}
                  className={
                    check.status === "waived" ? "text-amber-600 dark:text-amber-400" : undefined
                  }
                >
                  {vibeCheckLabel(check, review.ciReceipts)}
                </li>
              ))}
            </ul>
          ) : null}
          {review.ciReceipts?.length ? (
            <ul aria-label="Attested CI receipts" className="min-w-0 space-y-1 text-xs">
              {review.ciReceipts.map(({ criterion, keySha256 }) => (
                <li
                  key={criterion}
                  className="flex flex-wrap items-baseline gap-x-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 wrap-anywhere"
                >
                  <strong className="font-medium text-foreground">Attested CI · {criterion}</strong>
                  <span className="text-muted-foreground">
                    Ed25519 key <code>{keySha256.slice(0, 12)}</code>
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {ownerAttestations?.length ? (
            <ul aria-label="Owner attestations" className="min-w-0 space-y-1 text-xs">
              {ownerAttestations.map((entry) => (
                <li
                  key={`${entry.criterion}:${entry.commit}`}
                  className="space-y-0.5 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 wrap-anywhere"
                >
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <strong className="font-medium text-foreground">
                      Owner attested · {entry.criterion}
                    </strong>
                    <span className="text-muted-foreground">
                      <RedactedInlineText text={entry.attestedBy} /> ·{" "}
                      <time dateTime={entry.attestedAt}>
                        {ownerAttestedAtFormat.format(new Date(entry.attestedAt))}
                      </time>{" "}
                      · <code>{entry.commit.slice(0, 12)}</code>
                    </span>
                  </div>
                  <p className="text-muted-foreground">
                    <RedactedInlineText text={entry.note} />
                  </p>
                </li>
              ))}
            </ul>
          ) : null}
          {hasSummary && review.summary ? (
            <div className="min-w-0 rounded-lg border border-border/50 bg-muted/20 px-2.5 py-2 text-xs leading-relaxed text-muted-foreground">
              <ChatMarkdown
                text={review.summary}
                cwd={markdownCwd}
                environmentId={environmentId}
                threadRef={reviewThreadRef}
                lineBreaks
                minSemanticHeadingLevel={4}
                className="chat-markdown-compact text-xs leading-relaxed text-muted-foreground"
              />
            </div>
          ) : null}
          {hasGrades ? (
            <div className="flex flex-col gap-2">
              {review.grades.map((entry) => {
                const meets = vibeGradeMeetsTarget(entry.grade, review.targetGrade);
                const hasFindings = entry.findings.trim().length > 0;
                return (
                  <div
                    key={entry.discipline}
                    className="rounded-lg border border-border/60 bg-muted/35 px-2.5 py-2"
                  >
                    <div className="flex items-center justify-between gap-2 font-medium">
                      <span className="min-w-0 wrap-anywhere">{entry.discipline}</span>
                      <span
                        className={cn(
                          "shrink-0 rounded-md px-1.5 py-0.5 font-mono text-caption font-semibold",
                          meets
                            ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                            : "bg-amber-500/15 text-amber-800 dark:text-amber-300",
                        )}
                      >
                        {entry.grade}
                      </span>
                    </div>
                    {hasFindings ? (
                      <div className="mt-1.5 min-w-0 text-caption leading-relaxed text-muted-foreground">
                        <ChatMarkdown
                          text={entry.findings}
                          cwd={markdownCwd}
                          environmentId={environmentId}
                          threadRef={reviewThreadRef}
                          lineBreaks
                          minSemanticHeadingLevel={4}
                          className="chat-markdown-compact text-caption leading-relaxed text-muted-foreground"
                        />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const SCREENSHOT_PAGE_SIZE = 4;
const ACTIVITY_PAGE_SIZE = 10;

const metadataTriggerClass =
  "w-auto min-w-0 max-w-full flex-[1_1_8rem] text-xs md:pointer-fine:w-28 md:pointer-fine:flex-none";
const metadataPopupClass = "max-w-[min(20rem,var(--available-width))]";
const metadataOptionClass = "wrap-anywhere";

function MobileDetailFocusTrap({ panelRef }: { panelRef: RefObject<HTMLElement | null> }) {
  useModalFocusTrap(panelRef);
  return null;
}

/** Why a reviewed item went back to finish its merge, for its Merge resolution section. */
function mergeResolutionHeadline(
  resolution: Pick<NonNullable<VibeItem["mergeResolution"]>, "source" | "targetBranch">,
): string {
  const target = resolution.targetBranch ? ` into ${resolution.targetBranch}` : "";
  switch (resolution.source) {
    case "release-kickback":
      return `Sent back by the Merge Agent to finish its merge${target}.`;
    case "merge-conflict":
      return `Merging${target} conflicted.`;
    case "merge-failed":
      return `The merge${target} failed.`;
  }
}

export function VibeItemDetailPanel({
  environmentId,
  workspaceRoot,
  item,
  onKeepWorktreeChange,
  savingRetention,
  nowMs,
  activationHold,
  stuckWait,
  onUnblock,
  onEditMergeAfter,
  onEditContainedIn,
  onEditMergeGroup,
  onMergeAnyway,
  canContinueAnyway = false,
  acceptHold,
  releaseApproval = "auto",
  targetBranch,
  activeMergeCount = 0,
  activeDeployCount = 0,
  autoDequeue,
  slotsFull,
  capacityLabel,
  addSlotOffer,
  swappableActiveItems,
  onEnableAutoDequeue,
  notes: snapshotNotes,
  reviews: snapshotReviews,
  recentReleases,
  heldDeployReleaseIds,
  tagStyles,
  allowedTags,
  roleModelConfig,
  onSwitchModel,
  hostResources,
  hostResourceStates,
  deviceHardware,
  deviceLabel,
  mobileLayoutOverride,
  onOpenRelease,
  onOpenDeployHistory,
  fallbackFocus,
  returnFocus,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot?: string | undefined;
  readonly item: VibeItem;
  readonly onKeepWorktreeChange?: ((keep: boolean) => void) | undefined;
  readonly savingRetention?: boolean;
  /** The board's clock. Set only while the item shows a time that moves. */
  readonly nowMs?: number | undefined;
  readonly activationHold?: string | null;
  /** Set while nothing on the board will end this item's wait by itself. */
  readonly stuckWait?: VibeStuckCardWait | undefined;
  readonly onUnblock?: VibeUnblockHandler | undefined;
  /** Opens "Merge after…". Absent when this ticket has no merge that can be held. */
  readonly onEditMergeAfter?: ((trigger: HTMLElement) => void) | undefined;
  /** Opens the "Contained in" dialog. Absent when this ticket cannot be marked right now. */
  readonly onEditContainedIn?: ((trigger: HTMLElement) => void) | undefined;
  /** Opens "Merge together…". Absent when this ticket cannot merge together with others. */
  readonly onEditMergeGroup?: ((trigger: HTMLElement) => void) | undefined;
  /** Asks to merge this held ticket without waiting. Absent when this board cannot. */
  readonly onMergeAnyway?: ((held: VibeMergeHeldItem, trigger: HTMLElement) => void) | undefined;
  /** Whether this board's computer lets the owner go on without what a ticket waits for. */
  readonly canContinueAnyway?: boolean | undefined;
  readonly acceptHold?: string | null;
  readonly releaseApproval?: VibeReleaseApprovalMode | undefined;
  readonly targetBranch?: string | null | undefined;
  readonly activeMergeCount?: number | undefined;
  readonly activeDeployCount?: number | undefined;
  readonly autoDequeue?: boolean | undefined;
  readonly slotsFull?: boolean | undefined;
  readonly capacityLabel?: string | undefined;
  /** "Add a slot and start" in the slots-full Start menu; absent when the board cannot use one. */
  readonly addSlotOffer?: VibeAddSlotOffer | null | undefined;
  readonly swappableActiveItems?:
    | ReadonlyArray<Pick<VibeItem, "itemId" | "title" | "status">>
    | undefined;
  readonly onEnableAutoDequeue?: (() => void) | undefined;
  readonly notes: ReadonlyArray<VibeNote>;
  readonly reviews: ReadonlyArray<VibeReview>;
  readonly recentReleases?: ReadonlyArray<VibeReleaseHistoryEntry> | undefined;
  /** Failed deploys this item holds on the board; deleting it then abandons them. */
  readonly heldDeployReleaseIds?: ReadonlyArray<VibeReleaseHistoryEntry["releaseId"]> | undefined;
  readonly tagStyles?: VibeTagStylesMap | undefined;
  readonly allowedTags?: ReadonlyArray<VibeTag> | null | undefined;
  readonly roleModelConfig?: VibeItemRoleModelConfig | undefined;
  /** Opens the switch for a ticket that ran out of usage. */
  readonly onSwitchModel?: ((trigger: HTMLElement) => void) | undefined;
  readonly hostResources?: ReadonlyArray<VibeHostResourceConfig> | undefined;
  readonly hostResourceStates?: ReadonlyArray<VibeHostResourceState> | undefined;
  readonly deviceHardware?: VibeDeviceHardwareSummary | null | undefined;
  readonly deviceLabel?: string | undefined;
  /** Keeps the detail surface in place while Release is above it. */
  readonly mobileLayoutOverride?: boolean | undefined;
  readonly onOpenDeployHistory?:
    | ((resolveTarget: () => HTMLButtonElement | null) => void)
    | undefined;
  readonly onOpenRelease?: ((resolveTarget: () => HTMLButtonElement | null) => void) | undefined;
  readonly fallbackFocus?: RefObject<HTMLElement | null>;
  readonly returnFocus?: () => HTMLElement | null;
  readonly onClose: () => void;
}) {
  const [title, setTitle] = useState(item.title);
  const [description, setDescription] = useState(item.description);
  const [editingBrief, setEditingBrief] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState(false);
  const [scheduleDraft, setScheduleDraft] = useState<VibeScheduleDraft>(() =>
    vibeScheduleToDraft(item.schedule, Date.now()),
  );
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [savingResources, setSavingResources] = useState(false);
  const [showCuratedTags, setShowCuratedTags] = useState(false);
  const [saving, setSaving] = useState(false);
  type PauseDecisionTracker = {
    readonly itemId: VibeItem["itemId"];
    readonly pauseId: string;
    readonly decision: "resume" | "cancel";
    readonly source: "review" | "release";
    readonly reviewRound: number;
  };
  const [pauseDecision, setPauseDecision] = useState<PauseDecisionTracker | null>(null);
  const pauseDecisionRef = useRef<(PauseDecisionTracker & { announcedResumed: boolean }) | null>(
    null,
  );
  const prevCancellingRef = useRef<{
    readonly itemId: VibeItem["itemId"];
    readonly pauseId: string;
    readonly cancelling: boolean;
  } | null>(null);
  const diffRequestSeq = useRef(0);
  const [decisionStatus, setDecisionStatus] = useState("");
  const [expandedDiff, setExpandedDiff] = useState<{
    readonly itemId: VibeItem["itemId"];
    readonly pauseId: string;
  } | null>(null);
  const [diff, setDiff] = useState<{
    readonly itemId: VibeItem["itemId"];
    readonly pauseId: string;
    readonly result?: VibeReviewerEditDiff;
    readonly error?: string;
    readonly stale?: boolean;
  } | null>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  /** Set after Cancel merge succeeds; focus moves to Retry merge once the item shows it. */
  const focusRetryAfterCancel = useRef(false);
  const inspectButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const titleFocus = useRef<HTMLHeadingElement>(null);
  // Capture the triggering element before child Sheet layout effects apply initialFocus,
  // and update it in useLayoutEffect on item switches without mutating state during render.
  const [initialOpener] = useState<HTMLElement | null>(() => captureOpenerElement());
  const openerRef = useRef<{
    readonly itemId: VibeItem["itemId"];
    readonly element: HTMLElement | null;
  } | null>(null);
  useLayoutEffect(() => {
    if (openerRef.current === null) {
      openerRef.current = { itemId: item.itemId, element: initialOpener };
    } else if (openerRef.current.itemId !== item.itemId) {
      openerRef.current = { itemId: item.itemId, element: captureOpenerElement() };
    }
  }, [initialOpener, item.itemId]);
  const mobileLayout = useIsMobile();
  const isMobile = mobileLayoutOverride ?? mobileLayout;
  const resolveFinalFocus = useCallback((): HTMLElement | false => {
    const openerElement =
      openerRef.current !== null
        ? openerRef.current.itemId === item.itemId
          ? openerRef.current.element
          : null
        : initialOpener;
    const candidates = [
      returnFocus?.(),
      openerElement,
      document.getElementById(vibeItemCardFocusId(item.itemId)),
      fallbackFocus?.current,
    ];
    return (
      candidates.find(
        (element): element is HTMLElement =>
          element instanceof HTMLElement &&
          element.isConnected &&
          !element.closest("[hidden]") &&
          element.getClientRects().length > 0,
      ) ?? false
    );
  }, [fallbackFocus, initialOpener, item.itemId, returnFocus]);
  const resolveFinalFocusRef = useLatestRef(resolveFinalFocus);
  useEffect(() => {
    if (!isMobile) return;
    return () => {
      // Fallback only when the panel actually unmounts without Dialog's finalFocus hook,
      // not when resizing from mobile Dialog to desktop aside while still mounted.
      queueMicrotask(() => {
        if (mountedRef.current || document.activeElement !== document.body) return;
        const target = resolveFinalFocusRef.current();
        if (target) target.focus();
      });
    };
  }, [isMobile]);
  const [decisionError, setDecisionError] = useState<{
    readonly itemId: VibeItem["itemId"];
    readonly pauseId: string;
    readonly message: string;
  } | null>(null);
  const [uploadingAttachments, setUploadingAttachments] = useState(false);
  const uploadingAttachmentsRef = useRef(false);
  const activeItemIdRef = useRef(item.itemId);
  const mountedRef = useRef(true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmCancelMerge, setConfirmCancelMerge] = useState(false);
  // Delete is confirmed in the footer, far below the shared error banner, so its
  // progress and rejection stay beside the footer action.
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteConfirmButtonRef = useRef<HTMLButtonElement>(null);
  const restoreDeleteFocusRef = useRef(false);
  const deleteHistoryButtonRef = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  const contentRegionRef = useRef<HTMLDivElement>(null);
  const lightboxRef = useRef<VibeLightboxHostHandle | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const inspectReleaseButtonRef = useRef<HTMLButtonElement>(null);
  const deployHistoryButtonRef = useRef<HTMLButtonElement>(null);
  const markDeployedButtonRef = useRef<HTMLButtonElement | null>(null);
  const [markDeployedEntry, setMarkDeployedEntry] = useState<VibeReleaseHistoryEntry | null>(null);
  // The button goes away once the deploy is recorded, so focus moves on to its neighbour.
  const bindMarkDeployedButton = useCallback((button: HTMLButtonElement | null) => {
    markDeployedButtonRef.current = button;
    return () => {
      markDeployedButtonRef.current = null;
      if (button !== null && document.activeElement === button) {
        deployHistoryButtonRef.current?.focus({ preventScroll: true });
      }
    };
  }, []);
  const setPanelRef = useCallback((node: HTMLElement | null) => {
    panelRef.current = node;
  }, []);
  const isCompactMobileViewer = useMediaQuery(COMPACT_MOBILE_IMAGE_VIEWER_MEDIA_QUERY);
  const openExpandedImage = useCallback((preview: ExpandedImagePreview) => {
    lightboxRef.current?.open(preview);
  }, []);
  const [pendingAcceptReview, setPendingAcceptReview] = useState<VibeReview | "latest" | null>(
    null,
  );
  const [visibleScreenshotCount, setVisibleScreenshotCount] = useState(SCREENSHOT_PAGE_SIZE);
  const lastScreenshotScrollLoadCountRef = useRef<number | null>(null);
  const [visibleNoteCount, setVisibleNoteCount] = useState(ACTIVITY_PAGE_SIZE);
  const [expandedInterruptRollups, setExpandedInterruptRollups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [clockNowMs, setClockNowMs] = useState(() => Date.now());
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeItemIdRef.current = item.itemId;
    diffRequestSeq.current += 1;
    uploadingAttachmentsRef.current = false;
    setUploadingAttachments(false);
    setSaving(false);
    pauseDecisionRef.current = null;
    setPauseDecision(null);
    prevCancellingRef.current = null;
    setDiff(null);
    setExpandedDiff(null);
    setDecisionError(null);
    setDecisionStatus("");
    setPendingAcceptReview(null);
    lightboxRef.current?.close();
  }, [item.itemId]);

  useEffect(() => {
    setTitle(item.title);
    setDescription(item.description);
    setEditingBrief(false);
    setEditingSchedule(false);
    setScheduleDraft(vibeScheduleToDraft(item.schedule, Date.now()));
    setConfirmDelete(false);
    setDeleteError(null);
    setError(null);
    setVisibleScreenshotCount(SCREENSHOT_PAGE_SIZE);
    lastScreenshotScrollLoadCountRef.current = null;
    setVisibleNoteCount(ACTIVITY_PAGE_SIZE);
    setExpandedInterruptRollups(new Set());
  }, [item.itemId, item.title, item.description]);

  useEffect(() => {
    setClockNowMs(Date.now());
    const timer = window.setInterval(() => setClockNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [item.itemId]);

  const updateItem = useAtomCommand(vibeEnvironment.updateItem, { reportFailure: false });
  const moveItem = useAtomCommand(vibeEnvironment.moveItem, { reportFailure: false });
  const deleteItem = useAtomCommand(vibeEnvironment.deleteItem, { reportFailure: false });
  const cancelMerge = useAtomCommand(vibeEnvironment.cancelMerge, { reportFailure: false });
  const liftMergeAfter = useAtomCommand(vibeEnvironment.liftMergeAfter, { reportFailure: false });
  const setContainedIn = useAtomCommand(vibeEnvironment.setContainedIn, { reportFailure: false });
  const clearMergeGroup = useAtomCommand(vibeEnvironment.clearMergeGroup, { reportFailure: false });
  const decideReviewerEdit = useAtomCommand(vibeEnvironment.decideReviewerEdit, {
    reportFailure: false,
  });
  const inspectReviewerEdit = useAtomCommand(vibeEnvironment.inspectReviewerEdit, {
    reportFailure: false,
  });
  const retryItem = useAtomCommand(vibeEnvironment.retryItem, { reportFailure: false });
  const requeueItem = useAtomCommand(vibeEnvironment.requeueItem, { reportFailure: false });
  const startItem = useAtomCommand(vibeEnvironment.startItem, { reportFailure: false });
  const clearMergeWait = useAtomCommand(vibeEnvironment.clearMergeWait, { reportFailure: false });
  const steerItem = useAtomCommand(vibeEnvironment.steerItem, { reportFailure: false });
  const acceptItem = useAtomCommand(vibeEnvironment.acceptItem, { reportFailure: false });
  const shipRelease = useAtomCommand(vibeEnvironment.shipRelease, { reportFailure: false });
  const rejectReleaseItem = useAtomCommand(vibeEnvironment.rejectReleaseItem, {
    reportFailure: false,
  });
  const revokeResourceLease = useAtomCommand(vibeEnvironment.revokeResourceLease, {
    reportFailure: false,
  });
  const detailActionGuard = usePendingActionGuard();
  const revokeLeaseGuard = usePendingActionGuard();
  const [continueAnywayWait, setContinueAnywayWait] = useState<VibeItemWait | null>(null);
  const continueAnywayTriggerRef = useRef<HTMLElement | null>(null);

  const itemActiveLeases = useMemo<ReadonlyArray<VibeResourceLeaseEntry>>(() => {
    if (!hostResourceStates || hostResourceStates.length === 0) return [];
    const leases: Array<VibeResourceLeaseEntry> = [];
    for (const resource of hostResourceStates) {
      for (const holder of resource.holders) {
        if (holder.itemId === item.itemId) leases.push(holder);
      }
      for (const waiter of resource.queue) {
        if (waiter.itemId === item.itemId) leases.push(waiter);
      }
    }
    return leases;
  }, [hostResourceStates, item.itemId]);

  const imagesAtom = useMemo(
    () => vibeEnvironment.itemImages({ environmentId, input: { itemId: item.itemId } }),
    [environmentId, item.itemId],
  );
  const imagesResult = useAtomValue(imagesAtom);
  const [hydratedDetailState, setHydratedDetailState] = useState<HydratedVibeItemDetail | null>(
    null,
  );
  const shouldHydrateDetail = item.status === "done" || item.status === "ready-to-release";
  const hydratedDetail =
    shouldHydrateDetail && hydratedDetailState?.itemId === item.itemId ? hydratedDetailState : null;
  const notes =
    hydratedDetail && hydratedDetail.notes.length >= snapshotNotes.length
      ? hydratedDetail.notes
      : snapshotNotes;
  const reviews =
    hydratedDetail &&
    hydratedDetail.reviews.length >= snapshotReviews.length &&
    hydratedDetail.reviews.length > 0
      ? hydratedDetail.reviews
      : snapshotReviews;
  const images = useMemo(() => {
    const raw = Option.getOrNull(AsyncResult.value(imagesResult))?.images ?? [];
    const manualIds = new Set(item.attachments?.map((attachment) => attachment.id));
    const seen = new Set<string>();
    return raw
      .filter((image) => {
        if (manualIds.has(image.attachmentId) || seen.has(image.attachmentId)) return false;
        seen.add(image.attachmentId);
        return true;
      })
      .toSorted((left, right) => {
        const rightMs = Date.parse(right.createdAt);
        const leftMs = Date.parse(left.createdAt);
        if (!Number.isNaN(rightMs) && !Number.isNaN(leftMs) && rightMs !== leftMs) {
          return rightMs - leftMs;
        }
        return right.createdAt.localeCompare(left.createdAt);
      });
  }, [imagesResult, item.attachments]);

  const canEditBrief = item.status === "queued";
  // A vetoed hold is parked: Escalate or Reinstate in Deploy recovery resumes it.
  const holdVetoed = vibeItemHoldVetoed(item);
  const awaitsRedeploy = vibeRecoveryAwaitsRedeploy(item);
  const containedIn = vibeContainedIn(item);
  const canStartNow =
    item.status === "queued" && !holdVetoed && !isVibeContained(item) && !isVibeItemWaiting(item);
  const canReturnToQueue =
    item.status === "working" ||
    item.status === "reviewing" ||
    item.status === "waiting-resource" ||
    item.status === "waiting-merge";
  const awaitsReviewerEdit = vibeItemAwaitsReviewerEditDecision(item);
  const editPause =
    awaitsReviewerEdit && item.attention
      ? (item.attention.reviewerEditPause ?? {
          id: item.attention.at,
          cancelling: false,
          verificationFailed: undefined,
          source: item.releaseDecision === "approved" ? "release" : "review",
        })
      : null;
  const pauseId = editPause?.id;
  const decisionBusy =
    pauseDecision !== null &&
    pauseDecision.itemId === item.itemId &&
    pauseDecision.pauseId === pauseId;
  const currentDiff =
    diff !== null && diff.itemId === item.itemId && diff.pauseId === pauseId ? diff : null;
  const diffExpanded =
    editPause !== null &&
    expandedDiff !== null &&
    expandedDiff.itemId === item.itemId &&
    expandedDiff.pauseId === pauseId;
  const currentDecisionError =
    decisionError !== null &&
    decisionError.itemId === item.itemId &&
    decisionError.pauseId === pauseId
      ? decisionError
      : null;
  const diffPending =
    currentDiff !== null && !currentDiff.result && !currentDiff.error && !currentDiff.stale;
  useEffect(() => {
    if (currentDiff?.stale && !saving && !decisionBusy) refreshButton.current?.focus();
  }, [currentDiff?.stale, decisionBusy, saving]);
  const cancelled = item.attention?.kind === "reviewer-edit-cancelled";
  const commitBlocked = vibeItemHasBlockedCheckoutCommit(item);
  // Retry puts contained work that never passed a review back in the queue, so no merge is blocked.
  const mergeBlocked =
    item.status === "needs-you" &&
    item.attention?.kind === "merge-blocked" &&
    !isVibeContainedUnreviewedBroken(item);
  useEffect(() => {
    const prev = prevCancellingRef.current;
    const cancelling = editPause?.cancelling === true;
    if (
      prev !== null &&
      pauseId !== undefined &&
      prev.itemId === item.itemId &&
      prev.pauseId === pauseId &&
      prev.cancelling &&
      !cancelling
    ) {
      pauseDecisionRef.current = null;
      setPauseDecision(null);
    }
    prevCancellingRef.current =
      pauseId !== undefined ? { itemId: item.itemId, pauseId, cancelling } : null;
  }, [editPause?.cancelling, item.itemId, pauseId]);
  useEffect(() => {
    const pending = pauseDecisionRef.current;
    if (pending === null || pending.itemId !== item.itemId || pending.pauseId === pauseId) return;
    const awaitingResumeOutcome =
      pending.decision === "resume" &&
      item.attention === null &&
      (item.pendingCheckoutHandoff === true ||
        (item.pendingCheckoutHandoff === undefined &&
          (pending.source === "release"
            ? item.status === "merging" && item.releaseDecision === "approved"
            : item.status === "reviewing" && item.reviewRound === pending.reviewRound)));
    if (awaitingResumeOutcome) {
      if (!pending.announcedResumed) {
        pending.announcedResumed = true;
        setDecisionStatus("Work resumed with the accepted checkout.");
        titleFocus.current?.focus();
      }
      return;
    }
    pauseDecisionRef.current = null;
    setPauseDecision(null);
    if (cancelled) {
      setDecisionStatus("Attempt cancelled. The checkout was kept and the slot is free.");
      retryButton.current?.focus();
    } else if (commitBlocked) {
      setDecisionStatus(
        "Could not commit the accepted checkout. Fix the issue and retry, or move the item to the end of the queue.",
      );
      retryButton.current?.focus();
    } else if (mergeBlocked) {
      setDecisionStatus(
        "The accepted changes were saved, but the merge could not finish. Review the error and choose Retry merge.",
      );
      retryButton.current?.focus();
    } else if (pauseId) {
      setDecisionStatus("The checkout changed again. Review the new pause before continuing.");
      (inspectButton.current ?? titleFocus.current)?.focus();
    } else if (!pending.announcedResumed) {
      setDecisionStatus("Work resumed with the accepted checkout.");
      titleFocus.current?.focus();
    }
  }, [
    cancelled,
    commitBlocked,
    item.attention,
    item.itemId,
    item.pendingCheckoutHandoff,
    item.releaseDecision,
    item.reviewRound,
    item.status,
    mergeBlocked,
    pauseId,
  ]);
  const pausedReview =
    editPause?.source === "review"
      ? (reviews.find((entry) => entry.round === item.reviewRound && entry.status === "paused") ??
        reviews.find((entry) => entry.round === item.reviewRound))
      : undefined;
  const resumeOutcomeHint =
    editPause === null
      ? ""
      : editPause.source === "release"
        ? item.releaseDecision === "approved"
          ? "Resume anyway accepts the inspected checkout and finishes merging the approved changes."
          : item.releaseDecision === "changes-requested"
            ? "Resume anyway accepts the inspected checkout and sends the merge feedback to the Builder."
            : "Resume anyway accepts the inspected checkout and restarts the merge audit."
        : pausedReview && pausedReview.grades.length > 0
          ? vibeReviewPasses(pausedReview.grades, pausedReview.targetGrade)
            ? "Resume anyway accepts the inspected checkout and advances the passing review."
            : "Resume anyway accepts the inspected checkout and sends the review findings to the Builder."
          : "Resume anyway accepts the inspected checkout and returns to the Builder to verify the work again before a fresh review.";
  // Two pauses need another button than Retry: an open question, and a recovery with no way on.
  const canRetry =
    item.attention !== null &&
    editPause === null &&
    item.attention.kind !== "owner-question" &&
    !item.deployRecovery?.capacityHold &&
    item.deployRecovery?.targetBranch !== null &&
    !holdVetoed;
  const canAcceptAsIs = canAcceptVibeItem(item);
  const effectiveAcceptHold = acceptHold !== undefined ? acceptHold : activationHold;
  const acceptHeld = isVibeItemAcceptHeld(item, effectiveAcceptHold);
  const recoveryReason = item.deployRecovery?.reason;
  const displayBrief =
    recoveryReason && item.description.startsWith(recoveryReason + "\n\n")
      ? item.description.slice(recoveryReason.length + 2)
      : item.description;
  const hasKnownStatus = isKnownVibeItemStatus(item.status);
  const canEditAttachments = hasKnownStatus && item.status !== "done";
  const canDelete =
    hasKnownStatus && !vibeItemHoldsAgentSlot(item.status) && !editPause?.cancelling;
  const canCancelMerge = item.status === "merging";
  const mergeTarget =
    item.deployRecovery?.targetBranch ?? targetBranch ?? item.baseBranch ?? "its branch";
  const heldDeployLabels = useMemo(
    () =>
      (heldDeployReleaseIds ?? []).map((releaseId) => {
        const version = recentReleases?.find(
          (entry) => entry.releaseId === releaseId,
        )?.releaseVersion;
        return version ?? `merge ${releaseId.slice(0, 8)}`;
      }),
    [heldDeployReleaseIds, recentReleases],
  );
  /** The failed deploy this item repairs, while the owner can still record it as deployed. */
  const markableRelease =
    item.deployRecovery && !item.deployRecovery.capacityHold && item.status !== "done"
      ? recentReleases?.find(
          (entry) => entry.releaseId === item.deployRecovery?.releaseId && entry.canMarkDeployed,
        )
      : undefined;
  const abandonsDeploy = heldDeployLabels.length > 0;
  const deleteConsequence = !item.worktreePath
    ? null
    : item.keepWorktree
      ? abandonsDeploy
        ? "Its worktree and branch are kept."
        : null
      : "Its worktree and branch are removed, including commits that never merged.";
  const latestAcceptableReview = useMemo(
    () => latestAcceptableVibeReview(item, reviews),
    [item, reviews],
  );
  const topAcceptOutcome = useMemo(
    () =>
      describeVibeAcceptOutcome({
        item,
        targetReview: latestAcceptableReview,
        releaseApproval,
        targetBranch,
        activeMergeCount,
        activeDeployCount,
      }),
    [
      activeDeployCount,
      activeMergeCount,
      item,
      latestAcceptableReview,
      releaseApproval,
      targetBranch,
    ],
  );
  const hasInvalidatedGradedReview = useMemo(
    () =>
      reviews.some(
        (entry) =>
          entry.grades.length > 0 &&
          entry.status !== "running" &&
          entry.status !== "paused" &&
          entry.status !== "invalid" &&
          isVibeReviewInvalidatedForAccept(item, entry),
      ),
    [item, reviews],
  );

  const effectivePendingAcceptReview =
    pendingAcceptReview !== null &&
    canAcceptAsIs &&
    (pendingAcceptReview === "latest" || isVibeReviewAcceptable(item, pendingAcceptReview))
      ? pendingAcceptReview
      : null;

  useEffect(() => {
    if (pendingAcceptReview !== null && effectivePendingAcceptReview === null) {
      setPendingAcceptReview(null);
    }
  }, [effectivePendingAcceptReview, pendingAcceptReview]);

  async function handleStartNow(
    replaceItem?: Pick<VibeItem, "itemId" | "title">,
    addSlotFrom?: number,
  ) {
    if (activationHold) return;
    await detailActionGuard.run("start", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await startItem({
          environmentId,
          input: {
            itemId: item.itemId,
            ...(replaceItem ? { replaceItemId: replaceItem.itemId } : {}),
            ...(addSlotFrom !== undefined ? { addSlotFrom } : {}),
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not start this item (make sure the board is enabled and an agent slot is free).",
          );
        } else {
          toastManager.add({
            type: "success",
            title: `Starting "${item.title}"`,
            description: describeVibeStart(item, replaceItem, addSlotFrom),
          });
        }
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleConfirmAccept(target: VibeReview | "latest") {
    const ineligibilityReason = getVibeItemAcceptIneligibilityReason(item);
    if (ineligibilityReason !== null) {
      setPendingAcceptReview(null);
      setError(ineligibilityReason);
      return;
    }
    const review = target === "latest" ? latestAcceptableReview : target;
    if (review !== null && !isVibeReviewAcceptable(item, review)) {
      setPendingAcceptReview(null);
      setError(
        `Review round ${review.round} cannot be accepted because it occurred before or at a merge conflict, deployment error, or failed merge check.`,
      );
      return;
    }
    await detailActionGuard.run("accept", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await acceptItem({
          environmentId,
          input: {
            itemId: item.itemId,
            ...(review ? { reviewId: review.reviewId } : {}),
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setPendingAcceptReview(null);
          setError(
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not accept this item.",
          );
        } else {
          setPendingAcceptReview(null);
          toastManager.add({
            type: "success",
            title: review ? `Accepted Round ${review.round}` : "Accepted item",
            description:
              result.value.status === "done"
                ? "Marked as Staged."
                : result.value.status === "merging"
                  ? "Approved and merging into the base branch."
                  : "Staged in Merge until approved.",
          });
        }
      } finally {
        setSaving(false);
      }
    });
  }
  const isDirty = title.trim() !== item.title || description !== item.description;
  const badge = statusMeta(item, Boolean(activationHold));
  const itemAttachments = item.attachments ?? [];
  const itemTags = item.tags ?? [];
  const effectiveAllowedTags = useMemo(() => resolveVibeAllowedTags(allowedTags), [allowedTags]);
  const allowedTagByLower = useMemo(
    () => new Map(effectiveAllowedTags.map((tag) => [tag.toLowerCase(), tag])),
    [effectiveAllowedTags],
  );
  const availableCuratedTags = useMemo(() => {
    const present = new Set(itemTags.map((tag) => tag.trim().toLowerCase()));
    return effectiveAllowedTags.filter((tag) => !present.has(tag.toLowerCase()));
  }, [effectiveAllowedTags, itemTags]);
  const markdownCwd = item.worktreePath ?? workspaceRoot;
  const activeThreadRef = useMemo(
    () => (item.workerThreadId ? scopeThreadRef(environmentId, item.workerThreadId) : undefined),
    [environmentId, item.workerThreadId],
  );
  const releaseThreadRef = useMemo(
    () =>
      item.releaseThreadId ? scopeThreadRef(environmentId, item.releaseThreadId) : activeThreadRef,
    [activeThreadRef, environmentId, item.releaseThreadId],
  );
  const orderedNotes = useMemo(() => notes.toReversed(), [notes]);
  const groupedNotes = useMemo(() => groupActivityNotes(orderedNotes), [orderedNotes]);
  const visibleNotes = useMemo(
    () => groupedNotes.slice(0, visibleNoteCount),
    [groupedNotes, visibleNoteCount],
  );
  const workerActivity = useMemo(
    () => formatWorkerActivityPresentation(item, clockNowMs),
    [clockNowMs, item],
  );
  const stalledEscalation = isStalledEscalation(item);
  const consecutiveInterrupts = getConsecutiveInterruptCount(item);
  const workerActivityDetail = formatActivityTimestampDetail(item.lastWorkerActivityAt, clockNowMs);
  const laneUpdatedDetail = formatActivityTimestampDetail(item.updatedAt, clockNowMs);
  const toggleInterruptRollup = useCallback((key: string) => {
    setExpandedInterruptRollups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  async function handleSaveBrief() {
    const trimmed = title.trim();
    if (!trimmed) return;
    await detailActionGuard.run("save-brief", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await updateItem({
          environmentId,
          input: { itemId: item.itemId, title: trimmed, description },
        });
        if (result._tag === "Failure") {
          setError("Could not save changes.");
          return;
        }
        setEditingBrief(false);
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleSaveSchedule() {
    const nowIso = new Date().toISOString();
    const converted = draftToVibeSchedule(scheduleDraft, nowIso);
    if (!converted.ok) {
      setError(converted.error);
      return;
    }
    await detailActionGuard.run("schedule", async () => {
      setSavingSchedule(true);
      setError(null);
      try {
        const result = await updateItem({
          environmentId,
          input: { itemId: item.itemId, schedule: converted.schedule },
        });
        if (result._tag === "Failure") {
          setError("Could not update schedule.");
          return;
        }
        setEditingSchedule(false);
        toastManager.add({
          type: "success",
          title: converted.schedule ? "Schedule saved" : "Schedule cleared",
          description: converted.schedule
            ? "This ticket will trigger automatically on its schedule without duplicating in the queue."
            : "This ticket is no longer scheduled.",
        });
      } finally {
        setSavingSchedule(false);
      }
    });
  }

  async function handleToggleScheduleEnabled() {
    if (!item.schedule) return;
    const nextEnabled = item.schedule.enabled === false;
    const nextSchedule = nextEnabled
      ? { ...item.schedule, enabled: true }
      : { ...item.schedule, enabled: false };
    await detailActionGuard.run("schedule", async () => {
      setSavingSchedule(true);
      setError(null);
      try {
        const result = await updateItem({
          environmentId,
          input: { itemId: item.itemId, schedule: nextSchedule },
        });
        if (result._tag === "Failure") {
          setError(nextEnabled ? "Could not resume schedule." : "Could not pause schedule.");
          return;
        }
        toastManager.add({
          type: "success",
          title: nextEnabled ? "Schedule resumed" : "Schedule paused",
          description: nextEnabled
            ? "Upcoming scheduled runs are enabled."
            : "Automatic scheduled runs are paused until you resume or start manually.",
        });
      } finally {
        setSavingSchedule(false);
      }
    });
  }

  async function handleClearSchedule() {
    await detailActionGuard.run("schedule", async () => {
      setSavingSchedule(true);
      setError(null);
      try {
        const result = await updateItem({
          environmentId,
          input: { itemId: item.itemId, schedule: null },
        });
        if (result._tag === "Failure") {
          setError("Could not clear schedule.");
          return;
        }
        setEditingSchedule(false);
        toastManager.add({
          type: "success",
          title: "Schedule cleared",
          description: "Removed schedule from this ticket.",
        });
      } finally {
        setSavingSchedule(false);
      }
    });
  }

  async function handleRevokeItemLease(leaseId: VibeResourceLeaseId, resourceName: string) {
    await revokeLeaseGuard.run(leaseId, async () => {
      setError(null);
      const result = await revokeResourceLease({
        environmentId,
        input: { projectId: item.projectId, leaseId },
      });
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: `Revoked ${resourceName} reservation`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: `Could not revoke ${resourceName} reservation`,
          description: "Check the device pool and try again.",
        });
      }
    });
  }

  async function handleUpdateRequiredResources(nextResources: ReadonlyArray<VibeResourceEstimate>) {
    await detailActionGuard.run("update-required-resources", async () => {
      setSavingResources(true);
      setError(null);
      try {
        const result = await updateItem({
          environmentId,
          input: {
            itemId: item.itemId,
            requiredResources: [...nextResources],
          },
        });
        if (result._tag === "Failure") {
          setError("Could not update device resource requirements.");
        }
      } finally {
        setSavingResources(false);
      }
    });
  }

  async function handleUpdateMetadata(patch: {
    readonly itemType?: VibeItemType | null;
    readonly priority?: VibeItemPriority | null;
    readonly tags?: ReadonlyArray<VibeTag>;
  }) {
    const key =
      patch.tags !== undefined
        ? "update-tags"
        : patch.priority !== undefined
          ? "update-priority"
          : "update-item-type";
    await detailActionGuard.run(key, async () => {
      setError(null);
      const result = await updateItem({
        environmentId,
        input: { itemId: item.itemId, ...patch },
      });
      if (result._tag === "Failure") {
        setError("Could not update tags.");
      }
    });
  }

  async function handleAddTag(raw: string) {
    const cleaned = raw.trim();
    if (!cleaned || itemTags.length >= VIBE_MAX_TAGS_PER_ITEM) return;
    const canonical = allowedTagByLower.get(cleaned.toLowerCase()) ?? (cleaned as VibeTag);
    if (itemTags.some((existing) => existing.toLowerCase() === canonical.toLowerCase())) {
      return;
    }
    await handleUpdateMetadata({ tags: [...itemTags, canonical] });
  }

  async function handleAddAttachmentFiles(files: ReadonlyArray<File>) {
    if (!canEditAttachments || files.length === 0 || uploadingAttachmentsRef.current) return;
    const remaining = Math.max(0, VIBE_MAX_ITEM_ATTACHMENTS - itemAttachments.length);
    if (remaining === 0) {
      setError(`At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per item.`);
      return;
    }
    const targetItemId = item.itemId;
    uploadingAttachmentsRef.current = true;
    setUploadingAttachments(true);
    setError(null);
    try {
      const { uploads, rejectedReason } = await readImageFilesToUploads(files, remaining, {
        environmentId,
      });
      if (!mountedRef.current || activeItemIdRef.current !== targetItemId) return;
      if (rejectedReason) setError(rejectedReason);
      if (uploads.length === 0) return;
      const result = await updateItem({
        environmentId,
        input: { itemId: targetItemId, addAttachments: [...uploads] },
      });
      if (!mountedRef.current || activeItemIdRef.current !== targetItemId) return;
      if (result._tag === "Failure") {
        setError("Could not add attachment.");
      }
    } catch (err) {
      if (mountedRef.current && activeItemIdRef.current === targetItemId) {
        setError(err instanceof Error ? err.message : "Could not read image file.");
      }
    } finally {
      if (mountedRef.current && activeItemIdRef.current === targetItemId) {
        uploadingAttachmentsRef.current = false;
        setUploadingAttachments(false);
      }
    }
  }

  async function handleRemoveAttachment(attachmentId: string) {
    if (!canEditAttachments || uploadingAttachmentsRef.current) return;
    const targetItemId = item.itemId;
    uploadingAttachmentsRef.current = true;
    setUploadingAttachments(true);
    setError(null);
    try {
      const result = await updateItem({
        environmentId,
        input: { itemId: targetItemId, removeAttachmentIds: [attachmentId] },
      });
      if (!mountedRef.current || activeItemIdRef.current !== targetItemId) return;
      if (result._tag === "Failure") {
        setError("Could not remove attachment.");
      }
    } catch (err) {
      if (mountedRef.current && activeItemIdRef.current === targetItemId) {
        setError(err instanceof Error ? err.message : "Could not remove attachment.");
      }
    } finally {
      if (mountedRef.current && activeItemIdRef.current === targetItemId) {
        uploadingAttachmentsRef.current = false;
        setUploadingAttachments(false);
      }
    }
  }

  function handlePaste(event: ReactClipboardEvent<HTMLElement>) {
    if (event.defaultPrevented || !canEditAttachments) return;
    const files = extractTransferImages(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    void handleAddAttachmentFiles(files);
  }

  function handleDrop(event: ReactDragEvent<HTMLElement>) {
    if (event.defaultPrevented || !canEditAttachments) return;
    const files = readClipboardFiles(event.dataTransfer);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    void handleAddAttachmentFiles(files);
  }

  async function handleClearMergeWait() {
    await detailActionGuard.run("clear-merge-wait", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await clearMergeWait({
          environmentId,
          input: { itemId: item.itemId },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error ? failure.message : "Could not end the wait of this item.",
          );
          return;
        }
        toastManager.add({
          type: "success",
          title: `Ended the wait of "${item.title}"`,
          description: describeVibeEndedWait(item),
        });
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleReturnToQueue() {
    await detailActionGuard.run("return-to-queue", async () => {
      setSaving(true);
      setError(null);
      const shouldPauseAuto = autoDequeue === true;
      try {
        const result = await moveItem({
          environmentId,
          input: {
            itemId: item.itemId,
            beforeItemId: null,
            ...(shouldPauseAuto ? { pauseAutoDequeue: true } : {}),
          },
        });
        if (result._tag === "Failure") {
          setError("Could not return this item to the queue.");
          return;
        }
        if (shouldPauseAuto) {
          const toastId = toastManager.add({
            type: "info",
            title: `Stopped "${item.title}"`,
            description:
              "Returned to queue. Switched dequeue to Manual so Auto won't start another item.",
            ...(onEnableAutoDequeue
              ? {
                  actionProps: {
                    children: "Re-enable Auto",
                    onClick: () => {
                      toastManager.close(toastId);
                      onEnableAutoDequeue();
                    },
                  },
                }
              : {}),
          });
        }
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleInspectReviewerEdit() {
    if (!editPause || editPause.cancelling || saving || decisionBusy) return;
    const targetItemId = item.itemId;
    const targetPauseId = editPause.id;
    const requestSeq = ++diffRequestSeq.current;
    setDecisionError(null);
    setExpandedDiff({ itemId: targetItemId, pauseId: targetPauseId });
    setDiff({ itemId: targetItemId, pauseId: targetPauseId });
    const result = await inspectReviewerEdit({
      environmentId,
      input: { itemId: targetItemId, pauseId: targetPauseId },
    });
    if (
      requestSeq !== diffRequestSeq.current ||
      !mountedRef.current ||
      activeItemIdRef.current !== targetItemId
    ) {
      return;
    }
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setDiff({
        itemId: targetItemId,
        pauseId: targetPauseId,
        error: failure instanceof Error ? failure.message : "Could not read the changes.",
      });
    } else {
      setDiff({ itemId: targetItemId, pauseId: targetPauseId, result: result.value });
    }
  }

  async function handleReviewerEditDecision(decision: "resume" | "cancel") {
    if (
      editPause === null ||
      editPause.cancelling ||
      saving ||
      (pauseDecisionRef.current?.itemId === item.itemId &&
        pauseDecisionRef.current.pauseId === editPause.id)
    ) {
      return;
    }
    const checkoutToken = currentDiff?.result?.checkoutToken;
    if (decision === "resume" && checkoutToken === undefined) return;
    const targetPauseId = editPause.id;
    const targetItemId = item.itemId;
    const itemRef = { itemId: targetItemId, pauseId: targetPauseId };
    const tracker: PauseDecisionTracker = {
      itemId: targetItemId,
      pauseId: targetPauseId,
      decision,
      source: editPause.source,
      reviewRound: item.reviewRound,
    };
    pauseDecisionRef.current = { ...tracker, announcedResumed: false };
    setPauseDecision(tracker);
    setDecisionStatus("");
    setDecisionError(null);
    try {
      const result = await decideReviewerEdit({
        environmentId,
        input:
          decision === "resume" && checkoutToken !== undefined
            ? { ...itemRef, decision, checkoutToken }
            : { ...itemRef, decision: "cancel" },
      });
      if (!mountedRef.current || activeItemIdRef.current !== targetItemId) return;
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        const stale = isReviewerEditStaleError(failure);
        if (stale) {
          diffRequestSeq.current += 1;
          setDiff({ itemId: targetItemId, pauseId: targetPauseId, stale: true });
          setExpandedDiff({ itemId: targetItemId, pauseId: targetPauseId });
        }
        setDecisionError({
          itemId: targetItemId,
          pauseId: targetPauseId,
          message:
            failure instanceof Error
              ? failure.message
              : stale
                ? "The checkout changed. Refresh the changes before resuming."
                : "Could not save your decision. Try again.",
        });
        pauseDecisionRef.current = null;
        setPauseDecision(null);
      } else {
        const returnedPause = result.value?.attention?.reviewerEditPause;
        if (returnedPause?.id === targetPauseId) {
          if (returnedPause.cancelling) {
            prevCancellingRef.current = {
              itemId: targetItemId,
              pauseId: targetPauseId,
              cancelling: true,
            };
          } else {
            pauseDecisionRef.current = null;
            setPauseDecision(null);
          }
        }
      }
    } catch {
      if (!mountedRef.current || activeItemIdRef.current !== targetItemId) return;
      setDecisionError({
        itemId: targetItemId,
        pauseId: targetPauseId,
        message: "Could not save your decision. Try again.",
      });
      pauseDecisionRef.current = null;
      setPauseDecision(null);
    }
  }

  async function handleRetry(options?: { readonly stashTargetChanges?: boolean }) {
    await detailActionGuard.run("retry", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await retryItem({
          environmentId,
          input: {
            itemId: item.itemId,
            ...(options?.stashTargetChanges ? { stashTargetChanges: true } : {}),
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not retry this item.",
          );
        } else if (item.computerWait) {
          announceVibeComputerCheck(item);
        }
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleRequeue() {
    await detailActionGuard.run("requeue", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await requeueItem({ environmentId, input: { itemId: item.itemId } });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not move this item to the end of the queue.",
          );
        }
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleLiftMergeAfter() {
    await detailActionGuard.run("lift-merge-hold", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await liftMergeAfter({ environmentId, input: { itemId: item.itemId } });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not lift the merge hold. Check your connection and try again.",
          );
          return;
        }
        setDecisionStatus("Merge hold lifted.");
        titleFocus.current?.focus();
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleUndoContainedIn() {
    await detailActionGuard.run("undo-contained-in", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await setContainedIn({
          environmentId,
          input: { itemId: item.itemId, containedInItemId: null },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not undo the mark. Check your connection and try again.",
          );
          return;
        }
        setDecisionStatus("No longer contained in another ticket.");
        titleFocus.current?.focus();
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleClearMergeGroup() {
    await detailActionGuard.run("clear-merge-group", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await clearMergeGroup({ environmentId, input: { itemId: item.itemId } });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not undo the merge group. Check your connection and try again.",
          );
          return;
        }
        setDecisionStatus("Merge group undone.");
        titleFocus.current?.focus();
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleSendBack() {
    await detailActionGuard.run("reject-release", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await rejectReleaseItem({ environmentId, input: { itemId: item.itemId } });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not send this back. Check your connection and try again.",
          );
        }
      } finally {
        setSaving(false);
      }
    });
  }

  /** Ships a staged ticket, with the rest of its group when it merges together with others. */
  async function handleShipStaged() {
    await detailActionGuard.run("ship-release", async () => {
      setSaving(true);
      setError(null);
      try {
        const result = await shipRelease({
          environmentId,
          input: {
            projectId: item.projectId,
            itemIds: item.mergeGroup?.members.map((member) => member.itemId) ?? [item.itemId],
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not merge this. Check your connection and try again.",
          );
        }
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleCancelMerge() {
    await detailActionGuard.run("cancel-merge", async () => {
      setSaving(true);
      setError(null);
      focusRetryAfterCancel.current = true;
      try {
        const result = await cancelMerge({ environmentId, input: { itemId: item.itemId } });
        setConfirmCancelMerge(false);
        if (result._tag === "Failure") {
          focusRetryAfterCancel.current = false;
          const failure = squashAtomCommandFailure(result);
          setError(
            isVibeRpcFailure(failure) && failure.message.trim().length > 0
              ? failure.message
              : "Could not cancel the merge. If this board runs on another computer, update Solla Code there and try again.",
          );
        }
      } finally {
        setSaving(false);
      }
    });
  }

  async function handleDelete() {
    // A ref, not state: a double click lands before React re-renders the disabled button.
    if (deletingRef.current) return;
    deletingRef.current = true;
    const targetItemId = item.itemId;
    setDeleting(true);
    setSaving(true);
    setDeleteError(null);
    const result = await deleteItem({
      environmentId,
      input: { itemId: targetItemId, ...(abandonsDeploy ? { abandonDeploy: true } : {}) },
    });
    deletingRef.current = false;
    // The board snapshot can drop the deleted card, and unmount this panel,
    // before the command answers; the selection must still be cleared.
    if (!mountedRef.current) {
      if (result._tag !== "Failure") onClose();
      return;
    }
    setDeleting(false);
    setSaving(false);
    if (activeItemIdRef.current !== targetItemId) return;
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      restoreDeleteFocusRef.current = true;
      const message =
        failure instanceof Error && failure.message.trim().length > 0
          ? failure.message
          : "Could not delete this item. Check your connection and try again.";
      // Servers from before Abandon deploy refuse with this and ignore the flag.
      setDeleteError(
        abandonsDeploy && message.startsWith("Resolve the deploy hold")
          ? "The computer running this board is on an older Solla Code that cannot abandon a deploy. Update Solla Code there and try again."
          : message,
      );
      return;
    }
    onClose();
  }

  const mergeCancelled = isVibeMergeCancelled(item);
  useEffect(() => {
    if (!mergeCancelled || !focusRetryAfterCancel.current) return;
    focusRetryAfterCancel.current = false;
    setDecisionStatus("Merge cancelled. Nothing landed. Retry merge resumes it.");
    // Retry merge is disabled while a board hold is active; keep focus in the drawer.
    const retry = retryButton.current;
    (retry && !retry.disabled ? retry : titleFocus.current)?.focus();
  }, [mergeCancelled]);

  // Disabling the pressed Delete button while pending drops keyboard focus to
  // the body; hand it back once the rejection renders beside it.
  useEffect(() => {
    if (deleting || !restoreDeleteFocusRef.current) return;
    restoreDeleteFocusRef.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) deleteConfirmButtonRef.current?.focus();
  }, [deleting, deleteError]);

  // Panel actions report into the banner that opens the scrolling content;
  // scroll back to it so an action lower down never fails out of sight.
  useEffect(() => {
    if (error) contentRegionRef.current?.scrollTo?.({ top: 0 });
  }, [error]);

  const orderedReviews = useMemo(() => [...reviews].sort((a, b) => b.round - a.round), [reviews]);

  const attachmentGalleryEntries = useMemo(
    () => itemAttachments.map((entry) => ({ attachmentId: entry.id, name: entry.name })),
    [itemAttachments],
  );
  const screenshotGalleryEntries = useMemo(
    () =>
      images.map((entry) => ({
        attachmentId: entry.attachmentId,
        name: entry.title ?? "Screenshot",
      })),
    [images],
  );

  function openGalleryAt(
    entries: ReadonlyArray<{ readonly attachmentId: string; readonly name: string }>,
    index: number,
  ) {
    const preview = buildAttachmentGalleryPreview(environmentId, entries, index);
    if (preview) openExpandedImage(preview);
  }

  const workflowChats = useMemo(
    () => resolveVibeItemWorkflowChats({ item, reviews, recentReleases }),
    [item, recentReleases, reviews],
  );
  const handleSteerItem = useCallback(
    async (
      message: string,
      attachments?: ReadonlyArray<UploadChatImageAttachment>,
    ): Promise<VibeItemSteerOutcome> => {
      const result = await steerItem({
        environmentId,
        input: {
          itemId: item.itemId,
          message,
          ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
        },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        return {
          ok: false,
          error:
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not send steering instruction.",
        };
      }
      return {
        ok: true,
        delivery: result.value.delivery,
      };
    },
    [environmentId, item.itemId, steerItem],
  );
  const steer = useVibeItemSteer({ item, environmentId, onSteer: handleSteerItem });

  const attentionGuide = item.attention ? describeVibeAttention(item.attention, item) : null;
  const attentionChat =
    (attentionGuide?.chat &&
      workflowChats.chats.find(({ role }) => role === attentionGuide.chat)) ??
    workflowChats.primaryChat;
  /** The button that answers the pause. `null`: none here, or none that helps in this state. */
  const mainAction = (() => {
    if (attentionGuide === null || editPause !== null) return null;
    const { action, retryHelps } = attentionGuide;
    const offered = {
      retry: canRetry,
      "open-chat": attentionChat !== null,
      "choose-model": roleModelConfig !== undefined,
      "switch-model": onSwitchModel !== undefined,
      "stash-retry": canRetry,
      requeue: vibeItemCanRequeue(item),
      accept: canAcceptAsIs && !acceptHeld,
      "undo-group": item.mergeGroup != null && onEditMergeGroup !== undefined,
      "release-history": item.deployRecovery !== undefined && onOpenDeployHistory !== undefined,
      // These have controls of their own below the sentence.
      attest: false,
      "inspect-changes": false,
      none: false,
    }[action];
    if (offered) return action;
    return canRetry && retryHelps ? "retry" : null;
  })();
  const stashRetryButton = (
    <Button
      type="button"
      size="xs"
      disabled={saving || Boolean(activationHold)}
      title="Safely runs git stash push --include-untracked on the target checkout (restorable with git stash pop) and retries the merge."
      onClick={() => void handleRetry({ stashTargetChanges: true })}
    >
      <ArchiveIcon className="size-3" />
      Stash local changes &amp; retry
    </Button>
  );
  const requeueButton = vibeItemCanRequeue(item) ? (
    <Button
      type="button"
      size="xs"
      variant={mainAction === "requeue" ? "default" : "outline"}
      disabled={saving}
      onClick={() => void handleRequeue()}
    >
      Move to end of queue
    </Button>
  ) : null;
  const releaseHistoryButton =
    item.deployRecovery && onOpenDeployHistory ? (
      <Button
        ref={deployHistoryButtonRef}
        type="button"
        size="xs"
        {...(mainAction === "release-history"
          ? {}
          : { variant: "secondary" as const, className: detailActionNeutralClass })}
        onClick={() => onOpenDeployHistory(() => deployHistoryButtonRef.current)}
      >
        {item.deployRecovery.capacityHold ? "View unresolved merges" : "Open Merge History"}
      </Button>
    ) : null;

  // Once set, the section about it offers the changes.
  const canStartMergeAfter =
    onEditMergeAfter !== undefined &&
    (item.mergeAfter == null || (containedIn !== null && !isVibeContained(item)));
  const canMarkContainedIn = onEditContainedIn !== undefined && containedIn === null;
  const canStartMergeGroup = onEditMergeGroup !== undefined && item.mergeGroup == null;
  const hasItemActions =
    canStartNow ||
    canAcceptAsIs ||
    canReturnToQueue ||
    steer.eligible ||
    vibeItemCanReset(item) ||
    canStartMergeAfter ||
    canMarkContainedIn ||
    canStartMergeGroup;
  const hasChatLinks = workflowChats.chats.length > 0;
  const hasGitMetadata = Boolean(
    item.branch || item.mergedCommit || item.worktreeBytes !== undefined,
  );
  const Surface = isMobile ? DialogContent : "aside";
  const content = (
    <ExpandedImagePreviewProvider
      fullScreenMobile={isCompactMobileViewer}
      onOpen={openExpandedImage}
    >
      <Surface
        {...(isMobile
          ? {
              render: <aside />,
              bottomStickOnMobile: false,
              showCloseButton: false,
              initialFocus: closeButtonRef,
              finalFocus: () => resolveFinalFocus() || true,
            }
          : {})}
        ref={setPanelRef}
        data-vibe-detail-panel=""
        aria-label="Item details"
        onPaste={handlePaste}
        onDragOver={(event) => {
          if (canEditAttachments && Array.from(event.dataTransfer.types).includes("Files")) {
            event.preventDefault();
          }
        }}
        onDrop={handleDrop}
        className={cn(
          "flex h-full w-full min-w-0 flex-col bg-card",
          isMobile
            ? "fixed inset-0 max-h-none max-w-none translate-none scale-none rounded-none border-0 bg-card! shadow-none! backdrop-filter-none! pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] opacity-100"
            : "w-[29rem] max-w-lg shrink-0 border-l border-border/80",
        )}
      >
        <div className="flex items-start justify-between gap-3 border-b border-border/80 px-4 py-3.5">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                data-vibe-status={item.status}
                title={
                  !hasKnownStatus
                    ? `Status "${item.status}" is not recognized by this version of Solla Code — update Solla Code for full support`
                    : undefined
                }
                className={cn(
                  "inline-flex max-w-full items-center rounded-full px-2 py-0.5 text-micro leading-normal font-semibold",
                  badge.className,
                )}
              >
                <span className="truncate">{badge.label}</span>
              </span>
              <VibeBlockerTag item={item} className="px-2 py-0.5 leading-normal" />
              {item.reviewRound > 0 ? (
                <span className="text-caption tabular-nums text-muted-foreground">
                  Round {item.reviewRound}
                </span>
              ) : null}
              {workerActivity ? (
                <span
                  data-testid="vibe-detail-worker-activity"
                  data-worker-activity-state={workerActivity.state}
                  title={workerActivity.tooltip}
                  className={cn(
                    "inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-micro leading-normal font-medium tabular-nums",
                    workerActivity.tone === "stalled"
                      ? "border-rose-500/40 bg-rose-500/12 font-semibold text-rose-700 dark:text-rose-300"
                      : workerActivity.tone === "retrying"
                        ? "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-300"
                        : workerActivity.tone === "active"
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                          : "border-border/75 bg-muted/65 text-muted-foreground",
                  )}
                >
                  {workerActivity.tone === "stalled" ? (
                    <AlertTriangleIcon className="size-2.5 shrink-0" aria-hidden="true" />
                  ) : workerActivity.tone === "retrying" ? (
                    <RepeatIcon className="size-2.5 shrink-0" aria-hidden="true" />
                  ) : workerActivity.tone === "active" ? (
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-emerald-500"
                      aria-hidden="true"
                    />
                  ) : (
                    <ClockIcon className="size-2.5 shrink-0" aria-hidden="true" />
                  )}
                  <span className="truncate">{workerActivity.label}</span>
                </span>
              ) : null}
            </div>
            <h2
              ref={titleFocus}
              tabIndex={-1}
              className="wrap-anywhere text-sm font-semibold leading-snug text-foreground focus:outline-none focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
            >
              {item.title}
            </h2>
            {workerActivityDetail ? (
              <div
                data-testid="vibe-detail-activity-timestamps"
                className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-caption text-muted-foreground"
              >
                <span className="tabular-nums" title={workerActivityDetail}>
                  Last worker activity:{" "}
                  <span className="font-medium text-foreground/85">
                    {formatCompactRelativeAgo(item.lastWorkerActivityAt, clockNowMs) ??
                      workerActivityDetail}
                  </span>
                </span>
                {laneUpdatedDetail ? (
                  <span className="tabular-nums" title={laneUpdatedDetail}>
                    Lane updated:{" "}
                    <span className="text-foreground/75">
                      {formatCompactRelativeAgo(item.updatedAt, clockNowMs) ?? laneUpdatedDetail}
                    </span>
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Close"
            className="shrink-0 max-md:size-9"
            ref={closeButtonRef}
            onClick={onClose}
          >
            <XIcon className="size-4" />
          </Button>
        </div>

        <div
          ref={contentRegionRef}
          role="region"
          aria-label="Item content"
          tabIndex={0}
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-y-auto p-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&_.chat-markdown_:not(pre)>code]:box-decoration-slice!"
        >
          {error ? (
            <div
              role="alert"
              className="rounded-xl border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <VibeCollapsibleText
                text={error}
                expandLabel="Show full error"
                className="leading-snug"
              />
            </div>
          ) : null}

          {!hasKnownStatus ? (
            <div
              data-testid="vibe-detail-unknown-status"
              className="rounded-xl border border-border/80 bg-muted/40 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground"
            >
              This item has status{" "}
              <code className="wrap-anywhere rounded bg-muted px-1 py-0.5 font-mono text-caption text-foreground">
                {item.status}
              </code>
              , which is not recognized by this version of Solla Code. Update this app to manage
              items in this state.
            </div>
          ) : null}

          {item.status === "ready-to-release" &&
          item.mergeAfter == null &&
          !isVibeWaitingForMergeGroup(item) ? (
            <div className="flex flex-col gap-2.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 text-xs">
              <div className="flex items-start gap-2 font-medium leading-relaxed text-emerald-900 dark:text-emerald-200">
                <RocketIcon className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span className="min-w-0">
                  {item.skipReview &&
                  !orderedReviews.some(
                    (review) =>
                      review.status === "passed" &&
                      review.round > (item.reviewInvalidatedThroughRound ?? 0),
                  )
                    ? "Review skipped on "
                    : "Passed independent review on "}
                  <code className="wrap-anywhere font-mono">{item.branch ?? "worktree"}</code> and
                  staged for merge into{" "}
                  <code className="wrap-anywhere font-mono">
                    {item.baseBranch ?? "base branch"}
                  </code>
                  {item.skipReview &&
                  !orderedReviews.some(
                    (review) =>
                      review.status === "passed" &&
                      review.round > (item.reviewInvalidatedThroughRound ?? 0),
                  )
                    ? " (no Reviewer grades)."
                    : "."}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                {onOpenRelease ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="scroll-my-1 border-emerald-500/40 bg-background/80"
                    ref={inspectReleaseButtonRef}
                    onClick={() =>
                      onOpenRelease(() => inspectReleaseButtonRef.current ?? closeButtonRef.current)
                    }
                  >
                    Inspect diff in Merge
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="xs"
                  disabled={saving}
                  aria-busy={detailActionGuard.isPending("ship-release") || undefined}
                  onClick={() => void handleShipStaged()}
                >
                  <RocketIcon className="size-3" />
                  {item.mergeGroup ? "Merge together" : "Approve & Merge"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={saving}
                  aria-busy={detailActionGuard.isPending("reject-release") || undefined}
                  onClick={() => void handleSendBack()}
                >
                  <RotateCcwIcon className="size-3" />
                  Send back
                </Button>
              </div>
            </div>
          ) : null}

          <p role="status" className="sr-only">
            {editPause?.cancelling
              ? "Stopping the merge turn before freeing the slot."
              : decisionStatus}
          </p>
          <VibeItemQuestionsSection environmentId={environmentId} item={item} />
          {item.attention ? (
            <div
              className={cn(
                "flex flex-col gap-2.5 rounded-xl border p-3.5 text-xs",
                cancelled
                  ? "border-border bg-muted/50"
                  : stalledEscalation && !editPause
                    ? "border-rose-500/40 bg-rose-500/[0.09]"
                    : "border-amber-500/35 bg-amber-500/10",
              )}
            >
              <div
                data-testid={
                  stalledEscalation && !editPause && !cancelled
                    ? "vibe-detail-stalled-alert"
                    : undefined
                }
                className={cn(
                  "flex items-start gap-2 leading-snug",
                  cancelled
                    ? "text-muted-foreground"
                    : stalledEscalation && !editPause
                      ? "text-rose-900 dark:text-rose-100"
                      : "text-amber-800 dark:text-amber-300",
                )}
              >
                {cancelled ? null : (
                  <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                )}
                <div className="min-w-0 flex-1 space-y-1 wrap-anywhere">
                  <h3 data-testid="vibe-detail-attention" className="text-body font-semibold">
                    {attentionGuide?.sentence}
                  </h3>
                  {editPause ? (
                    editPause.cancelling ? (
                      <p className="leading-relaxed text-foreground">
                        Stopping the merge turn before freeing the slot…
                      </p>
                    ) : (
                      <p
                        id={`vibe-resume-hint-${item.itemId}`}
                        className="leading-relaxed text-foreground"
                      >
                        {currentDiff?.result
                          ? `${resumeOutcomeHint} Cancel keeps the checkout and frees the slot.`
                          : `This ticket keeps its slot while you decide. Inspect checkout changes first to enable Resume anyway. ${resumeOutcomeHint} Cancel keeps the checkout and frees the slot.`}
                      </p>
                    )
                  ) : stalledEscalation && !cancelled && consecutiveInterrupts >= 2 ? (
                    <p className="leading-relaxed">
                      {`It stopped ${consecutiveInterrupts} times in a row without making progress.`}
                    </p>
                  ) : null}
                </div>
              </div>
              {item.attention.kind === "owner-attestation" ? (
                <VibeOwnerAttestation
                  key={JSON.stringify([environmentId, item.itemId])}
                  environmentId={environmentId}
                  itemId={item.itemId}
                />
              ) : null}
              {editPause ? (
                <>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant={currentDiff?.result ? "outline" : "default"}
                      ref={inspectButton}
                      disabled={saving || decisionBusy || editPause.cancelling}
                      aria-expanded={diffExpanded}
                      aria-controls={`vibe-diff-panel-${item.itemId}`}
                      onClick={() => {
                        if (diffExpanded) setExpandedDiff(null);
                        else if (currentDiff?.result)
                          setExpandedDiff({ itemId: item.itemId, pauseId: editPause.id });
                        else void handleInspectReviewerEdit();
                      }}
                    >
                      {diffExpanded ? "Hide changes" : "Inspect checkout changes"}
                    </Button>
                    {diffExpanded && currentDiff ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        ref={refreshButton}
                        disabled={diffPending || saving || decisionBusy || editPause.cancelling}
                        onClick={() => void handleInspectReviewerEdit()}
                      >
                        Refresh changes
                      </Button>
                    ) : null}
                  </div>
                  <div role="status" className="sr-only">
                    {diffPending
                      ? "Reading checkout changes."
                      : currentDiff?.result
                        ? currentDiff.result.truncated
                          ? "Checkout diff ready. Only the first part is shown."
                          : "Checkout diff ready."
                        : ""}
                  </div>
                  <div id={`vibe-diff-panel-${item.itemId}`} hidden={!diffExpanded}>
                    {diffExpanded ? (
                      currentDiff?.stale ? (
                        <p role="alert" className="font-medium text-destructive">
                          The previous diff is out of date. Refresh changes before resuming.
                        </p>
                      ) : currentDiff?.error ? (
                        <p role="alert" className="text-destructive">
                          {currentDiff.error}
                        </p>
                      ) : currentDiff?.result ? (
                        <div className="min-w-0 space-y-2">
                          <p className="leading-relaxed text-muted-foreground">
                            {currentDiff.result.against === "check-start"
                              ? `Changes since the ${editPause.source === "release" ? "merge audit" : "review"} began.`
                              : currentDiff.result.against === "check-start-commit"
                                ? `Changes against the commit at the start of the ${editPause.source === "release" ? "merge audit" : "review"}. The original checkout snapshot is unavailable.`
                                : "Changes against the current Git commit. The original checkout snapshot is unavailable."}
                          </p>
                          {currentDiff.result.headChanged || currentDiff.result.indexChanged ? (
                            <div className="space-y-1 leading-relaxed text-muted-foreground">
                              {currentDiff.result.headChanged ? (
                                <p>
                                  HEAD commit changed (
                                  <code className="font-mono">
                                    {currentDiff.result.baselineHead?.slice(0, 8) ?? "previous"}
                                  </code>{" "}
                                  →{" "}
                                  <code className="font-mono">
                                    {currentDiff.result.currentHead?.slice(0, 8) ?? "current"}
                                  </code>
                                  )
                                  {currentDiff.result.diff
                                    ? "."
                                    : " without changing working-tree files."}
                                </p>
                              ) : null}
                              {currentDiff.result.indexChanged ? (
                                <p>
                                  Staged index state changed
                                  {currentDiff.result.diff
                                    ? "."
                                    : " without changing working-tree files."}
                                </p>
                              ) : null}
                            </div>
                          ) : null}
                          {currentDiff.result.diff ? (
                            <pre
                              role="region"
                              tabIndex={0}
                              aria-label="Checkout diff"
                              className="max-h-64 overflow-auto rounded-md border border-border bg-background p-2 font-mono text-caption leading-relaxed text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              {currentDiff.result.diff}
                            </pre>
                          ) : !currentDiff.result.headChanged &&
                            !currentDiff.result.indexChanged ? (
                            <p className="leading-relaxed text-muted-foreground">
                              No file differences in this comparison.
                            </p>
                          ) : null}
                          {currentDiff.result.truncated ? (
                            <p className="leading-relaxed text-muted-foreground">
                              Only the first part of the diff is shown. Resume anyway accepts the
                              entire inspected checkout.
                            </p>
                          ) : null}
                        </div>
                      ) : (
                        <p className="leading-relaxed text-muted-foreground">
                          Reading checkout changes…
                        </p>
                      )
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant={currentDiff?.result ? "default" : "outline"}
                      aria-describedby={
                        !editPause.cancelling ? `vibe-resume-hint-${item.itemId}` : undefined
                      }
                      disabled={
                        !currentDiff?.result || saving || decisionBusy || editPause.cancelling
                      }
                      onClick={() => void handleReviewerEditDecision("resume")}
                    >
                      Resume anyway
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={saving || decisionBusy || editPause.cancelling}
                      onClick={() => void handleReviewerEditDecision("cancel")}
                    >
                      Cancel
                    </Button>
                  </div>
                  {currentDecisionError && (!currentDiff?.stale || !diffExpanded) ? (
                    <p role="alert" className="text-destructive">
                      {currentDecisionError.message}
                    </p>
                  ) : null}
                </>
              ) : canRetry || mainAction !== null ? (
                <div className="flex flex-wrap gap-2">
                  {mainAction === "open-chat" && attentionChat ? (
                    <Button
                      size="xs"
                      render={
                        <Link
                          to="/$environmentId/$threadId"
                          search={
                            attentionChat.role === "builder"
                              ? {}
                              : { vibeParent: item.workerThreadId ?? undefined }
                          }
                          params={buildThreadRouteParams(
                            scopeThreadRef(environmentId, attentionChat.threadId),
                          )}
                        />
                      }
                    >
                      {`Open ${attentionChat.label}`}
                      <ExternalLinkIcon className="size-3" aria-hidden="true" />
                    </Button>
                  ) : null}
                  {mainAction === "choose-model" && roleModelConfig ? (
                    <VibeItemRoleModelChip
                      item={item}
                      config={roleModelConfig}
                      variant="action"
                      disabled={saving}
                    />
                  ) : null}
                  {mainAction === "switch-model" ? (
                    <Button
                      type="button"
                      size="xs"
                      disabled={saving}
                      onClick={(event) => onSwitchModel?.(event.currentTarget)}
                    >
                      <ArrowLeftRightIcon className="size-3" aria-hidden="true" />
                      Switch model or account…
                    </Button>
                  ) : null}
                  {mainAction === "accept" ? (
                    <Button
                      type="button"
                      size="xs"
                      disabled={saving}
                      onClick={() => setPendingAcceptReview("latest")}
                    >
                      <CheckCircle2Icon className="size-3" aria-hidden="true" />
                      Accept this work…
                    </Button>
                  ) : null}
                  {mainAction === "undo-group" ? (
                    <Button
                      type="button"
                      size="xs"
                      disabled={saving}
                      onClick={() => void handleClearMergeGroup()}
                    >
                      Undo merge group
                    </Button>
                  ) : null}
                  {mainAction === "release-history" ? releaseHistoryButton : null}
                  {mainAction === "stash-retry" ? stashRetryButton : null}
                  {mainAction === "requeue" ? requeueButton : null}
                  {canRetry ? (
                    <Button
                      type="button"
                      size="xs"
                      variant={mainAction === "retry" ? "default" : "outline"}
                      ref={retryButton}
                      disabled={saving || (mergeBlocked && Boolean(activationHold))}
                      onClick={() => void handleRetry()}
                    >
                      <RotateCcwIcon className="size-3" />
                      {mergeBlocked ||
                      (item.attention.kind === "release-commit-blocked" &&
                        item.releaseDecision === "approved")
                        ? "Retry merge"
                        : awaitsRedeploy
                          ? "Retry deploy"
                          : item.deployRecovery?.manual
                            ? "Retry recovery"
                            : item.attention.kind === "owner-attestation"
                              ? "Send back to Builder"
                              : "Retry now"}
                    </Button>
                  ) : null}
                  {mainAction === "requeue" ? null : requeueButton}
                  {item.attention.kind === "merge-blocked" &&
                  isVibeMergeBlockedByLocalChanges(item.attention.message) ? (
                    <p className="basis-full text-xs leading-relaxed text-muted-foreground">
                      The Builder cannot change the target checkout, so moving this to the queue
                      will not clear its local changes. Stash local changes &amp; retry does.
                    </p>
                  ) : null}
                </div>
              ) : null}
              <VibeTechnicalNote
                key={`${item.itemId}:${item.attention.at}`}
                text={item.attention.message}
                label={item.attention.kind === "owner-question" ? "The question" : "Technical note"}
              />
            </div>
          ) : null}

          <VibeMergeHoldSection
            item={item}
            releaseApproval={releaseApproval}
            disabled={saving}
            behindTicket={
              Boolean(activationHold) &&
              (stuckWait === undefined || stuckWait.itemId !== item.itemId)
            }
            onEdit={onEditMergeAfter}
            onLift={onEditMergeAfter ? () => void handleLiftMergeAfter() : undefined}
            onMergeAnyway={onMergeAnyway}
          />
          <VibeContainedInSection
            item={item}
            disabled={saving}
            onEdit={onEditContainedIn}
            onUndo={onEditContainedIn ? () => void handleUndoContainedIn() : undefined}
          />

          <VibeMergeGroupSection
            item={item}
            releaseApproval={releaseApproval}
            disabled={saving}
            onEdit={onEditMergeGroup}
            onUndo={onEditMergeGroup ? () => void handleClearMergeGroup() : undefined}
            onSendBack={
              isVibeWaitingForMergeGroup(item) && !item.mergeGroup.merging
                ? () => void handleSendBack()
                : undefined
            }
          />

          {stuckWait && vibeItemWait(item) === null ? (
            <section
              aria-label="Held up by another item"
              data-testid="vibe-detail-stuck-wait"
              className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-3"
            >
              <p className="wrap-anywhere text-xs font-medium leading-relaxed text-foreground">
                {describeVibeStuckWait(item, stuckWait)}
              </p>
              {onUnblock ? (
                <VibeUnblockButton
                  item={item}
                  stuck={stuckWait}
                  onUnblock={onUnblock}
                  disabled={saving}
                  className={detailActionPrimarySkyClass}
                />
              ) : null}
            </section>
          ) : null}

          {activationHold &&
          !(stuckWait && vibeWaitsToMerge(item)) &&
          (canStartNow || canAcceptAsIs || vibeWaitsToMerge(item) || mergeBlocked) ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{activationHold}</p>
          ) : null}

          {onKeepWorktreeChange && item.keepWorktree !== undefined ? (
            <KeepWorktreeSwitch
              checked={item.keepWorktree}
              disabled={!!savingRetention || saving || decisionBusy}
              onChange={onKeepWorktreeChange}
            >
              {item.status === "done" && item.keepWorktree
                ? "Turning this off cleans up the checkout immediately if safe."
                : "Save this checkout after completion or deletion."}
            </KeepWorktreeSwitch>
          ) : null}

          {/* Workspace / chat links & Start / Return to queue / Accept as-is */}
          {hasItemActions || hasChatLinks || hasGitMetadata || roleModelConfig ? (
            <div className="flex min-w-0 flex-col gap-2.5">
              {hasItemActions || hasChatLinks || roleModelConfig ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  {hasItemActions || roleModelConfig ? (
                    <div
                      role="group"
                      aria-label="Item actions"
                      className="flex flex-wrap items-center gap-1.5"
                    >
                      {canStartNow ? (
                        slotsFull && (swappableActiveItems?.length ?? 0) > 0 ? (
                          <Menu>
                            <MenuTrigger
                              render={
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="secondary"
                                  disabled={saving || Boolean(activationHold)}
                                  className={detailActionPrimarySkyClass}
                                />
                              }
                            >
                              <PlayIcon className="size-3" aria-hidden="true" />
                              Start now
                              <ChevronDownIcon className="size-3 opacity-75" aria-hidden="true" />
                            </MenuTrigger>
                            <MenuPopup align="start" side="bottom" className="min-w-56 max-w-72">
                              <div className="px-2 py-1 text-caption font-medium text-muted-foreground">
                                {capacityLabel
                                  ? `Slots full (${capacityLabel}) — pause & swap:`
                                  : "Slots full — pause an active item to start:"}
                              </div>
                              <MenuSeparator />
                              {swappableActiveItems?.map((active) => (
                                <MenuItem
                                  key={active.itemId}
                                  disabled={saving}
                                  onClick={() => void handleStartNow(active)}
                                >
                                  <PlayIcon className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                                  <span className="min-w-0 flex-1 truncate">{active.title}</span>
                                  <span className="shrink-0 text-micro text-muted-foreground">
                                    {active.status === "reviewing" ? "Review" : "Working"}
                                  </span>
                                </MenuItem>
                              ))}
                              {addSlotOffer ? (
                                <VibeAddSlotMenuItem
                                  offer={addSlotOffer}
                                  disabled={saving}
                                  onSelect={() => void handleStartNow(undefined, addSlotOffer.from)}
                                />
                              ) : null}
                            </MenuPopup>
                          </Menu>
                        ) : (
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            disabled={saving || Boolean(activationHold) || slotsFull === true}
                            title={
                              slotsFull
                                ? "All agent slots are currently busy with items that cannot be swapped."
                                : undefined
                            }
                            className={detailActionPrimarySkyClass}
                            onClick={() => void handleStartNow()}
                          >
                            <PlayIcon className="size-3" aria-hidden="true" />
                            Start now
                          </Button>
                        )
                      ) : null}
                      {canAcceptAsIs ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span
                                className="inline-flex rounded-md focus-visible:outline-2 focus-visible:outline-ring"
                                tabIndex={acceptHeld ? 0 : undefined}
                                aria-label={
                                  acceptHeld && effectiveAcceptHold
                                    ? `Accept unavailable: ${effectiveAcceptHold}`
                                    : undefined
                                }
                              />
                            }
                          >
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              disabled={saving || acceptHeld}
                              className={detailActionPrimaryEmeraldClass}
                              onClick={() => setPendingAcceptReview("latest")}
                            >
                              <CheckCircle2Icon className="size-3" aria-hidden="true" />
                              {latestAcceptableReview
                                ? `Accept Round ${latestAcceptableReview.round} (${lowestVibeGrade(latestAcceptableReview.grades) ?? "graded"})`
                                : "Accept as Staged"}
                            </Button>
                          </TooltipTrigger>
                          <TooltipPopup>
                            {acceptHeld ? effectiveAcceptHold : topAcceptOutcome.buttonTooltip}
                          </TooltipPopup>
                        </Tooltip>
                      ) : null}
                      {canReturnToQueue ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          disabled={saving}
                          title={
                            autoDequeue
                              ? "Stops this item, returns it to the queue, and switches dequeue to Manual so Auto won't start another item."
                              : "Stops this item and returns it to the queue."
                          }
                          className={detailActionNeutralClass}
                          onClick={() => void handleReturnToQueue()}
                        >
                          <ArrowLeftToLineIcon
                            className="size-3 text-muted-foreground"
                            aria-hidden="true"
                          />
                          Return to queue
                        </Button>
                      ) : null}
                      {canStartMergeAfter ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          disabled={saving}
                          title="Hold this merge until other tickets land, until a time, or until you release it."
                          className={detailActionNeutralClass}
                          onClick={(event) => onEditMergeAfter?.(event.currentTarget)}
                        >
                          <GitMergeIcon
                            className="size-3 text-muted-foreground"
                            aria-hidden="true"
                          />
                          Merge after…
                        </Button>
                      ) : null}
                      {canMarkContainedIn ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          disabled={saving}
                          title="Say that another ticket's branch has all this work. This one closes by itself when that one lands."
                          className={detailActionNeutralClass}
                          onClick={(event) => onEditContainedIn?.(event.currentTarget)}
                        >
                          <PackageIcon
                            className="size-3 text-muted-foreground"
                            aria-hidden="true"
                          />
                          Contained in…
                        </Button>
                      ) : null}
                      {canStartMergeGroup ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          disabled={saving}
                          title="Check this ticket and others as one, and land all of them in one step or none."
                          className={detailActionNeutralClass}
                          onClick={(event) => onEditMergeGroup?.(event.currentTarget)}
                        >
                          <Link2Icon className="size-3 text-muted-foreground" aria-hidden="true" />
                          Merge together…
                        </Button>
                      ) : null}
                      <VibeItemReset
                        key={item.itemId}
                        environmentId={environmentId}
                        item={item}
                        disabled={saving || decisionBusy || savingRetention}
                        className={detailActionNeutralClass}
                        returnFocusRef={panelRef}
                      />
                      <VibeItemSteerTrigger
                        item={item}
                        steer={steer}
                        variant="detail"
                        disabled={saving}
                      />
                      {roleModelConfig ? (
                        <VibeItemRoleModelChip
                          item={item}
                          config={roleModelConfig}
                          variant="detail"
                          disabled={saving}
                        />
                      ) : null}
                    </div>
                  ) : null}
                  {hasChatLinks ? (
                    <VibeWorkflowChatStrip
                      environmentId={environmentId}
                      chats={workflowChats.chats}
                      buttonClassName={detailActionNeutralClass}
                    />
                  ) : null}
                </div>
              ) : null}
              <VibeItemSteerPanel item={item} steer={steer} variant="detail" />
              {hasGitMetadata ? (
                <div
                  role="group"
                  aria-label="Git metadata"
                  className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5"
                >
                  {item.branch ? (
                    <span className="inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-md bg-muted/60 px-2 font-mono text-caption leading-none text-muted-foreground">
                      <GitBranchIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                      <span className="min-w-0 truncate" title={item.branch}>
                        {item.branch}
                      </span>
                    </span>
                  ) : null}
                  {item.mergedCommit ? (
                    <span className="inline-flex h-6 max-w-full items-center truncate rounded-md bg-emerald-500/10 px-2 font-mono text-caption leading-none font-medium text-emerald-700 dark:text-emerald-300">
                      Merged {item.mergedCommit.slice(0, 7)}
                    </span>
                  ) : null}
                  <VibeWorktreeSizePill item={item} />
                </div>
              ) : null}
            </div>
          ) : null}

          {item.computerWait ? (
            <VibeComputerWaitSection
              wait={item.computerWait}
              nowMs={nowMs ?? Date.now()}
              disabled={saving}
              onRetry={() => void handleRetry()}
            />
          ) : null}

          {item.spaceWait ? (
            <section
              aria-label="Waiting to start"
              data-testid="vibe-detail-space-wait"
              className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-3"
            >
              <HardDriveIcon
                className="mt-0.5 size-3.5 shrink-0 text-amber-700 dark:text-amber-300"
                aria-hidden="true"
              />
              <p className="min-w-0 flex-1 wrap-anywhere text-xs leading-relaxed text-foreground tabular-nums">
                <RedactedInlineText
                  text={withVibeFinishedWorktrees(item.spaceWait.message, item.spaceWait)}
                />
              </p>
            </section>
          ) : null}

          {item.reviewNext ? (
            <section
              aria-label="Review next"
              data-testid="vibe-detail-review-next"
              className="flex items-start gap-2 rounded-xl border border-sky-500/30 bg-sky-500/[0.06] p-3"
            >
              <ShieldCheckIcon
                className="mt-0.5 size-3.5 shrink-0 text-sky-700 dark:text-sky-300"
                aria-hidden="true"
              />
              <p className="min-w-0 flex-1 wrap-anywhere text-xs leading-relaxed text-foreground">
                {item.skipReview
                  ? "Its review was cancelled, and Skip review is on — starting it moves straight to Staged without another Builder or Reviewer turn. If you steer it, edit its brief or change its files, the Builder gets it first."
                  : "Its review was cancelled, so the same work is reviewed next, without another Builder turn. If you steer it, edit its brief or change its files, the Builder gets it first."}
              </p>
            </section>
          ) : null}

          <VibeWaitSection
            item={item}
            stuckWait={stuckWait}
            unblock={
              stuckWait && onUnblock && vibeUnblockLabel(item, stuckWait) !== null ? (
                <VibeUnblockButton
                  item={item}
                  stuck={stuckWait}
                  onUnblock={onUnblock}
                  disabled={saving}
                  className={detailActionPrimarySkyClass}
                />
              ) : null
            }
            disabled={saving}
            onEnd={() => void handleClearMergeWait()}
            onContinueAnyway={
              canContinueAnyway && isVibeItemWaiting(item)
                ? (wait, trigger) => {
                    continueAnywayTriggerRef.current = trigger;
                    setContinueAnywayWait(wait);
                  }
                : undefined
            }
          />

          {item.mergeResolution && !item.deployRecovery && item.status !== "done" ? (
            <section
              aria-label="Merge resolution"
              data-testid={`vibe-merge-resolution-${item.itemId}`}
              className="space-y-2 rounded-xl border border-border/75 p-3"
            >
              <p className="flex items-start gap-1.5 text-xs leading-relaxed">
                <GitMergeIcon
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span className="min-w-0">
                  <span className="font-medium">
                    {mergeResolutionHeadline(item.mergeResolution)}
                  </span>{" "}
                  {item.mergePriority ? "It holds the board until it lands. " : ""}
                  Retry and requeue resume only the merge; they do not start the item again.
                </span>
              </p>
              {item.mergeResolution.conflictFiles.length > 0 ? (
                <p className="text-xs leading-relaxed text-muted-foreground wrap-anywhere">
                  Conflicts: {item.mergeResolution.conflictFiles.slice(0, 5).join(", ")}
                  {item.mergeResolution.conflictFiles.length > 5
                    ? ` and ${item.mergeResolution.conflictFiles.length - 5} more`
                    : ""}
                </p>
              ) : null}
              <VibeHoldDecisionControls
                environmentId={environmentId}
                item={item}
                variant="panel"
                slotsFull={slotsFull === true}
                swappableActiveItems={swappableActiveItems ?? []}
                buttonClassName={detailActionNeutralClass}
              />
            </section>
          ) : null}

          {item.deployRecovery ? (
            <section
              aria-label="Deploy recovery"
              className="space-y-2 rounded-xl border border-border/75 p-3"
            >
              {(() => {
                const carriedProvenance = resolveDeployRecoveryCarriedProvenance(
                  item.deployRecovery,
                  recentReleases,
                );
                if (!carriedProvenance) return null;
                return (
                  <div
                    data-slot="vibe-detail-carried-provenance"
                    className="space-y-1.5 rounded-lg border border-amber-500/30 bg-amber-500/8 px-2.5 py-2 text-caption leading-relaxed"
                  >
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-medium text-amber-900 dark:text-amber-200">
                      {carriedProvenance.targetLabel ? (
                        <span className="font-mono text-micro">
                          Failed deploy: <RedactedInlineText text={carriedProvenance.targetLabel} />
                        </span>
                      ) : null}
                      <span>
                        <RedactedInlineText text={carriedProvenance.compactSummary} />
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-micro text-muted-foreground">
                      <span>
                        Earliest uncertified:{" "}
                        <span className="font-mono text-foreground/90">
                          <RedactedInlineText text={carriedProvenance.earliestUncertifiedLabel} />
                        </span>
                      </span>
                      {carriedProvenance.earliestFailedLabel ? (
                        <span>
                          · Earliest failed:{" "}
                          <span className="font-mono text-rose-700 dark:text-rose-300">
                            <RedactedInlineText text={carriedProvenance.earliestFailedLabel} />
                          </span>
                        </span>
                      ) : null}
                    </div>
                    {carriedProvenance.carriedLabels.length > 1 ? (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {carriedProvenance.carriedLabels.map((label) => (
                          <span
                            key={label}
                            className="inline-flex max-w-full items-center rounded-md border border-amber-500/30 bg-background/70 px-1.5 py-0.5 font-mono text-micro text-foreground/90"
                          >
                            <span className="min-w-0 truncate">
                              <RedactedInlineText text={label} />
                            </span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })()}
              {recoveryReason && !item.deployRecovery.capacityHold ? (
                <p className="text-xs leading-relaxed">{recoveryReason}</p>
              ) : null}
              <div className="flex flex-wrap items-center gap-1.5">
                {mainAction === "release-history" ? null : releaseHistoryButton}
                {item.deployRecovery.deployThreadId && !item.deployRecovery.capacityHold ? (
                  <Button
                    size="xs"
                    variant="secondary"
                    className={detailActionNeutralClass}
                    render={
                      <Link
                        to="/$environmentId/$threadId"
                        search={{ vibeParent: item.workerThreadId ?? undefined }}
                        params={buildThreadRouteParams(
                          scopeThreadRef(environmentId, item.deployRecovery.deployThreadId),
                        )}
                      />
                    }
                  >
                    <VibeRoleChatButtonContent role="deploy">
                      Open Deploy chat
                    </VibeRoleChatButtonContent>
                  </Button>
                ) : null}
                {markableRelease ? (
                  <Button
                    ref={bindMarkDeployedButton}
                    type="button"
                    size="xs"
                    variant="secondary"
                    className={detailActionNeutralClass}
                    onClick={() => setMarkDeployedEntry(markableRelease)}
                  >
                    Mark as deployed
                  </Button>
                ) : null}
              </div>
              <VibeHoldDecisionControls
                environmentId={environmentId}
                item={item}
                variant="panel"
                slotsFull={slotsFull === true}
                swappableActiveItems={swappableActiveItems ?? []}
                buttonClassName={detailActionNeutralClass}
              />
            </section>
          ) : null}

          {/* Tags & priority */}
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <TagIcon className="size-3 text-muted-foreground" />
                <h3 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>Tags</h3>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={item.itemType ?? "__none__"}
                onValueChange={(value) =>
                  void handleUpdateMetadata({
                    itemType: value && value !== "__none__" ? (value as VibeItemType) : null,
                  })
                }
              >
                <SelectTrigger size="sm" aria-label="Item type" className={metadataTriggerClass}>
                  <span className="min-w-0 truncate">
                    {item.itemType
                      ? resolveItemTypePresentation(item.itemType, tagStyles).label
                      : "Type…"}
                  </span>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false} popupClassName={metadataPopupClass}>
                  <SelectItem value="__none__" className={metadataOptionClass}>
                    No type
                  </SelectItem>
                  {VIBE_ITEM_TYPES.map((type) => (
                    <SelectItem key={type} value={type} className={metadataOptionClass}>
                      {resolveItemTypePresentation(type, tagStyles).label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>

              <Select
                value={item.priority ?? "__none__"}
                onValueChange={(value) =>
                  void handleUpdateMetadata({
                    priority: value && value !== "__none__" ? (value as VibeItemPriority) : null,
                  })
                }
              >
                <SelectTrigger
                  size="sm"
                  aria-label="Item priority"
                  className={metadataTriggerClass}
                >
                  <span className="min-w-0 truncate">
                    {item.priority
                      ? resolvePriorityPresentation(item.priority, tagStyles).label
                      : "Priority…"}
                  </span>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false} popupClassName={metadataPopupClass}>
                  <SelectItem value="__none__" className={metadataOptionClass}>
                    No priority
                  </SelectItem>
                  {VIBE_ITEM_PRIORITIES.map((priority) => (
                    <SelectItem key={priority} value={priority} className={metadataOptionClass}>
                      {resolvePriorityPresentation(priority, tagStyles).label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {showsVibePriorityAllocationBadge(item, isVibeSchedulePriority(item.schedule)) ? (
                <VibePriorityAllocationBadge />
              ) : null}
              {showsVibeSkipReviewBadge(item) ? <VibeSkipReviewBadge /> : null}
              {item.priority ? (
                <span
                  className={cn(
                    "block max-w-full truncate rounded-full border px-2 py-0.5 text-micro font-semibold",
                    resolvePriorityPresentation(item.priority, tagStyles).badgeClassName,
                  )}
                >
                  {resolvePriorityPresentation(item.priority, tagStyles).label}
                </span>
              ) : null}
              {item.itemType ? (
                <span
                  className={cn(
                    "block max-w-full truncate rounded-full border px-2 py-0.5 text-micro font-semibold",
                    resolveItemTypePresentation(item.itemType, tagStyles).badgeClassName,
                  )}
                >
                  {resolveItemTypePresentation(item.itemType, tagStyles).label}
                </span>
              ) : null}
              {itemTags.map((tag) => {
                const isLegacy = !allowedTagByLower.has(tag.trim().toLowerCase());
                return (
                  <span
                    key={tag}
                    title={isLegacy ? "Legacy tag — not in this board's curated list" : undefined}
                    className={cn(
                      "inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium",
                      vibeCustomTagClassName(tag, tagStyles),
                      isLegacy && "border-dashed",
                    )}
                  >
                    <span className="min-w-0 truncate">{tag}</span>
                    <button
                      type="button"
                      aria-label={`Remove tag ${tag}`}
                      onClick={() =>
                        void handleUpdateMetadata({
                          tags: itemTags.filter((entry) => entry !== tag),
                        })
                      }
                      className="grid size-4 shrink-0 place-items-center rounded-full opacity-70 hover:opacity-100"
                    >
                      <XIcon className="size-2.5" />
                    </button>
                  </span>
                );
              })}
              {itemTags.length < VIBE_MAX_TAGS_PER_ITEM ? (
                <VibeInlineTagAdder
                  onAddTag={handleAddTag}
                  pillSize="xs"
                  inputAriaLabel="Add custom tag"
                  placeholder="Add tag…"
                  resetKey={item.itemId}
                />
              ) : null}
            </div>
            {availableCuratedTags.length > 0 && itemTags.length < VIBE_MAX_TAGS_PER_ITEM ? (
              <div className="flex flex-col items-start gap-1.5">
                {isMobile ? (
                  <button
                    type="button"
                    aria-expanded={showCuratedTags}
                    onClick={() => setShowCuratedTags((prev) => !prev)}
                    className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-caption font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {showCuratedTags ? (
                      <ChevronDownIcon className="size-3" aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon className="size-3" aria-hidden="true" />
                    )}
                    <span>
                      {showCuratedTags
                        ? "Hide suggested tags"
                        : `Browse suggested tags (${availableCuratedTags.length})`}
                    </span>
                  </button>
                ) : null}
                {!isMobile || showCuratedTags ? (
                  <div
                    role="group"
                    aria-label="Curated tags"
                    className="flex flex-wrap items-center gap-1"
                  >
                    {availableCuratedTags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        aria-label={`Add tag ${tag}`}
                        onClick={() => void handleAddTag(tag)}
                        className="inline-flex items-center gap-0.5 rounded-full border border-border/70 bg-background/60 px-2 py-0.5 text-micro font-medium text-muted-foreground transition-colors hover:border-primary/45 hover:bg-accent hover:text-foreground"
                      >
                        <PlusIcon className="size-2.5 opacity-70" aria-hidden="true" />
                        <span>{tag}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>

          <VibeItemFastModeSection
            key={item.itemId}
            environmentId={environmentId}
            item={item}
            disabled={saving}
          />

          <VibeItemSkipReviewSection
            key={`${item.itemId}-skip-review`}
            environmentId={environmentId}
            item={item}
            disabled={saving}
          />

          {/* A finished ticket has nothing left to go first for, unless its schedule runs it again. */}
          {item.status !== "done" || item.nextRunAt != null ? (
            <VibeItemPriorityAllocationSection
              key={`${item.itemId}-priority-allocation`}
              environmentId={environmentId}
              item={item}
              disabled={saving}
            />
          ) : null}

          {(hostResources?.length ?? 0) > 0 ||
          (item.requiredResources?.length ?? 0) > 0 ||
          itemActiveLeases.length > 0 ? (
            <section
              data-slot="vibe-item-resources-section"
              aria-label="Heavy device resources"
              className="flex flex-col gap-2"
            >
              {(hostResources?.length ?? 0) > 0 || itemActiveLeases.length > 0 ? (
                <VibeRequiredResourcesSelector
                  availableResources={hostResources ?? []}
                  selected={item.requiredResources ?? []}
                  deviceHardware={deviceHardware}
                  deviceLabel={deviceLabel}
                  disabled={saving || savingResources || item.status === "done"}
                  idPrefix={`vibe-detail-resources-${item.itemId}`}
                  activeLeases={itemActiveLeases}
                  onRevokeLease={(leaseId, resourceName) =>
                    void handleRevokeItemLease(leaseId, resourceName)
                  }
                  isRevokingLease={(leaseId) => revokeLeaseGuard.isPending(leaseId)}
                  onChange={(next) => void handleUpdateRequiredResources(next)}
                />
              ) : (
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">Required resources:</span>
                  {(item.requiredResources ?? []).map((entry) => (
                    <span
                      key={entry.resource}
                      className="inline-flex items-center gap-1 rounded-full border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 text-micro font-medium text-sky-800 dark:text-sky-200"
                    >
                      <span>{formatVibeResourceEstimate(entry)}</span>
                      {entry.legacyFallback ? (
                        <span className="rounded bg-amber-500/20 px-1 text-micro text-amber-800 dark:text-amber-200">
                          Legacy
                        </span>
                      ) : null}
                    </span>
                  ))}
                </div>
              )}
            </section>
          ) : null}

          {/* Schedule & Recurrence */}
          {(() => {
            const scheduleInfo = getVibeItemSchedulePresentation(item, Date.now());
            const scheduleDraftValidation = editingSchedule
              ? draftToVibeSchedule(scheduleDraft, new Date().toISOString())
              : null;
            return (
              <section data-slot="vibe-item-schedule-section" className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    {scheduleInfo.isRecurring ? (
                      <RepeatIcon className="size-3 text-muted-foreground" aria-hidden="true" />
                    ) : (
                      <ClockIcon className="size-3 text-muted-foreground" aria-hidden="true" />
                    )}
                    <h3 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>Schedule</h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {scheduleInfo.hasSchedule && !editingSchedule ? (
                      <>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={savingSchedule}
                          aria-label={scheduleInfo.isPaused ? "Resume schedule" : "Pause schedule"}
                          className="h-6 gap-1 px-1.5"
                          onClick={() => void handleToggleScheduleEnabled()}
                        >
                          {scheduleInfo.isPaused ? (
                            <>
                              <PlayIcon className="size-2.5" aria-hidden="true" />
                              Resume
                            </>
                          ) : (
                            <>
                              <PauseIcon className="size-2.5" aria-hidden="true" />
                              Pause
                            </>
                          )}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={savingSchedule}
                          className="h-6 px-1.5 text-muted-foreground hover:text-destructive"
                          onClick={() => void handleClearSchedule()}
                        >
                          Clear
                        </Button>
                      </>
                    ) : null}
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={savingSchedule}
                      className="h-6 px-1.5"
                      onClick={() => {
                        if (!editingSchedule) {
                          const draft = vibeScheduleToDraft(item.schedule, Date.now());
                          setScheduleDraft(
                            draft.mode === "none" ? { ...draft, mode: "once" } : draft,
                          );
                        }
                        setEditingSchedule((prev) => !prev);
                      }}
                    >
                      {editingSchedule
                        ? "Close"
                        : scheduleInfo.hasSchedule
                          ? "Edit"
                          : "Set schedule"}
                    </Button>
                  </div>
                </div>

                {editingSchedule ? (
                  <div className="flex flex-col gap-2">
                    <VibeScheduleEditor
                      draft={scheduleDraft}
                      onChange={setScheduleDraft}
                      disabled={savingSchedule}
                      compact
                    />
                    <div className="flex justify-end gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={savingSchedule}
                        onClick={() => setEditingSchedule(false)}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        disabled={
                          savingSchedule ||
                          (scheduleDraftValidation !== null && !scheduleDraftValidation.ok)
                        }
                        onClick={() => void handleSaveSchedule()}
                      >
                        {savingSchedule ? "Saving…" : "Save schedule"}
                      </Button>
                    </div>
                  </div>
                ) : scheduleInfo.hasSchedule ? (
                  <div
                    data-slot="vibe-item-schedule-summary"
                    className={cn(
                      "flex flex-col gap-1.5 rounded-lg border px-3 py-2 text-xs",
                      scheduleInfo.isPaused
                        ? "border-border/75 bg-muted/35 text-muted-foreground"
                        : "border-indigo-500/25 bg-indigo-500/[0.05] text-foreground",
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-semibold",
                          scheduleInfo.isPaused
                            ? "border-border bg-muted text-muted-foreground"
                            : "border-indigo-500/35 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300",
                        )}
                      >
                        {scheduleInfo.isPaused ? (
                          <PauseIcon className="size-2.5 shrink-0" aria-hidden="true" />
                        ) : scheduleInfo.isRecurring ? (
                          <RepeatIcon className="size-2.5 shrink-0" aria-hidden="true" />
                        ) : (
                          <ClockIcon className="size-2.5 shrink-0" aria-hidden="true" />
                        )}
                        <span>{scheduleInfo.cadenceLabel ?? "Scheduled"}</span>
                      </span>
                      {scheduleInfo.isPriority ? (
                        <VibeSchedulePriorityBadge paused={scheduleInfo.isPaused} />
                      ) : null}
                      {scheduleInfo.timezone ? (
                        <span className="font-mono text-micro text-muted-foreground">
                          {scheduleInfo.timezone}
                        </span>
                      ) : null}
                      {scheduleInfo.runCount > 0 ? (
                        <span className="rounded-md bg-muted/80 px-1.5 py-0.5 text-micro font-medium tabular-nums text-muted-foreground">
                          {scheduleInfo.runCount} {scheduleInfo.runCount === 1 ? "run" : "runs"}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-caption text-muted-foreground">
                      {scheduleInfo.isPaused ? (
                        <span>Automatic triggers paused. Use Start now to run manually.</span>
                      ) : scheduleInfo.nextRunExactLabel ? (
                        <span>
                          {scheduleInfo.isDueNow ? "Due now" : "Next run"}:{" "}
                          <strong className="font-medium text-foreground">
                            {scheduleInfo.nextRunExactLabel}
                          </strong>
                          {scheduleInfo.nextRunLabel && !scheduleInfo.isDueNow ? (
                            <span className="ml-1">({scheduleInfo.nextRunLabel})</span>
                          ) : null}
                        </span>
                      ) : (
                        <span>
                          {item.status === "done"
                            ? "One-time schedule completed."
                            : "One-time schedule triggered (in progress)."}
                        </span>
                      )}
                      {scheduleInfo.lastTriggeredLabel ? (
                        <span>Last triggered: {scheduleInfo.lastTriggeredLabel}</span>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <p className="text-caption text-muted-foreground">
                    Not scheduled — runs normally in queue order.
                  </p>
                )}
              </section>
            );
          })()}

          {/* Brief (Markdown rendered) */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>Brief</h3>
              {canEditBrief ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setEditingBrief((prev) => !prev)}
                >
                  {editingBrief ? "Preview" : "Edit"}
                </Button>
              ) : null}
            </div>
            {canEditBrief && editingBrief ? (
              <div className="flex flex-col gap-2.5">
                <Input
                  size="sm"
                  value={title}
                  className={VIBE_COMPACT_INPUT_CLASS}
                  inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
                  aria-label="Item title"
                  onChange={(event) => setTitle(event.target.value)}
                />
                <Textarea
                  size="sm"
                  value={description}
                  textareaClassName={VIBE_LONG_FORM_TEXTAREA_INNER_CLASS}
                  aria-label="Item description"
                  rows={6}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder="Supports Markdown — describe what the builder should implement and verify…"
                />
                {isDirty ? (
                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => {
                        setTitle(item.title);
                        setDescription(item.description);
                        setEditingBrief(false);
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      disabled={saving || title.trim().length === 0}
                      onClick={() => void handleSaveBrief()}
                    >
                      Save changes
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : item.description.trim().length > 0 ? (
              <div className="min-w-0 rounded-xl border border-border/75 bg-background/70 p-3.5 text-xs leading-relaxed text-foreground">
                <ChatMarkdown
                  text={displayBrief}
                  cwd={markdownCwd}
                  environmentId={environmentId}
                  threadRef={activeThreadRef}
                  lineBreaks
                  minSemanticHeadingLevel={4}
                  className="chat-markdown-compact text-xs leading-relaxed text-foreground"
                />
              </div>
            ) : (
              <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-4 text-center text-xs text-muted-foreground">
                No brief provided.
              </p>
            )}
          </section>

          {/* Item Attachments */}
          <section className="flex shrink-0 flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <PaperclipIcon className="size-3 text-muted-foreground" />
                <h3
                  aria-live="polite"
                  aria-atomic="true"
                  className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}
                >
                  Attachments ({attachmentGalleryEntries.length})
                </h3>
              </div>
              {canEditAttachments ? (
                <>
                  <input
                    ref={attachmentInputRef}
                    type="file"
                    accept="image/*,.heic,.heif"
                    multiple
                    className="hidden"
                    onChange={(event) => {
                      const files = Array.from(event.target.files ?? []);
                      event.target.value = "";
                      void handleAddAttachmentFiles(files);
                    }}
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={
                      uploadingAttachments || itemAttachments.length >= VIBE_MAX_ITEM_ATTACHMENTS
                    }
                    onClick={() => attachmentInputRef.current?.click()}
                  >
                    <PlusIcon className="size-3" />
                    {uploadingAttachments ? "Adding…" : "Add image"}
                  </Button>
                </>
              ) : null}
            </div>
            {vibeItemHoldsAgentSlot(item.status) ? (
              <p className="text-caption text-muted-foreground">
                Adding or removing attachments notifies the active agent automatically. You can also
                paste or drop images here.
              </p>
            ) : null}
            {attachmentGalleryEntries.length > 0 ? (
              <div
                data-testid="vibe-attachments-scroll"
                className={cn(
                  "p-0.5",
                  attachmentGalleryEntries.length > 4 && "max-h-[22rem] overflow-y-auto",
                )}
              >
                <div
                  data-testid="vibe-attachments-grid"
                  className="grid grid-cols-2 auto-rows-max items-start gap-2.5"
                >
                  {itemAttachments.map((attachment, index) => (
                    <VibeAttachmentTile
                      key={attachment.id}
                      environmentId={environmentId}
                      attachment={attachment}
                      canRemove={canEditAttachments}
                      removing={uploadingAttachments}
                      onOpen={() => openGalleryAt(attachmentGalleryEntries, index)}
                      onRemove={() => void handleRemoveAttachment(attachment.id)}
                    />
                  ))}
                </div>
              </div>
            ) : !isMobile ? (
              <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-3 text-center text-xs text-muted-foreground">
                No attachments yet. Paste, drop, or add images for the agents.
              </p>
            ) : null}
          </section>

          {/* Agent Screenshots — bounded height (~4 visible at a time) with scroll-to-load */}
          {images.length > 0 ? (
            <section className="flex shrink-0 flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3
                  aria-live="polite"
                  aria-atomic="true"
                  className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}
                >
                  Verification screenshots ({images.length})
                </h3>
                {images.length > SCREENSHOT_PAGE_SIZE ? (
                  <span className="text-micro tabular-nums text-muted-foreground">
                    Showing {Math.min(visibleScreenshotCount, images.length)} of {images.length}
                  </span>
                ) : null}
              </div>
              <div className="overflow-hidden rounded-xl border border-border/60 bg-muted/15">
                <div
                  role="region"
                  aria-label="Verification screenshots"
                  onScroll={(event) => {
                    const target = event.currentTarget;
                    if (
                      target.scrollTop > 0 &&
                      visibleScreenshotCount < images.length &&
                      lastScreenshotScrollLoadCountRef.current !== visibleScreenshotCount &&
                      target.scrollHeight - target.scrollTop - target.clientHeight < 100
                    ) {
                      lastScreenshotScrollLoadCountRef.current = visibleScreenshotCount;
                      setVisibleScreenshotCount((prev) =>
                        Math.min(images.length, prev + SCREENSHOT_PAGE_SIZE),
                      );
                    }
                  }}
                  className="max-h-[16.5rem] overflow-y-auto p-2"
                >
                  <div className="grid grid-cols-2 auto-rows-max items-start gap-2">
                    {images.slice(0, visibleScreenshotCount).map((image, index) => (
                      <VibeScreenshotTile
                        key={`${image.threadId}:${image.attachmentId}`}
                        environmentId={environmentId}
                        image={image}
                        onOpen={() => openGalleryAt(screenshotGalleryEntries, index)}
                      />
                    ))}
                  </div>
                </div>
                {visibleScreenshotCount < images.length ? (
                  <div className="flex justify-center border-t border-border/60 bg-background/40 px-2 py-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="h-6 text-muted-foreground hover:text-foreground"
                      onClick={() =>
                        setVisibleScreenshotCount((prev) =>
                          Math.min(images.length, prev + SCREENSHOT_PAGE_SIZE),
                        )
                      }
                    >
                      Load more ({images.length - visibleScreenshotCount} remaining)
                    </Button>
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}

          {/* Preserved Builder summary (kept even after the Builder chat is archived/settled) */}
          {item.submittedSummary ? (
            <section className="flex flex-col gap-2">
              <h3 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>Builder summary</h3>
              <div className="min-w-0 rounded-xl border border-border/75 bg-background/60 p-3 text-xs leading-relaxed text-foreground">
                <ChatMarkdown
                  text={item.submittedSummary}
                  cwd={markdownCwd}
                  environmentId={environmentId}
                  threadRef={activeThreadRef}
                  lineBreaks
                  minSemanticHeadingLevel={4}
                  className="chat-markdown-compact text-xs leading-relaxed text-foreground"
                />
              </div>
            </section>
          ) : null}

          {/* Preserved Merge Agent audit summary, version badge, and chat link */}
          {item.releaseSummary || item.releaseVersion || item.releaseThreadId ? (
            <section className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <h3 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>Merge</h3>
                  {item.releaseVersion ? (
                    <span className="max-w-full min-w-0 truncate rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-micro font-semibold text-emerald-700 dark:text-emerald-300">
                      {item.releaseVersion}
                    </span>
                  ) : null}
                  {item.mergedCommit ? (
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-micro text-muted-foreground">
                      {item.mergedCommit.slice(0, 8)}
                    </span>
                  ) : null}
                </div>
                {item.releaseThreadId ? (
                  <Link
                    to="/$environmentId/$threadId"
                    search={{ vibeParent: item.workerThreadId ?? undefined }}
                    params={buildThreadRouteParams(
                      scopeThreadRef(environmentId, item.releaseThreadId),
                    )}
                    className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-primary hover:underline"
                  >
                    Merge chat
                    <ExternalLinkIcon className="size-3" />
                  </Link>
                ) : null}
              </div>
              {item.releaseSummary ? (
                <div className="min-w-0 rounded-xl border border-border/75 bg-background/60 p-3 text-xs leading-relaxed text-foreground">
                  <ChatMarkdown
                    text={item.releaseSummary}
                    cwd={markdownCwd}
                    environmentId={environmentId}
                    threadRef={releaseThreadRef}
                    lineBreaks
                    minSemanticHeadingLevel={4}
                    className="chat-markdown-compact text-xs leading-relaxed text-foreground"
                  />
                </div>
              ) : null}
            </section>
          ) : null}

          {/* Review history — bounded & scrollable for long critiques */}
          <section className="flex flex-col gap-2">
            <h3 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
              Reviews ({orderedReviews.length})
            </h3>
            {canAcceptAsIs && hasInvalidatedGradedReview ? (
              <p className="text-caption text-muted-foreground">
                Reviews from before or at a merge conflict, deploy error, or failed merge check
                cannot be accepted.
              </p>
            ) : null}
            {canAcceptAsIs &&
            acceptHeld &&
            effectiveAcceptHold &&
            latestAcceptableReview !== null ? (
              <p className="text-caption text-muted-foreground">
                Accepting a review round is paused while the board hold is active:{" "}
                {effectiveAcceptHold}
              </p>
            ) : null}
            {(() => {
              const hasPassedReview = orderedReviews.some(
                (review) =>
                  review.status === "passed" &&
                  review.round > (item.reviewInvalidatedThroughRound ?? 0),
              );
              const stagedWithoutReview =
                item.skipReview === true &&
                (item.status === "ready-to-release" ||
                  item.status === "merging" ||
                  item.status === "done") &&
                !hasPassedReview;
              return (
                <>
                  {stagedWithoutReview ? (
                    <div
                      data-slot="vibe-detail-review-skipped"
                      className="rounded-xl border border-violet-500/30 bg-violet-500/8 px-3.5 py-2.5 text-xs leading-relaxed text-violet-900 dark:text-violet-200"
                    >
                      {orderedReviews.length === 0
                        ? "Review skipped — moved straight to Staged without Reviewer grades."
                        : "Review skipped on the latest hand-in — moved straight to Staged without Reviewer grades."}
                    </div>
                  ) : null}
                  {orderedReviews.length === 0 ? (
                    stagedWithoutReview ? null : (
                      <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-4 text-center text-xs text-muted-foreground">
                        {item.skipReview
                          ? "No reviews yet — Skip review is on, so this ticket will move straight to Staged on hand-in."
                          : "No reviews yet."}
                      </p>
                    )
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      {orderedReviews.map((review, index) => {
                        const reviewAcceptable =
                          canAcceptAsIs && isVibeReviewAcceptable(item, review);
                        const reviewAcceptOutcome = reviewAcceptable
                          ? describeVibeAcceptOutcome({
                              item,
                              targetReview: review,
                              releaseApproval,
                              targetBranch,
                              activeMergeCount,
                              activeDeployCount,
                            })
                          : null;
                        return (
                          <VibeReviewCard
                            key={review.reviewId}
                            environmentId={environmentId}
                            markdownCwd={markdownCwd}
                            review={review}
                            defaultExpanded={index === 0}
                            waitsForComputer={
                              item.computerWait !== undefined &&
                              item.computerWait.agentRunning !== true &&
                              (review.status === "running" || review.status === "paused")
                            }
                            canAccept={reviewAcceptable}
                            acceptDisabledReason={acceptHeld ? effectiveAcceptHold : null}
                            acceptTooltip={reviewAcceptOutcome?.buttonTooltip}
                            onAcceptReview={(selected) => setPendingAcceptReview(selected)}
                          />
                        );
                      })}
                    </div>
                  )}
                </>
              );
            })()}
          </section>

          <DurableJobs
            key={JSON.stringify([environmentId, item.itemId])}
            environmentId={environmentId}
            item={item}
          />

          {/* Progress notes — bounded, paginated & keyboard-scrollable */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
                Activity ({groupedNotes.length})
              </h3>
              {groupedNotes.length > ACTIVITY_PAGE_SIZE ? (
                <span className="text-micro tabular-nums text-muted-foreground">
                  Showing {Math.min(visibleNoteCount, groupedNotes.length)} of {groupedNotes.length}
                </span>
              ) : null}
            </div>
            {groupedNotes.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border/70 px-3.5 py-4 text-center text-xs text-muted-foreground">
                No activity recorded yet.
              </p>
            ) : (
              <ol
                tabIndex={0}
                aria-label="Activity"
                onScroll={(event) => {
                  const target = event.currentTarget;
                  if (
                    target.scrollTop > 0 &&
                    visibleNoteCount < groupedNotes.length &&
                    target.scrollHeight - target.scrollTop - target.clientHeight < 100
                  ) {
                    setVisibleNoteCount((prev) =>
                      Math.min(groupedNotes.length, prev + ACTIVITY_PAGE_SIZE),
                    );
                  }
                }}
                className="flex max-h-52 min-w-0 flex-col gap-1.5 overflow-x-hidden overflow-y-auto rounded-lg pr-0.5 focus-visible:outline-2 focus-visible:outline-ring"
              >
                {visibleNotes.map((entry) => {
                  if (entry.kind === "interrupt-rollup") {
                    const expanded = expandedInterruptRollups.has(entry.key);
                    const detailsId = `vibe-interrupt-rollup-${entry.key}`;
                    const summary = formatInterruptRollupSummary(entry, clockNowMs);
                    const firstLabel = formatActivityTimestampDetail(
                      entry.firstOccurredAt,
                      clockNowMs,
                    );
                    const lastLabel = formatActivityTimestampDetail(
                      entry.lastOccurredAt,
                      clockNowMs,
                    );
                    return (
                      <li
                        key={entry.key}
                        data-testid="vibe-activity-interrupt-rollup"
                        aria-label={`System interrupt roll-up: ${summary}`}
                        className="min-w-0 shrink-0 rounded-lg border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2 text-xs leading-relaxed text-foreground"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="inline-flex items-center rounded bg-amber-500/15 px-1.5 py-0.5 text-micro font-medium uppercase tracking-wider text-amber-800 dark:text-amber-300">
                              System
                            </span>
                            <span className="inline-flex min-w-0 items-center gap-1 font-medium tabular-nums text-amber-900 dark:text-amber-200">
                              <RepeatIcon className="size-3 shrink-0" aria-hidden="true" />
                              <span className="truncate">{summary}</span>
                            </span>
                          </div>
                          <button
                            type="button"
                            aria-expanded={expanded}
                            aria-controls={detailsId}
                            onClick={() => toggleInterruptRollup(entry.key)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            {expanded ? (
                              <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
                            ) : (
                              <ChevronRightIcon className="size-3 shrink-0" aria-hidden="true" />
                            )}
                            <span>{expanded ? "Hide details" : "Details"}</span>
                          </button>
                        </div>
                        {expanded ? (
                          <div
                            id={detailsId}
                            className="mt-2 space-y-1.5 border-t border-amber-500/20 pt-2 text-caption text-muted-foreground"
                          >
                            <div className="flex flex-wrap gap-x-3 gap-y-0.5 tabular-nums">
                              {firstLabel ? (
                                <span>
                                  First: <span className="text-foreground/85">{firstLabel}</span>
                                </span>
                              ) : null}
                              {lastLabel ? (
                                <span>
                                  Last: <span className="text-foreground/85">{lastLabel}</span>
                                </span>
                              ) : null}
                            </div>
                            {entry.recentTimestamps.length > 0 ? (
                              <div className="space-y-0.5">
                                <span className="text-micro font-medium uppercase tracking-wider text-muted-foreground">
                                  Recent occurrences ({entry.recentTimestamps.length})
                                </span>
                                <ul className="flex flex-wrap gap-1">
                                  {entry.recentTimestamps.map((ts) => {
                                    const formatted = formatActivityTimestampDetail(ts, clockNowMs);
                                    return (
                                      <li
                                        key={ts}
                                        className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-micro tabular-nums text-foreground/80"
                                      >
                                        {formatted ?? ts}
                                      </li>
                                    );
                                  })}
                                </ul>
                              </div>
                            ) : null}
                            <ChatMarkdown
                              text={entry.text}
                              cwd={markdownCwd}
                              environmentId={environmentId}
                              lineBreaks
                              minSemanticHeadingLevel={4}
                              className="chat-markdown-compact text-xs leading-relaxed text-muted-foreground"
                            />
                          </div>
                        ) : null}
                      </li>
                    );
                  }

                  const note = entry.note;
                  return (
                    <li
                      key={entry.key}
                      aria-label={note.kind === "system" ? "System note" : "Progress note"}
                      className={cn(
                        "min-w-0 shrink-0 rounded-lg border border-border/70 px-3 py-2 text-xs leading-relaxed",
                        note.kind === "system"
                          ? "bg-muted/30 text-muted-foreground"
                          : "bg-background/80 text-foreground",
                      )}
                    >
                      {note.kind === "system" ? (
                        <span className="mb-1 inline-flex items-center rounded bg-muted/70 px-1.5 py-0.5 text-micro font-medium uppercase tracking-wider text-muted-foreground">
                          System
                        </span>
                      ) : null}
                      <ChatMarkdown
                        text={note.text}
                        cwd={markdownCwd}
                        environmentId={environmentId}
                        threadRef={note.kind === "progress" ? activeThreadRef : undefined}
                        lineBreaks
                        minSemanticHeadingLevel={4}
                        className={cn(
                          "chat-markdown-compact text-xs leading-relaxed",
                          note.kind === "system" ? "text-muted-foreground" : "text-foreground",
                        )}
                      />
                    </li>
                  );
                })}
                {visibleNoteCount < groupedNotes.length ? (
                  <li className="flex shrink-0 justify-center py-0.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="h-6 text-muted-foreground hover:text-foreground"
                      onClick={() =>
                        setVisibleNoteCount((prev) =>
                          Math.min(groupedNotes.length, prev + ACTIVITY_PAGE_SIZE),
                        )
                      }
                    >
                      Load older ({groupedNotes.length - visibleNoteCount} remaining)
                    </Button>
                  </li>
                ) : null}
              </ol>
            )}
          </section>
        </div>

        {isMobile ? <MobileDetailFocusTrap panelRef={panelRef} /> : null}
        {canCancelMerge ? (
          <div className="flex shrink-0 items-center justify-between border-t border-border/80 px-4 py-3">
            {confirmCancelMerge ? (
              <div
                role="group"
                aria-label="Confirm cancelling the merge"
                className="flex w-full flex-wrap items-center justify-between gap-2 text-xs"
              >
                <span className="min-w-0 flex-1 basis-56 leading-relaxed">
                  <span className="font-medium text-foreground">
                    Stop merging into {mergeTarget}?
                  </span>{" "}
                  <span className="text-muted-foreground">
                    If it hasn't landed yet, {mergeTarget} is left as it is. The item moves to Needs
                    you with Retry merge, and its worktree is kept.
                  </span>
                </span>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => setConfirmCancelMerge(false)}
                  >
                    Keep merging
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    disabled={saving}
                    onClick={() => void handleCancelMerge()}
                  >
                    Cancel merge
                  </Button>
                </div>
              </div>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={saving}
                className="text-muted-foreground hover:text-destructive"
                onClick={() => setConfirmCancelMerge(true)}
              >
                <CircleStopIcon className="size-3.5" aria-hidden="true" />
                Cancel merge
              </Button>
            )}
          </div>
        ) : null}
        {canDelete ? (
          <div className="flex shrink-0 flex-col gap-2 border-t border-border/80 px-4 py-3">
            {confirmDelete ? (
              <>
                {deleteError ? (
                  <div
                    role="alert"
                    data-testid="vibe-detail-delete-error"
                    className="flex flex-col gap-1.5 rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    <VibeCollapsibleText
                      text={deleteError}
                      clampLines={2}
                      expandLabel="Show full error"
                      className="leading-snug"
                    />
                    {abandonsDeploy && item.deployRecovery ? (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                        {vibeHoldDecisionRefusal(item, "cancel") === null ? (
                          <span className="leading-snug text-muted-foreground">
                            To keep this item instead, choose Cancel blocker under Deploy recovery.
                            It drops the hold and leaves the failure open in Merge History.
                          </span>
                        ) : null}
                        {onOpenDeployHistory ? (
                          <Button
                            ref={deleteHistoryButtonRef}
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() =>
                              onOpenDeployHistory(() => deleteHistoryButtonRef.current)
                            }
                          >
                            {item.deployRecovery.capacityHold
                              ? "View unresolved merges"
                              : "Open Merge History"}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <div
                  role="group"
                  aria-label="Confirm deleting this item"
                  className="flex w-full flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <span className="min-w-0 flex-1 basis-56 leading-relaxed">
                    <span className="font-medium text-destructive">
                      {deleting
                        ? abandonsDeploy
                          ? "Abandoning the deploy and deleting this item…"
                          : "Deleting this item…"
                        : abandonsDeploy
                          ? `Abandon the failed deploy of ${formatHeldDeployLabels(heldDeployLabels)} and delete this item?`
                          : item.keepWorktree
                            ? "Delete item and keep its worktree?"
                            : "Delete this item?"}
                    </span>
                    {!deleting && (abandonsDeploy || deleteConsequence) ? (
                      <span className="block text-muted-foreground">
                        {abandonsDeploy
                          ? "The board hold is released and Merge History records the deploy as abandoned. Nothing is redeployed. "
                          : ""}
                        {deleteConsequence}
                      </span>
                    ) : null}
                  </span>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={saving || decisionBusy || savingRetention}
                      onClick={() => {
                        setConfirmDelete(false);
                        setDeleteError(null);
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      ref={deleteConfirmButtonRef}
                      type="button"
                      size="xs"
                      variant="destructive"
                      aria-busy={deleting || undefined}
                      disabled={saving || decisionBusy || savingRetention}
                      onClick={() => void handleDelete()}
                    >
                      {deleting ? <Spinner aria-hidden="true" className="size-3" /> : null}
                      {deleting
                        ? "Deleting…"
                        : abandonsDeploy
                          ? "Abandon deploy & delete"
                          : "Delete"}
                    </Button>
                  </div>
                </div>
              </>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={saving || decisionBusy || savingRetention}
                className="self-start text-muted-foreground hover:text-destructive"
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2Icon className="size-3.5" />
                {abandonsDeploy ? "Abandon deploy & delete" : "Delete item"}
              </Button>
            )}
          </div>
        ) : null}
      </Surface>

      {markDeployedEntry ? (
        <VibeMarkDeployedDialog
          environmentId={environmentId}
          entry={markDeployedEntry}
          finalFocus={() => markDeployedButtonRef.current ?? deployHistoryButtonRef.current}
          onClose={() => setMarkDeployedEntry(null)}
        />
      ) : null}

      <Dialog
        open={effectivePendingAcceptReview !== null}
        onOpenChange={(open) => !open && setPendingAcceptReview(null)}
      >
        <DialogContent className="sm:max-w-md">
          {(() => {
            if (effectivePendingAcceptReview === null) return null;
            const target =
              effectivePendingAcceptReview === "latest"
                ? latestAcceptableReview
                : effectivePendingAcceptReview;
            const lowest = target ? lowestVibeGrade(target.grades) : null;
            const outcome = describeVibeAcceptOutcome({
              item,
              targetReview: target,
              releaseApproval,
              targetBranch,
              activeMergeCount,
              activeDeployCount,
            });
            const needsCaution = outcome.willStopActiveTurn || outcome.willResetWorktree;
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="flex items-center gap-2 pr-8 text-base">
                    {needsCaution ? (
                      <AlertTriangleIcon
                        className="size-4 shrink-0 text-amber-500"
                        aria-hidden="true"
                      />
                    ) : (
                      <CheckCircle2Icon
                        className="size-4 shrink-0 text-emerald-500"
                        aria-hidden="true"
                      />
                    )}
                    {target
                      ? `Accept Round ${target.round}${lowest ? ` (min ${lowest})` : ""}?`
                      : "Accept current work as Staged?"}
                  </DialogTitle>
                  <DialogDescription className="text-xs leading-relaxed">
                    {outcome.snapshotSummary}
                  </DialogDescription>
                </DialogHeader>
                <DialogPanel className="flex flex-col gap-3">
                  <div className="space-y-2 rounded-xl border border-border/75 bg-muted/30 p-3 text-xs leading-relaxed">
                    <div className="flex items-start gap-2 text-foreground">
                      <RocketIcon
                        className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                        aria-hidden="true"
                      />
                      <span className="min-w-0">{outcome.destinationSummary}</span>
                    </div>
                    <div className="flex items-start gap-2 text-muted-foreground">
                      <ShieldCheckIcon
                        className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                        aria-hidden="true"
                      />
                      <span className="min-w-0">{outcome.pipelineSafetySummary}</span>
                    </div>
                  </div>
                </DialogPanel>
                <DialogFooter>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => setPendingAcceptReview(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={saving || acceptHeld || !canAcceptAsIs}
                    onClick={() =>
                      effectivePendingAcceptReview !== null &&
                      void handleConfirmAccept(effectivePendingAcceptReview)
                    }
                  >
                    <CheckCircle2Icon className="size-3.5" aria-hidden="true" />
                    {saving
                      ? "Accepting…"
                      : outcome.willResetWorktree
                        ? "Reset & Accept"
                        : "Accept"}
                  </Button>
                </DialogFooter>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {continueAnywayWait ? (
        <VibeContinueAnywayDialog
          environmentId={environmentId}
          item={item}
          opened={continueAnywayWait}
          finalFocus={() =>
            continueAnywayTriggerRef.current?.isConnected ? continueAnywayTriggerRef.current : null
          }
          onClose={() => setContinueAnywayWait(null)}
        />
      ) : null}

      <VibeLightboxHost fullScreenMobile={isCompactMobileViewer} hostRef={lightboxRef} />
      {shouldHydrateDetail && typeof vibeEnvironment.itemDetail === "function" ? (
        <VibeDoneItemDetailHydrator
          environmentId={environmentId}
          itemId={item.itemId}
          onDetail={setHydratedDetailState}
        />
      ) : null}
    </ExpandedImagePreviewProvider>
  );
  return isMobile ? (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      {content}
    </Dialog>
  ) : (
    content
  );
}

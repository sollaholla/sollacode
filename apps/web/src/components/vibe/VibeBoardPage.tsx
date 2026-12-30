import { autoIntakeRoute, unavailableIntakeMessage } from "./autoIntakeRoute";
import { usePendingActionGuard } from "./usePendingActionGuard";
import { VibeSharedProvider, vibeSharedRoute } from "./VibeSharedProvider";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { createPortal } from "react-dom";
import { isBuiltInProject } from "@t3tools/client-runtime/state/project-statistics";
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { selectRunningSubprocessTerminalIds } from "@t3tools/client-runtime/state/terminal";
import {
  countActiveVibeAgentsFromItems,
  countVibeWorkingItems,
  resolveVibeBoardDisplayStatus,
} from "@t3tools/client-runtime/state/vibe-board-status";
import type { VibeTicketRoleModelOverrides } from "@t3tools/client-runtime/state/vibe-item-models";
import {
  isVibeUsagePaused,
  type VibeUsagePausedItem,
} from "@t3tools/client-runtime/state/vibe-model-switch";
import {
  createDefaultVibeScheduleDraft,
  draftToVibeSchedule,
  getVibeItemSchedulePresentation,
  type VibeScheduleDraft,
} from "@t3tools/client-runtime/state/vibe-schedule";
import { isVibeItemHeldBySchedule } from "@t3tools/shared/vibeSchedule";
import {
  ProviderDriverKind,
  VIBE_DEFAULT_RELEASE_APPROVAL,
  VIBE_GRADES,
  VIBE_ITEM_PRIORITIES,
  VIBE_ITEM_TYPES,
  VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_MAX_TAGS_PER_ITEM,
  type ChatImageAttachment,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProjectScript,
  type ProviderAccountSwitchState,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
  type UploadChatImageAttachment,
  type VibeAutoIntakeRun,
  type VibeBoard,
  type VibeDeployMode,
  type VibeGrade,
  type VibeItem,
  type VibeItemId,
  type VibeMergeHeldItem,
  type VibeItemPriority,
  type VibeItemType,
  type VibeKeptWorktreeDetail,
  type VibeStorageCleanupResult,
  type VibeNote,
  type VibeReleaseHistoryEntry,
  type VibeResourceEstimate,
  type VibeReview,
  type VibeReleaseId,
  type VibeTag,
  type VibeTagStylesMap,
  TurnId,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { VibeItemReset } from "./VibeItemReset";
import { KeepWorktreeSwitch, StorageSummary, WorktreeRow, storageRows } from "./WorktreeStorage";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { createModelSelection, EFFORT_OPTION_DESCRIPTOR_IDS } from "@t3tools/shared/model";
import { projectScriptRuntimeEnv, scriptsForThread } from "@t3tools/shared/projectScripts";
import { isSingleLoginDriver } from "@t3tools/shared/providerDriver";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
import {
  describeVibeFinishedWorktrees,
  isVibeContained,
  isVibeItemWaiting,
  describeVibeMergeGroup,
  canAcceptVibeItem,
  describeVibeAcceptOutcome,
  describeVibeBoardHold,
  findVibeStuckWaits,
  formatVibeItemStatusLabel,
  formatVibePriorityBlockerRefusal,
  formatVibeReleaseDeployLabel,
  formatVibeResourceEstimate,
  formatVibeResourceWaitLabel,
  getVibeItemAcceptIneligibilityReason,
  hasUnacknowledgedDeployFailure,
  hasVibeDeployConfig,
  isActiveDeploy,
  isKnownVibeItemStatus,
  isVibeItemAcceptHeld,
  isVibeItemInShippedArchive,
  latestAcceptableVibeReview,
  lowestVibeGrade,
  resolveVibeAllowedTags,
  resolveVibeItemWorkflowChats,
  resolveVibeManualDeployBannerState,
  resolveVibeRepairedDeployBannerState,
  sameVibeWorkspacePath,
  vibeActivationBlocker,
  vibeCanActivate,
  vibeWaitsForStoppingChats,
  vibeColumnForItem,
  vibeItemAwaitsReviewerEditDecision,
  vibeItemHoldVetoed,
  vibeItemHoldsAgentSlot,
  vibeWaitsToMerge,
  type VibeItemWorkflowChats,
  isVibeWaitingForMergeGroup,
} from "@t3tools/shared/vibe";
import { describeVibeAttention } from "@t3tools/shared/vibeAttention";
import { Link, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowDownToLineIcon,
  ArrowLeftIcon,
  ArrowLeftRightIcon,
  ArrowUpIcon,
  ArrowUpToLineIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ClockIcon,
  CloudUploadIcon,
  CompassIcon,
  EllipsisIcon,
  ExternalLinkIcon,
  FolderIcon,
  GitBranchIcon,
  GripVerticalIcon,
  HardDriveIcon,
  HammerIcon,
  InboxIcon,
  LayersIcon,
  LoaderCircleIcon,
  MessageCircleQuestionIcon,
  PaperclipIcon,
  PauseCircleIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RepeatIcon,
  RocketIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquareIcon,
  TagIcon,
  Trash2Icon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import {
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type ComponentProps,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { useLatestRef } from "../../hooks/useLatestRef";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useIsMobile, useMediaQuery } from "../../hooks/useMediaQuery";
import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { useTerminalSessionReconciliation } from "../../hooks/useTerminalSessionReconciliation";
import { VibeActionIcon } from "./VibeActionIcon";
import { VibeAddSlotMenuItem, vibeAddSlotOffer, type VibeAddSlotOffer } from "./VibeAddSlot";
import { cn, isMacPlatform } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";
import { resolveProjectScriptTerminalTarget } from "../../projectScripts";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectAppModelWithHighEffort,
} from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { useProviderUsageStore } from "../../providerUsageStore";
import { readThreadShell, useProjects } from "../../state/entities";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { terminalEnvironment } from "../../state/terminal";
import { useKnownTerminalSessions, useTerminalMetadataLoaded } from "../../state/terminalSessions";
import { threadEnvironment } from "../../state/threads";
import { vibeEnvironment } from "../../state/vibe";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestTerminalGeometryActivation } from "../../terminalGeometryActivation";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { DEFAULT_THREAD_TERMINAL_ID } from "../../types";
import { useVibeNavigationStore } from "../../vibeStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  buildThreadTurnInterruptInput,
  LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
  LastInvokedScriptByProjectSchema,
} from "../ChatView.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { useEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { HostVitalsChip } from "../chat/HostVitalsChip";
import { ProviderAccountActionDialog } from "../chat/ProviderAccountActionDialog";
import {
  providerNeedsAccountRepair,
  type RequestProviderAccountAction,
} from "../chat/providerAccountActions";
import { ProviderAccountSwitchOverlay } from "../chat/ProviderAccountSwitchOverlay";
import { ProviderAccountHistoryPanel } from "../chat/ProviderAccountHistoryPanel";
import { ClaudeAccountsPanel, ProviderAccountSwitcher } from "../chat/ProviderAccountSwitcher";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { PROVIDER_ICON_BY_PROVIDER } from "../chat/providerIconUtils";
import { deriveProviderUsageReports, ProviderUsageBar } from "../chat/ProviderUsageBar";
import { TraitsPicker } from "../chat/TraitsPicker";
import {
  useChatProviderAccountSwitch,
  type PendingClaudeAccountLogin,
} from "../chat/useChatProviderAccountSwitch";
import { useClaudeAccountManagement } from "../chat/useClaudeAccountManagement";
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
import {
  focusElementIfAvailable,
  restoreFocusWhenBackgroundInteractive,
  syncAriaHiddenInert,
} from "../ui/modalInert";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { SidebarTrigger } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { TOOLBAR_CONTROL_OUTLINE_SURFACE } from "../ui/toolbar-control";
import { describeVibeWorkingCount, VibeWorkingCount } from "./VibeWorkingCount";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { isCoarsePointerDevice } from "../ui/useVisualViewportInsetStyle";
import { extractTransferImages, readClipboardFiles } from "../../lib/clipboardFiles";
import {
  selectFailedAutoIntakeRuns,
  selectQueuedAutoIntakeRuns,
  VibeLiveAutoIntakeCard,
  VibeFailedAutoIntakeCard,
  VibeQueuedAutoIntakeCard,
} from "./VibeAutoIntakeCard";
import { VibeBoardProjectControls, vibeBoardTerminalThreadId } from "./VibeBoardProjectControls";
import { VibeBoardStatusBadge, VibeBoardStatusLight } from "./VibeBoardStatusBadge";
import { VibeHoldDecisionControls } from "./VibeHoldDecisionControls";
import {
  VibeBoardSteerDialog,
  VibeBoardSteeringStrip,
  type VibeBoardSteerOutcome,
} from "./VibeBoardSteerControl";
import { VibeBoardTerminalDrawer } from "./VibeBoardTerminalDrawer";
import { VibeBulkBar, VibeBulkSelectToggle } from "./VibeBulkSelect";
import { VibeSwitchModelDialog } from "./VibeSwitchModelDialog";
import { useVibeBulkSelect } from "./useVibeBulkSelect";
import type { VibeBulkLane } from "./vibeBulkSelection";
import { useAutoDequeueResumeLabel, VibeAutoDequeueTimer } from "./VibeAutoDequeueTimer";
import {
  describeVibeEndedWait,
  vibeEndWaitLabel,
  vibeItemWait,
  VibeWaitBadge,
  VibeWaitLine,
} from "./VibeItemWait";
import { announceVibeComputerCheck, VibeComputerWaitLine } from "./VibeComputerWait";
import {
  VibeStuckBadge,
  vibeUnblockLabel,
  VibeUnblockButton,
  VibeUnblockIcon,
  type VibeStuckCardWait,
  type VibeUnblockHandler,
} from "./VibeStuckWait";
import {
  vibeContainedInActions,
  VibeContainedInDialog,
  vibeItemCanBeContained,
} from "./VibeContainedIn";
import {
  describeVibeHeldItems,
  describeVibeMergeHold,
  VibeCardMoreMenu,
  vibeItemCanHoldMerge,
  VibeMergeAfterDialog,
  VibeMergeAnywayDialog,
  vibeMergeHoldActions,
  VibeMergeHoldLine,
  type VibeMergeHoldAction,
  type VibeMergeHoldHandlers,
} from "./VibeMergeHold";
import {
  describeVibeGroupedItems,
  vibeItemCanGroupMerge,
  vibeMergeGroupActions,
  VibeMergeGroupDialog,
  VibeMergeGroupLine,
  type VibeMergeGroupHandlers,
} from "./VibeMergeGroup";
import { VibeCollapsibleText } from "./VibeCollapsibleText";
import { ColumnEmptyState } from "./VibeColumnEmptyState";
import { VibeDeployEtaProgress } from "./VibeDeployEtaProgress";
import { resolveDeployRecoveryCarriedProvenance } from "./vibeCarriedReleaseProvenance";
import { VibeInlineTagAdder } from "./VibeInlineTagAdder";
import { VibeItemQuestionChip } from "./VibeItemQuestions";
import { VIBE_BLOCKER_LABEL, VibeBlockerTag, vibeBlockerKind } from "./VibeBlockerTag";
import {
  VibeItemRoleModelChip,
  type VibeItemRoleModelConfig,
  type VibeItemRoleModelUpdateOutcome,
} from "./VibeItemRoleModelChip";
import {
  useVibeItemSteer,
  VibeItemSteerPanel,
  VibeItemSteerTrigger,
  type VibeItemSteerHandler,
  type VibeItemSteerOutcome,
} from "./VibeItemSteerControl";
import { VibeItemDetailPanel, vibeItemCardFocusId } from "./VibeItemDetailPanel";
import { VibeScheduleEditor, VibeSchedulePriorityBadge } from "./VibeScheduleEditor";
import {
  useKeepWhileSearching,
  VibeLaneBody,
  VibeLaneMatches,
  VibeLaneNoMatches,
  VibeLaneSearchField,
  VibeSearchableLane,
  VibeTicketTitle,
} from "./VibeLaneSearch";
import { VibeManageTagsDialog } from "./VibeManageTagsDialog";
import { VibeReleaseDialog } from "./VibeReleaseDialog";
import {
  VibeRequestComposer,
  type VibeAttachmentFeedback,
  type VibeDraftAttachment,
} from "./VibeRequestComposer";
import {
  VibeBoardFastModeProvider,
  VibeBoardFastModeSetting,
  VibeFastModeBadge,
  VibeFastModePicker,
  useVibeBoardFastMode,
} from "./VibeFastMode";
import {
  VibePriorityAllocationBadge,
  VibePriorityAllocationField,
  showsVibePriorityAllocationBadge,
} from "./VibePriorityAllocation";
import {
  VibeSkipReviewBadge,
  VibeSkipReviewField,
  showsVibeSkipReviewBadge,
} from "./VibeSkipReview";
import {
  resolveVibeItemFastMode,
  vibeFastModeOverrideOf,
  type VibeFastModeChoice,
} from "@t3tools/client-runtime/state/vibe-fast-mode";
import {
  activeVibeTagFilterCount,
  EMPTY_VIBE_TAG_FILTER,
  hasActiveVibeTagFilter,
  itemMatchesVibeTagFilter,
  VibeTagFilterBar,
  type VibeTagFilterState,
} from "./VibeTagFilterBar";
import {
  readImageFilesToUploads,
  resolveItemTypePresentation,
  resolvePriorityPresentation,
  VIBE_ITEM_TYPE_META,
  VIBE_PRIORITY_META,
  vibeCustomTagClassName,
} from "./vibeTags";
import {
  applyOptimisticQueueOrder,
  DONE_DROPPABLE_ID,
  IN_PROGRESS_DROPPABLE_ID,
  isQueueReorderLocked,
  isVibeItemSwappable,
  QUEUE_DROPPABLE_ID,
  reorderQueuedIds,
  resolveVibeBoardCollision,
  shouldClearOptimisticQueueOrder,
  type OptimisticQueueOrder,
  type VibeDragItemData,
  type VibeDragItemKind,
} from "./vibeBoardDnd";
import type { VibeBoardAction } from "./vibeBoardAction";
import { buildVibeRolePresets } from "./vibePresets";
import {
  VibeHostResourcesSettingsSection,
  VibeHostResourcesStrip,
  VibeRequiredResourcesSelector,
} from "./VibeHostResources";
import {
  VIBE_COMPACT_INPUT_CLASS,
  VIBE_COMPACT_INPUT_INNER_CLASS,
  VIBE_FIELD_LABEL_CLASS,
  VIBE_NUMERIC_INPUT_CLASS,
  VIBE_NUMERIC_INPUT_INNER_CLASS,
} from "./vibeFieldStyles";
import {
  VibeWorktreeSettings,
  VibeWorktreeSizePill,
  describeVibeStart,
  formatVibeSpaceWait,
} from "./VibeWorktreeSettings";
import { VibeBackgroundLimitNotice } from "./VibeBackgroundLimitNotice";
import { VibeBoardStrip, VibeBoardStripActions, vibeBoardStripActionClass } from "./VibeBoardStrip";
import { VibeSchedulerStallBanner } from "./VibeSchedulerStallBanner";
import {
  useVibeConnectionRetry,
  VibeConnectionState,
  VibeLiveDataChip,
  vibeConnectionCopy,
} from "./VibeLiveConnection";
import {
  useActiveAutoIntakes,
  useBoardSteeringActive,
  type ActiveAutoIntake,
} from "./useVibeBoardChats";
import { useVibeLiveDataStatus } from "./useVibeLiveDataStatus";
import { VibeCardWorkflowChatActions } from "./VibeWorkflowChatLinks";
import {
  VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
  VIBE_DETAIL_ACTION_CONTROL_CLASS,
  VIBE_CARD_META_PILL_CLASS,
  VIBE_CARD_MONO_META_PILL_CLASS,
  VIBE_CARD_STATUS_BADGE_CLASS,
  VIBE_CARD_TAG_PILL_CLASS,
} from "./vibeCardControls";
import {
  describeVibeCardActivity,
  formatWorkerActivityPresentation,
  isStalledEscalation,
  isVibeItemRunning,
  selectVibeCardNote,
  vibeCardShowsMovingTime,
} from "./vibeWorkerActivity";
import {
  useReleasesByItem,
  useRowsByItem,
  useSameEntriesWhileEqual,
  useSameWhileEqual,
} from "./vibeCardLists";
import { NO_SCROLL_ANCHORING, useKeepCardMounted, WindowedCards } from "./vibeWindowedCards";
import {
  readRememberedMobileColumn,
  writeRememberedMobileColumn,
  type MobileColumnKey,
} from "./vibeMobileLane";

const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");

const PRESET_AGENT_COUNTS = [1, 2, 3, 4] as const;
const CUSTOM_AGENTS_VALUE = "__custom__";
const FRESH_CHAT_TRADEOFF =
  "New threads may reduce mistakes and prompt bias carried over from earlier rounds. They get fewer prompt cache hits and use more tokens.";
const TICKET_CHAT_OPTION_CLASS =
  "rounded-md px-2.5 py-1 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring";
const MOBILE_MENU_ROW_CLASS =
  "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const VIBE_TOPBAR_ACTION_BASE_CLASS =
  "h-7 rounded-[10px] px-2 text-xs sm:text-xs @5xl/header-actions:px-2.5";
const VIBE_TOPBAR_OUTLINE_BUTTON_CLASS = cn(
  VIBE_TOPBAR_ACTION_BASE_CLASS,
  TOOLBAR_CONTROL_OUTLINE_SURFACE,
  "[&_svg:not([class*='text-'])]:text-current [&_svg:not([class*='opacity-'])]:opacity-100",
);
const CARD_ALERT_TYPE = "text-caption leading-relaxed";
const CARD_WARNING_COLOR = "text-amber-800 dark:text-amber-300";
const VIBE_LANE_MODE_PILL_BASE_CLASS =
  "inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 text-micro font-medium transition-colors";
const VIBE_LANE_MODE_PILL_AUTO_CLASS =
  "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300";
const VIBE_LANE_MODE_PILL_AUTO_INACTIVE_CLASS =
  "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-300";
const VIBE_LANE_MODE_PILL_MANUAL_CLASS = "border-border/80 bg-background/70 text-muted-foreground";
/** On the smallest phones a lane header keeps to one row by leaving out the icons beside its labels. */
const VIBE_LANE_HEADER_LABEL_ONLY_CLASS = "max-[359px]:[&>svg]:hidden";

const VIBE_LANE_MODE_TOGGLE_BASE_CLASS = cn(
  VIBE_LANE_MODE_PILL_BASE_CLASS,
  VIBE_LANE_HEADER_LABEL_ONLY_CLASS,
  "relative focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9",
);
const VIBE_LANE_MODE_TOGGLE_AUTO_CLASS = cn(
  VIBE_LANE_MODE_PILL_AUTO_CLASS,
  "hover:bg-emerald-500/20",
);
const VIBE_LANE_MODE_TOGGLE_AUTO_INACTIVE_CLASS = cn(
  VIBE_LANE_MODE_PILL_AUTO_INACTIVE_CLASS,
  "hover:bg-amber-500/20",
);
const VIBE_LANE_MODE_TOGGLE_MANUAL_CLASS = cn(
  VIBE_LANE_MODE_PILL_MANUAL_CLASS,
  "hover:text-foreground",
);
const AUTO_INTAKE_MODEL_STORAGE_KEY = "solla:vibe:autoIntakeModels";
const AUTO_INTAKE_MODEL_LEGACY_PREFIX = "solla:vibe:autoIntakeModel:";
const AUTO_INTAKE_MODEL_MAX_ENTRIES = 32;

type StorageUsage = Pick<VibeStorageCleanupResult, "usage" | "freeBytes" | "usageTruncated">;

function parseStoredModelSelection(raw: unknown): ModelSelection | null {
  if (!raw || typeof raw !== "object") return null;
  const parsed = raw as Partial<ModelSelection>;
  if (
    typeof parsed.instanceId === "string" &&
    parsed.instanceId.length > 0 &&
    typeof parsed.model === "string" &&
    parsed.model.length > 0
  ) {
    return createModelSelection(
      parsed.instanceId as ProviderInstanceId,
      parsed.model,
      Array.isArray(parsed.options) ? parsed.options : undefined,
    );
  }
  return null;
}

function readAutoIntakeModelMap(): Record<string, ModelSelection> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(AUTO_INTAKE_MODEL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const entries: Record<string, ModelSelection> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const selection = parseStoredModelSelection(value);
      if (selection) entries[key] = selection;
    }
    return entries;
  } catch {
    return {};
  }
}

function writeAutoIntakeModelMap(entries: Record<string, ModelSelection>): void {
  if (typeof window === "undefined") return;
  try {
    const keys = Object.keys(entries);
    const bounded =
      keys.length <= AUTO_INTAKE_MODEL_MAX_ENTRIES
        ? entries
        : Object.fromEntries(
            keys.slice(-AUTO_INTAKE_MODEL_MAX_ENTRIES).map((key) => [key, entries[key]!]),
          );
    window.localStorage.setItem(AUTO_INTAKE_MODEL_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota / private-mode errors.
  }
}

function readRememberedAutoIntakeModel(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): ModelSelection | null {
  if (typeof window === "undefined") return null;
  const mapKey = `${environmentId}:${projectId}`;
  const map = readAutoIntakeModelMap();
  if (map[mapKey]) return map[mapKey];
  // Migrate any legacy per-project key into the single bounded map.
  try {
    const legacyKey = `${AUTO_INTAKE_MODEL_LEGACY_PREFIX}${mapKey}`;
    const raw = window.localStorage.getItem(legacyKey);
    if (!raw) return null;
    const selection = parseStoredModelSelection(JSON.parse(raw));
    window.localStorage.removeItem(legacyKey);
    if (selection) {
      map[mapKey] = selection;
      writeAutoIntakeModelMap(map);
      return selection;
    }
  } catch {
    // Ignore corrupt localStorage entries.
  }
  return null;
}

function writeRememberedAutoIntakeModel(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  selection: ModelSelection,
): void {
  if (typeof window === "undefined") return;
  const mapKey = `${environmentId}:${projectId}`;
  const map = readAutoIntakeModelMap();
  delete map[mapKey];
  map[mapKey] = selection;
  writeAutoIntakeModelMap(map);
}
// Kept outside the component: new objects here make every draggable card redraw.
const DRAG_POINTER_OPTIONS = { activationConstraint: { distance: 6 } };
const DRAG_MEASURING = { droppable: { strategy: MeasuringStrategy.Always } };
const NO_RELEASES: ReadonlyArray<VibeReleaseHistoryEntry> = [];
const NO_ITEMS: ReadonlyArray<VibeItem> = [];

/**
 * The lane's name, its search bar, then its own controls, so that the bars line up across the board.
 * On a phone the lane tabs name the lane, and the bar comes first.
 */
const LANE_HEADER_CLASS =
  "flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b px-3 py-1.5 md:px-3.5 md:py-2.5";
const COLUMN_BODY_CLASS = cn(
  "flex min-h-0 flex-1 flex-col gap-2.5 max-md:px-3 max-md:py-2.5 md:overflow-y-auto md:p-3",
  NO_SCROLL_ANCHORING,
);

function selectionSignature(selection: ModelSelection | null): string {
  if (selection === null) return "null";
  const opts =
    selection.options && selection.options.length > 0
      ? [...selection.options]
          .toSorted((left, right) => left.id.localeCompare(right.id))
          .map((entry) => `${entry.id}=${JSON.stringify(entry.value)}`)
          .join("&")
      : "";
  return `${selection.instanceId}::${selection.model}::${opts}`;
}

function sameNullableSelection(left: ModelSelection | null, right: ModelSelection | null): boolean {
  return selectionSignature(left) === selectionSignature(right);
}

function formatCompactEffort(value: unknown): string | null {
  if (typeof value !== "string") return null;
  switch (value.toLowerCase()) {
    case "minimal":
      return "Min";
    case "low":
      return "Low";
    case "medium":
      return "Med";
    case "high":
      return "High";
    case "xhigh":
      return "XHigh";
    case "max":
      return "Max";
    default:
      return value.length > 0 ? value : null;
  }
}

function formatCompactRoleModel(
  selection: ModelSelection,
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>,
): string {
  const entry = instanceEntries.find((candidate) => candidate.instanceId === selection.instanceId);
  const lower = selection.model.toLowerCase();
  const model = entry?.models.find((candidate) => candidate.slug.toLowerCase() === lower);
  const name = model?.shortName ?? model?.name ?? selection.model;
  const effortOption = selection.options?.find((opt) =>
    EFFORT_OPTION_DESCRIPTOR_IDS.includes(opt.id),
  );
  const effort = formatCompactEffort(effortOption?.value);
  return effort ? `${name} (${effort})` : name;
}

type VibeClaudeAccountTarget =
  | "builder"
  | "advisor"
  | "reviewer"
  | "release"
  | "deploy"
  | "releaseDialog"
  | "deployDialog"
  | "autoIntake";

function roleAccountSelectionContext(role: string, environmentLabel: string | undefined) {
  const host = environmentLabel ? notificationDisplayText(environmentLabel) : "this environment";
  return `Choose an account for ${role} on ${host}. Select Apply to save the draft.`;
}

function TicketChatModeSetting({
  board,
  environmentId,
  projectId,
  settingsScrollRef,
  trailingSlot,
}: {
  readonly board: Pick<VibeBoard, "reuseChats" | "updatedAt">;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly settingsScrollRef: RefObject<HTMLDivElement | null>;
  readonly trailingSlot?: ReactNode;
}) {
  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const showInlineHelp = useMediaQuery("max-sm");
  const chatModeId = useId();
  const reuseChatDescriptionId = `${chatModeId}-reuse`;
  const freshChatDescriptionId = `${chatModeId}-fresh`;
  const [pending, setPending] = useState<{ readonly reuseChats: boolean } | null>(null);
  const [receipt, setReceipt] = useState<typeof board | null>(null);
  const saveTail = useRef(Promise.resolve());
  const noteRef = useRef<HTMLDivElement>(null);
  const revealNote = useRef(false);

  // The save response can arrive before the board subscription publishes its next snapshot.
  const savedMode = receipt && receipt.updatedAt >= board.updatedAt ? receipt : board;
  const reuseChats = pending?.reuseChats ?? savedMode.reuseChats;

  useLayoutEffect(() => {
    if (reuseChats || !revealNote.current) return;
    revealNote.current = false;
    const note = noteRef.current;
    const settings = settingsScrollRef.current;
    if (!note || !settings) return;

    // Reveal the new content before paint without scrolling the board or moving focus.
    const bottom =
      settings.getBoundingClientRect().top + settings.clientTop + settings.clientHeight;
    const clipped = Math.ceil(note.getBoundingClientRect().bottom - bottom);
    if (clipped > 0) settings.scrollTop += clipped;
  }, [reuseChats, settingsScrollRef]);

  function saveMode(reuseChats: boolean) {
    const choice = { reuseChats };
    revealNote.current = !reuseChats;
    setPending(choice);
    // Keep writes in input order when the user moves through the group during a save.
    saveTail.current = saveTail.current.then(async () => {
      const result = await updateBoard({ environmentId, input: { projectId, reuseChats } });
      if (result._tag === "Success") {
        const { reuseChats, updatedAt } = result.value.board;
        setReceipt({ reuseChats, updatedAt });
      } else {
        toastManager.add({ type: "error", title: "Could not change ticket chat mode" });
      }
      setPending((current) => (current === choice ? null : current));
    });
  }

  return (
    <div
      data-slot="vibe-board-secondary-settings"
      className="flex flex-col gap-2 rounded-xl border border-border/65 bg-background/65 px-3 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-foreground">Chat mode</span>
            <span
              className={cn(
                "rounded-full border px-1.5 py-0.5 text-micro font-medium",
                reuseChats
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300",
              )}
            >
              {reuseChats ? "Cache-friendly" : "Higher usage"}
            </span>
          </div>
          <RadioGroup
            aria-label="Ticket chat reuse mode"
            value={reuseChats ? "reuse" : "fresh"}
            onValueChange={(value) => saveMode(value === "reuse")}
            className="inline-flex max-w-full flex-wrap items-center rounded-lg border border-border/80 bg-muted/40 p-0.5"
          >
            <Tooltip disabled={showInlineHelp}>
              <TooltipTrigger
                render={
                  <Radio.Root
                    render={<button type="button" />}
                    nativeButton
                    value="reuse"
                    aria-describedby={reuseChatDescriptionId}
                    className={cn(
                      TICKET_CHAT_OPTION_CLASS,
                      reuseChats
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  />
                }
              >
                Reuse chats
              </TooltipTrigger>
              <TooltipPopup
                id={reuseChatDescriptionId}
                role="tooltip"
                keepMounted
                className="max-w-72 leading-snug"
              >
                Default: reuses 1 Builder chat + Reviewer &amp; Advisor side chats per ticket so
                prompt cache stays warm, settling once when Staged.
              </TooltipPopup>
            </Tooltip>
            <Tooltip disabled={showInlineHelp}>
              <TooltipTrigger
                render={
                  <Radio.Root
                    render={<button type="button" />}
                    nativeButton
                    value="fresh"
                    aria-describedby={freshChatDescriptionId}
                    className={cn(
                      TICKET_CHAT_OPTION_CLASS,
                      !reuseChats
                        ? "bg-amber-500/15 text-amber-900 shadow-xs dark:text-amber-200"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  />
                }
              >
                Fresh per round
              </TooltipTrigger>
              <TooltipPopup
                id={freshChatDescriptionId}
                role="tooltip"
                keepMounted
                className="max-w-72 leading-snug"
              >
                {FRESH_CHAT_TRADEOFF}
              </TooltipPopup>
            </Tooltip>
          </RadioGroup>
        </div>
        {trailingSlot}
      </div>
      {!reuseChats ? (
        <div
          ref={noteRef}
          role="note"
          className="flex items-start gap-1.5 border-t border-amber-500/25 pt-1.5 text-caption leading-snug text-amber-950 dark:text-amber-200"
        >
          <AlertTriangleIcon
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
          />
          <p>{FRESH_CHAT_TRADEOFF}</p>
        </div>
      ) : (
        <p className="text-caption leading-snug text-muted-foreground sm:hidden">
          {FRESH_CHAT_TRADEOFF}
        </p>
      )}
    </div>
  );
}

/**
 * Returns true when a single-line role subtitle is visually clipped by its box
 * (`scrollWidth > clientWidth`), so a hover/focus tooltip can reveal the full text.
 */
export function isRoleSubtitleTruncated(
  element: { readonly scrollWidth: number; readonly clientWidth: number } | null,
): boolean {
  return element !== null && element.scrollWidth > element.clientWidth;
}

function RoleModelSubtitle({ subtitle }: { readonly subtitle: string }) {
  const subtitleRef = useRef<HTMLParagraphElement>(null);
  const [isTruncated, setIsTruncated] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const isTruncatedRef = useRef(false);
  const tooltipOpenRef = useRef(false);

  const syncTruncation = useCallback(() => {
    const truncated = isRoleSubtitleTruncated(subtitleRef.current);
    if (truncated !== isTruncatedRef.current) {
      isTruncatedRef.current = truncated;
      setIsTruncated(truncated);
    }
    if (!truncated && tooltipOpenRef.current) {
      tooltipOpenRef.current = false;
      setTooltipOpen(false);
    }
    return truncated;
  }, []);

  useLayoutEffect(() => {
    syncTruncation();
    const element = subtitleRef.current;
    if (!element) return;

    let cancelled = false;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        if (!cancelled) syncTruncation();
      });
      observer.observe(element);
    }

    const handleResize = () => {
      if (!cancelled) syncTruncation();
    };
    window.addEventListener("resize", handleResize);

    if (typeof document !== "undefined" && "fonts" in document && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) syncTruncation();
      });
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
      window.removeEventListener("resize", handleResize);
    };
  }, [subtitle, syncTruncation]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      const nextVisible = nextOpen && syncTruncation();
      if (nextVisible !== tooltipOpenRef.current) {
        tooltipOpenRef.current = nextVisible;
        setTooltipOpen(nextVisible);
      }
    },
    [syncTruncation],
  );

  return (
    <Tooltip open={tooltipOpen} onOpenChange={handleOpenChange}>
      <TooltipTrigger
        render={
          <p
            ref={subtitleRef}
            data-slot="vibe-role-model-subtitle"
            tabIndex={isTruncated ? 0 : undefined}
            className={cn(
              "max-md:wrap-anywhere md:truncate text-caption leading-tight text-muted-foreground",
              isTruncated &&
                "rounded-xs focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
            )}
          />
        }
      >
        {subtitle}
      </TooltipTrigger>
      <TooltipPopup
        role="tooltip"
        align="start"
        side="top"
        sideOffset={4}
        className="max-w-72 whitespace-normal leading-snug"
      >
        {subtitle}
      </TooltipPopup>
    </Tooltip>
  );
}

function RoleModelCard({
  environmentId,
  environmentLabel,
  role,
  dataRole,
  subtitle,
  icon,
  accentClassName,
  savedSelection,
  draftSelection,
  fallbackSelection,
  placeholderLabel,
  defaultTag,
  resetLabel,
  resetIcon,
  applying,
  instanceEntries,
  envProviders,
  environmentSettings,
  activeAccountSwitch,
  onChangeDraft,
  onApply,
  onRevert,
  onSwitchProviderAccount,
  onSignInAccount,
  addingAccount,
  onAddAccount,
  onRemoveAccount,
  onManageAccounts,
  onShowAccountSwitch,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | undefined;
  readonly role: string;
  readonly dataRole?: string;
  readonly subtitle: string;
  readonly icon: ReactNode;
  readonly accentClassName: string;
  readonly savedSelection: ModelSelection | null;
  readonly draftSelection: ModelSelection | null | undefined;
  readonly fallbackSelection: ModelSelection;
  readonly placeholderLabel?: string;
  readonly defaultTag: string;
  readonly resetLabel: string;
  readonly resetIcon: "reset" | "off";
  readonly applying: boolean;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly envProviders: ReadonlyArray<ServerProvider>;
  readonly environmentSettings: UnifiedSettings;
  readonly activeAccountSwitch: ProviderAccountSwitchState | null;
  readonly onChangeDraft: (next: ModelSelection | null) => void;
  readonly onApply: () => void;
  readonly onRevert: () => void;
  readonly onSwitchProviderAccount: RequestProviderAccountAction;
  readonly onSignInAccount: (instanceId: ProviderInstanceId) => void;
  readonly addingAccount?: boolean;
  readonly onAddAccount: (preferredModel: string) => Promise<boolean>;
  readonly onRemoveAccount: (instanceId: ProviderInstanceId) => void;
  readonly onManageAccounts: (() => void) | undefined;
  readonly onShowAccountSwitch: () => void;
}) {
  const currentSelection = draftSelection !== undefined ? draftSelection : savedSelection;
  const isDirty =
    draftSelection !== undefined && !sameNullableSelection(draftSelection, savedSelection);
  const effectiveSelection = currentSelection ?? fallbackSelection;
  const isCustom = currentSelection !== null;

  const modelOptionsByInstance = useMemo(
    () =>
      getCustomModelOptionsByInstance(
        environmentSettings,
        envProviders,
        effectiveSelection.instanceId,
        effectiveSelection.model,
      ),
    [effectiveSelection.instanceId, effectiveSelection.model, envProviders, environmentSettings],
  );
  const activeEntry = useMemo(
    () =>
      instanceEntries.find((entry) => entry.instanceId === effectiveSelection.instanceId) ?? null,
    [effectiveSelection.instanceId, instanceEntries],
  );
  const activeProvider = useMemo(
    () =>
      envProviders.find((provider) => provider.instanceId === effectiveSelection.instanceId) ??
      null,
    [effectiveSelection.instanceId, envProviders],
  );
  const activeDriverKind = activeEntry?.driverKind ?? DEFAULT_DRIVER_KIND;
  const showPlaceholder = !isCustom && Boolean(placeholderLabel);
  const providerProblem =
    environmentSettings.chatMode !== "shared-backend" && !showPlaceholder && activeProvider
      ? providerNeedsAccountRepair(activeProvider)
        ? "Sign-in needs repair"
        : activeProvider.auth.status === "unauthenticated"
          ? "Sign in required"
          : activeProvider.status === "error"
            ? "Provider error"
            : null
      : null;

  return (
    <div
      data-slot="vibe-role-model-card"
      data-role={dataRole ?? role.toLowerCase()}
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-xl border px-2.5 py-2 shadow-2xs transition-colors",
        isDirty
          ? "border-primary/55 bg-primary/[0.04] ring-1 ring-primary/20"
          : providerProblem
            ? "border-amber-500/40 bg-amber-500/[0.04]"
            : "border-border/75 bg-card/90 hover:border-border",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-[1_1_8rem] items-center gap-2">
          <span
            className={cn(
              "inline-flex size-5 shrink-0 items-center justify-center rounded-md border",
              accentClassName,
            )}
          >
            {icon}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold text-foreground">{role}</span>
              {!isCustom ? (
                <span className="truncate rounded-full bg-muted/80 px-1.5 py-0.5 text-micro font-medium text-muted-foreground">
                  {defaultTag}
                </span>
              ) : null}
              {providerProblem ? (
                <span className="inline-flex min-w-0 max-w-full items-center gap-0.5 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-micro font-medium text-amber-800 dark:text-amber-300">
                  <AlertTriangleIcon className="size-2.5 shrink-0" />
                  <span className="min-w-0 wrap-anywhere">{providerProblem}</span>
                </span>
              ) : null}
            </div>
            <RoleModelSubtitle subtitle={subtitle} />
          </div>
        </div>

        {isDirty || isCustom ? (
          <div className="flex shrink-0 items-center gap-1">
            {isDirty ? (
              <>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={applying}
                  className={cn(
                    VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                    "px-1.5 text-muted-foreground hover:text-foreground",
                  )}
                  onClick={onRevert}
                >
                  <Undo2Icon className="size-3" />
                  Revert
                </Button>
                <Button
                  type="button"
                  size="xs"
                  disabled={applying}
                  className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
                  onClick={onApply}
                >
                  <CheckIcon className="size-3" />
                  Apply
                </Button>
              </>
            ) : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={resetLabel}
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                      onClick={() => onChangeDraft(null)}
                    />
                  }
                >
                  {resetIcon === "off" ? (
                    <XIcon className="size-3.5" />
                  ) : (
                    <RotateCcwIcon className="size-3" />
                  )}
                </TooltipTrigger>
                <TooltipPopup>{resetLabel}</TooltipPopup>
              </Tooltip>
            )}
          </div>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {environmentSettings.chatMode === "shared-backend" ? (
          <VibeSharedProvider
            settings={environmentSettings}
            providers={envProviders}
            assigned={effectiveSelection}
            label={role}
            off={showPlaceholder}
            disabled={applying}
            onSelect={onChangeDraft}
          />
        ) : (
          <>
            <ProviderModelPicker
              environmentId={environmentId}
              activeInstanceId={effectiveSelection.instanceId}
              model={effectiveSelection.model}
              lockedProvider={null}
              instanceEntries={instanceEntries}
              modelOptionsByInstance={modelOptionsByInstance}
              {...(showPlaceholder && placeholderLabel ? { placeholderLabel } : {})}
              triggerVariant="outline"
              triggerClassName="h-8 max-md:min-h-9 min-w-0 flex-[1_1_8rem] max-w-none bg-background/80 text-xs text-foreground/90 hover:text-foreground"
              triggerAriaLabel={`${role} model`}
              onSwitchProviderAccount={onSwitchProviderAccount}
              onInstanceModelChange={(instanceId: ProviderInstanceId, model: string) => {
                const nextSelection = selectAppModelWithHighEffort(
                  effectiveSelection,
                  createModelSelection(instanceId, model),
                  envProviders,
                );
                onChangeDraft(nextSelection);
              }}
            />
            {!showPlaceholder ? (
              <>
                <TraitsPicker
                  provider={activeDriverKind}
                  models={activeEntry?.models ?? []}
                  model={effectiveSelection.model}
                  prompt=""
                  onPromptChange={() => {}}
                  modelOptions={effectiveSelection.options}
                  allowPromptInjectedEffort={false}
                  triggerVariant="outline"
                  triggerClassName="h-8 max-md:min-h-9 max-w-full shrink-0 bg-background/80 text-xs text-foreground/90 hover:text-foreground"
                  onModelOptionsChange={(nextOptions) => {
                    onChangeDraft(
                      createModelSelection(
                        effectiveSelection.instanceId,
                        effectiveSelection.model,
                        nextOptions,
                      ),
                    );
                  }}
                />
                <ProviderAccountSwitcher
                  providers={envProviders}
                  activeInstanceId={effectiveSelection.instanceId}
                  triggerLabel={`${role} provider account`}
                  activeSwitch={activeAccountSwitch}
                  activeModel={effectiveSelection.model}
                  environmentId={environmentId}
                  side="bottom"
                  onSwitchUser={onSwitchProviderAccount}
                  onUseAccount={(instanceId, model) => {
                    const nextSelection = selectAppModelWithHighEffort(
                      effectiveSelection,
                      createModelSelection(instanceId, model),
                      envProviders,
                    );
                    onChangeDraft(nextSelection);
                  }}
                  onSignInAccount={onSignInAccount}
                  addingAccount={addingAccount === true}
                  onAddAccount={() => onAddAccount(effectiveSelection.model)}
                  selectionContext={roleAccountSelectionContext(role, environmentLabel)}
                  onRemoveAccount={onRemoveAccount}
                  onManageAccounts={onManageAccounts}
                  onShowAccountSwitch={onShowAccountSwitch}
                />
              </>
            ) : null}{" "}
          </>
        )}
      </div>
    </div>
  );
}

interface MobileCardAction {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly disabled?: boolean;
  readonly separatorBefore?: boolean;
  readonly onSelect: () => void;
}

/** Shared card action menu items rendered by both the mobile tap menu and desktop right-click menu. */
function VibeCardActionMenuItems({
  mobileActions,
  mergeActions,
}: {
  readonly mobileActions?: ReadonlyArray<MobileCardAction> | undefined;
  readonly mergeActions: ReadonlyArray<VibeMergeHoldAction>;
}) {
  const hasMobileEntries = (mobileActions?.length ?? 0) > 0;
  return (
    <>
      {mobileActions?.map((action, index) => (
        <div key={action.id}>
          {index > 0 && action.separatorBefore ? <MenuSeparator /> : null}
          <MenuItem
            disabled={action.disabled}
            onClick={() => {
              action.onSelect();
            }}
          >
            {action.icon}
            <span>{action.label}</span>
          </MenuItem>
        </div>
      ))}
      {mergeActions.map((action, index) => (
        <div key={action.id}>
          {index === 0 && hasMobileEntries ? <MenuSeparator /> : null}
          <MenuItem onClick={action.onSelect}>
            <action.icon className="size-4" aria-hidden="true" />
            <span>{action.label}</span>
          </MenuItem>
        </div>
      ))}
    </>
  );
}

/**
 * Strips common Markdown tokens into plain single-paragraph preview text for
 * Kanban cards, where mounting interactive Markdown elements inside the card
 * selection `<button>` would violate HTML/a11y nesting rules.
 */
export function stripMarkdownPreview(text: string): string {
  return text
    .replace(/^```[^\n]*$/gm, "")
    .replace(/^~~~[^\n]*$/gm, "")
    .replace(/!\[([^\]]*)\]\([^)\s]+(?:\s+"[^"]*")?\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)\s]+(?:\s+"[^"]*")?\)/g, "$1")
    .replace(/<\/?(?:details|summary)[^>]*>/gi, " ")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
    .replace(/(^|[\s(])([*_])([^*\n_]+)\2(?=[\s).,!?:;]|$)/g, "$1$3")
    .replace(/\s+/g, " ")
    .trim();
}

interface SwappableActiveOption {
  readonly itemId: VibeItemId;
  readonly title: string;
  readonly status: VibeItem["status"];
}

function VibeItemCard({
  environmentId,
  item,
  latestNote,
  latestReview,
  recentReleases,
  workflowChats,
  tagStyles,
  selected,
  onSelect,
  onStart,
  startDisabled,
  startTooltip,
  swapOptions,
  swapCapacityLabel,
  onSwapStart,
  addSlotOffer,
  onAddSlotStart,
  onStop,
  stopDisabled,
  stopTooltip,
  onClearMergeWait,
  clearMergeWaitDisabled,
  mergeHold,
  mergeGroup,
  stuckWait,
  onUnblock,
  onRetry,
  retryPending,
  onSwitchModel,
  onSteer,
  roleModelConfig,
  dragHandleProps,
  dragHandleLabel,
  mobileActions,
  mergeHoldTooltip,
  scheduleNowMs,
  isOverlay,
  bulkSelected,
  onBulkToggle,
}: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly item: VibeItem;
  readonly latestNote: VibeNote | undefined;
  readonly latestReview: VibeReview | undefined;
  readonly recentReleases?: ReadonlyArray<VibeReleaseHistoryEntry> | undefined;
  readonly workflowChats?: VibeItemWorkflowChats | undefined;
  readonly tagStyles?: VibeTagStylesMap | undefined;
  readonly selected: boolean;
  readonly onSelect?: ((event: ReactMouseEvent<HTMLButtonElement>) => void) | undefined;
  readonly onStart?: (() => void) | undefined;
  readonly startDisabled?: boolean | undefined;
  readonly startTooltip?: string | undefined;
  readonly swapOptions?: ReadonlyArray<SwappableActiveOption> | undefined;
  readonly swapCapacityLabel?: string | undefined;
  readonly onSwapStart?: ((replaceItem: SwappableActiveOption) => void) | undefined;
  readonly addSlotOffer?: VibeAddSlotOffer | null | undefined;
  readonly onAddSlotStart?: ((offer: VibeAddSlotOffer) => void) | undefined;
  readonly onStop?: (() => void) | undefined;
  readonly stopDisabled?: boolean | undefined;
  readonly stopTooltip?: string | undefined;
  readonly onClearMergeWait?: (() => void) | undefined;
  readonly clearMergeWaitDisabled?: boolean | undefined;
  /** Set while this card can hold its merge or lift that hold. */
  readonly mergeHold?: VibeMergeHoldHandlers | undefined;
  /** Set while this card can merge together with others or undo that. */
  readonly mergeGroup?: VibeMergeGroupHandlers | undefined;
  /** Set while nothing on the board will end this item's wait by itself. */
  readonly stuckWait?: VibeStuckCardWait | undefined;
  readonly onUnblock?: VibeUnblockHandler | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly retryPending?: boolean | undefined;
  /** Opens the switch for a ticket that ran out of usage. */
  readonly onSwitchModel?: ((trigger: HTMLElement) => void) | undefined;
  readonly onSteer?: VibeItemSteerHandler | undefined;
  readonly roleModelConfig?: VibeItemRoleModelConfig | undefined;
  readonly dragHandleProps?: Record<string, unknown> | undefined;
  readonly dragHandleLabel?: string;
  readonly mobileActions?: ReadonlyArray<MobileCardAction> | undefined;
  readonly mergeHoldTooltip?: string | null | undefined;
  /** The board's clock, for a card that shows how long ago or how soon something is. */
  readonly scheduleNowMs?: number | undefined;
  readonly isOverlay?: boolean | undefined;
  /** Whether the card is selected while its lane selects several; `undefined` the rest of the time. */
  readonly bulkSelected?: boolean | undefined;
  readonly onBulkToggle?: ((itemId: VibeItemId, range: boolean) => void) | undefined;
}) {
  const bulkSelecting = bulkSelected !== undefined;
  const steer = useVibeItemSteer({
    item,
    environmentId,
    onSteer: isOverlay ? undefined : onSteer,
  });
  useKeepWhileSearching(
    item.itemId,
    steer.open || steer.sending || steer.draft.trim() !== "" || steer.attachments.length > 0,
  );
  const nowMs = scheduleNowMs ?? Date.now();
  const scheduleInfo = getVibeItemSchedulePresentation(item, nowMs);
  const workerActivity = formatWorkerActivityPresentation(item, nowMs);
  const stalledEscalation = isStalledEscalation(item);
  const activity = describeVibeCardActivity(item, latestNote, nowMs);
  const attentionGuide = item.attention ? describeVibeAttention(item.attention, item) : null;
  const canRetry = onRetry !== undefined && attentionGuide?.retryHelps !== false;
  const canSwitchModel = onSwitchModel !== undefined && attentionGuide?.action === "switch-model";
  const carriedProvenance = resolveDeployRecoveryCarriedProvenance(
    item.deployRecovery,
    recentReleases,
  );
  const cancelled = item.attention?.kind === "reviewer-edit-cancelled";
  const lowest =
    latestReview &&
    latestReview.status !== "invalid" &&
    latestReview.status !== "paused" &&
    !cancelled
      ? lowestVibeGrade(latestReview.grades)
      : null;
  const isConsultingAdvisor = item.status === "working" && (item.advisorThreadId ?? null) !== null;
  const tags = item.tags ?? [];
  const attachmentsCount = item.attachments?.length ?? 0;
  const resolvedFastMode = resolveVibeItemFastMode(item, { fastMode: useVibeBoardFastMode() });
  // Done items run no more rounds, so a later board default says nothing about them.
  const fastMode = item.status === "done" ? { ...resolvedFastMode, fast: false } : resolvedFastMode;
  const hasOpenQuestion = (item.openQuestions?.length ?? 0) > 0;
  const goesFirst = showsVibePriorityAllocationBadge(
    item,
    scheduleInfo.isPriority && scheduleInfo.badgeLabel !== null,
  );
  const skipsReview = showsVibeSkipReviewBadge(item);
  const hasTagRow = Boolean(
    vibeBlockerKind(item) !== null ||
    item.priority ||
    item.itemType ||
    tags.length > 0 ||
    fastMode.fast ||
    goesFirst ||
    skipsReview ||
    hasOpenQuestion,
  );
  const hasMetadataRow = Boolean(
    item.reviewRound > 0 ||
    (lowest && item.status !== "done") ||
    item.branch ||
    item.worktreeBytes !== undefined ||
    attachmentsCount > 0,
  );
  const hasMobileActions = !isOverlay && !bulkSelecting && (mobileActions?.length ?? 0) > 0;
  const editContainedIn = mergeHold?.editContainedIn;
  const mergeActions = isOverlay
    ? []
    : [
        ...(mergeHold && vibeItemCanHoldMerge(item)
          ? vibeMergeHoldActions(item, {
              edit: () => mergeHold.edit(item.itemId),
              lift: () => mergeHold.lift(item),
              mergeAnyway: mergeHold.mergeAnyway,
            })
          : []),
        ...(mergeHold && editContainedIn && vibeItemCanBeContained(item)
          ? vibeContainedInActions(item, {
              edit: () => editContainedIn(item.itemId),
              undo: () => mergeHold.undoContainedIn(item),
            })
          : []),
        ...(mergeGroup && vibeItemCanGroupMerge(item)
          ? vibeMergeGroupActions(item, {
              edit: () => mergeGroup.edit(item.itemId),
              undo: () => mergeGroup.undo(item),
            })
          : []),
      ];
  const hasCardMenuActions =
    !isOverlay && !bulkSelecting && ((mobileActions?.length ?? 0) > 0 || mergeActions.length > 0);
  const canOpenDragContextMenu = Boolean(dragHandleProps) && hasCardMenuActions;
  const dragHandleRef = useRef<HTMLButtonElement | null>(null);
  const [dragContextMenuOpen, setDragContextMenuOpen] = useState(false);
  const isDragContextMenuOpen = canOpenDragContextMenu && dragContextMenuOpen;
  useEffect(() => {
    if (!canOpenDragContextMenu && dragContextMenuOpen) {
      setDragContextMenuOpen(false);
    }
  }, [canOpenDragContextMenu, dragContextMenuOpen]);
  // The message, its images, its sending state and any open drag-handle menu live only in this card.
  useKeepCardMounted(
    isDragContextMenuOpen ||
      steer.open ||
      steer.sending ||
      steer.confirmation !== null ||
      steer.draft.length > 0 ||
      steer.attachments.length > 0,
  );
  const dragHandlePointerDown =
    typeof dragHandleProps?.onPointerDown === "function"
      ? (dragHandleProps.onPointerDown as (event: ReactPointerEvent<HTMLButtonElement>) => void)
      : undefined;
  const waitsForGroup = isVibeWaitingForMergeGroup(item);
  // Its latest note only repeats what the wait line says.
  const wait = vibeItemWait(item);
  const waits = wait?.state === "waiting";
  // Passed work that only waits for its hold or its group: that is what its card has to say.
  const mergeHeld =
    waitsForGroup || (item.status === "ready-to-release" && item.mergeAfter != null);
  const waitSaidElsewhere =
    (mergeHeld && Boolean(stuckWait || mergeHoldTooltip)) ||
    (isVibeContained(item) && Boolean(stuckWait));
  const hasSwapMenu = !isOverlay && Boolean(onSwapStart && (swapOptions?.length ?? 0) > 0);
  const canUnblock = Boolean(onUnblock && stuckWait && vibeUnblockLabel(item, stuckWait) !== null);
  const hasQuickAction =
    !isOverlay &&
    Boolean(
      hasSwapMenu ||
      canSwitchModel ||
      canRetry ||
      onStart ||
      onClearMergeWait ||
      canUnblock ||
      onStop ||
      mergeActions.length > 0 ||
      steer.eligible,
    );
  const hasWorkflowChats =
    !isOverlay && Boolean(environmentId && workflowChats && workflowChats.chats.length > 0);
  const hasModelChip = !isOverlay && Boolean(roleModelConfig);
  const hasFooterRow = hasQuickAction || hasWorkflowChats || hasModelChip;

  const cardBody = (
    <>
      <div className="flex w-full flex-wrap items-start justify-between gap-x-2 gap-y-1">
        <span className="line-clamp-2 min-w-0 flex-[1_1_8rem] wrap-anywhere text-body font-medium leading-snug text-foreground">
          <VibeTicketTitle item={item} />
        </span>
        {cancelled ? (
          <span
            className={cn(VIBE_CARD_STATUS_BADGE_CLASS, "shrink-0 bg-muted text-muted-foreground")}
          >
            Cancelled
          </span>
        ) : stuckWait ? (
          <VibeStuckBadge item={item} stuck={stuckWait} />
        ) : item.status === "waiting-resource" ? (
          <span
            data-testid={`vibe-item-resource-wait-${item.itemId}`}
            title={formatVibeResourceWaitLabel(item.resourceWait)}
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "min-w-0 max-w-full border border-amber-500/35 bg-amber-500/12 font-semibold text-amber-800 dark:text-amber-200",
            )}
          >
            <span className="truncate">{formatVibeResourceWaitLabel(item.resourceWait)}</span>
          </span>
        ) : item.status === "waiting-merge" || isVibeItemWaiting(item) ? (
          <VibeWaitBadge item={item} />
        ) : !isKnownVibeItemStatus(item.status) ? (
          <span
            data-testid={`vibe-item-unknown-status-${item.itemId}`}
            data-vibe-status={item.status}
            title={`Status "${item.status}" is not recognized by this version of Solla Code — update Solla Code for full support`}
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "min-w-0 max-w-full border border-border/80 bg-muted/80 text-foreground/80",
            )}
          >
            <span className="truncate">{formatVibeItemStatusLabel(item.status)}</span>
          </span>
        ) : vibeItemHoldVetoed(item) && item.status !== "done" ? (
          <span
            data-testid={`vibe-item-hold-vetoed-${item.itemId}`}
            title="The owner vetoed this deploy-recovery hold: other work continues, and this item waits until it is escalated or reinstated."
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "min-w-0 max-w-full border border-amber-500/35 bg-amber-500/12 font-semibold text-amber-800 dark:text-amber-200",
            )}
          >
            <ShieldOffIcon className="size-2.5 shrink-0" aria-hidden="true" />
            <span className="truncate">Hold vetoed</span>
          </span>
        ) : isConsultingAdvisor ? (
          <span
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "shrink-0 bg-violet-500/15 text-violet-700 dark:text-violet-300",
            )}
          >
            <CompassIcon className="size-2.5 shrink-0" />
            Advisor
          </span>
        ) : mergeHeld && !mergeHoldTooltip ? null : item.status === "ready-to-release" &&
          !mergeHeld ? (
          <span
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "shrink-0 bg-emerald-500/15 font-semibold text-emerald-700 dark:text-emerald-300",
            )}
          >
            <RocketIcon className="size-2.5 shrink-0" />
            Ready to merge
          </span>
        ) : item.status === "merging" && item.computerWait && !mergeHoldTooltip ? (
          <span
            className={cn(VIBE_CARD_STATUS_BADGE_CLASS, "shrink-0 bg-muted text-muted-foreground")}
          >
            Waiting to merge
          </span>
        ) : item.status === "merging" || mergeHeld ? (
          mergeHoldTooltip ? (
            <span
              title={mergeHoldTooltip}
              className={cn(
                VIBE_CARD_STATUS_BADGE_CLASS,
                "shrink-0 bg-amber-500/15 text-amber-800 dark:text-amber-300",
              )}
            >
              Waiting to merge
            </span>
          ) : (
            <span
              className={cn(
                VIBE_CARD_STATUS_BADGE_CLASS,
                "shrink-0 bg-sky-500/15 text-sky-700 dark:text-sky-300",
              )}
            >
              {item.releaseThreadId ? "Merge audit…" : "Merging…"}
            </span>
          )
        ) : (item.status === "working" || item.status === "reviewing") &&
          item.releaseApprovedAt != null ? (
          <span
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "shrink-0 bg-sky-500/15 text-sky-700 dark:text-sky-300",
            )}
          >
            Resolving merge…
          </span>
        ) : item.status === "done" ? (
          <div className="flex min-w-0 max-w-full flex-[0_1_auto] items-center gap-1">
            {item.releaseVersion ? (
              <span
                className={cn(
                  VIBE_CARD_STATUS_BADGE_CLASS,
                  "min-w-0 gap-0.5 border border-emerald-500/35 bg-emerald-500/12 font-mono font-semibold text-emerald-700 dark:text-emerald-300",
                )}
              >
                <TagIcon className="size-2.5 shrink-0" />
                <span className="min-w-0 truncate" title={item.releaseVersion}>
                  {item.releaseVersion}
                </span>
              </span>
            ) : null}
            {lowest ? (
              <span
                className={cn(
                  VIBE_CARD_STATUS_BADGE_CLASS,
                  "shrink-0 bg-emerald-500/15 font-mono font-semibold text-emerald-700 dark:text-emerald-300",
                )}
              >
                <CheckCircle2Icon className="size-2.5 shrink-0" />
                {lowest}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {item.reviewNext ? (
        <div className="flex min-w-0 items-center">
          <span
            data-testid={`vibe-item-review-next-${item.itemId}`}
            title="Its review was cancelled, so the same work is reviewed next, without another Builder turn."
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "min-w-0 max-w-full border border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300",
            )}
          >
            <ShieldCheckIcon className="size-2.5 shrink-0" aria-hidden="true" />
            <span className="truncate">Review next</span>
          </span>
        </div>
      ) : null}

      {workerActivity ? (
        <div className="flex flex-wrap items-center gap-1">
          <span
            data-testid={`vibe-item-worker-activity-${item.itemId}`}
            data-worker-activity-state={workerActivity.state}
            title={workerActivity.tooltip}
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "min-w-0 max-w-full border tabular-nums",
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
              <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
            ) : (
              <ClockIcon className="size-2.5 shrink-0" aria-hidden="true" />
            )}
            <span className="min-w-0 truncate">{workerActivity.label}</span>
          </span>
          {workerActivity.interruptCount > 1 &&
          (workerActivity.tone === "stalled" ||
            (workerActivity.tone === "retrying" && activity?.kind !== "interruption")) ? (
            <span
              data-testid={`vibe-item-interrupt-count-${item.itemId}`}
              title={workerActivity.tooltip}
              className={cn(
                VIBE_CARD_STATUS_BADGE_CLASS,
                "shrink-0 border tabular-nums",
                workerActivity.tone === "stalled"
                  ? "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                  : "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300",
              )}
            >
              {workerActivity.interruptCount}x interrupted
            </span>
          ) : null}
        </div>
      ) : null}

      {scheduleInfo.hasSchedule && scheduleInfo.badgeLabel ? (
        <div className="flex flex-wrap items-center gap-1">
          <span
            data-testid={`vibe-item-schedule-${item.itemId}`}
            data-schedule-held={scheduleInfo.isFutureHeld ? "true" : undefined}
            title={scheduleInfo.fullTooltip ?? undefined}
            className={cn(
              VIBE_CARD_STATUS_BADGE_CLASS,
              "min-w-0 max-w-full border",
              scheduleInfo.isPaused
                ? "border-border bg-muted/70 text-muted-foreground"
                : scheduleInfo.isDueNow
                  ? "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-300"
                  : "border-indigo-500/35 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
            )}
          >
            {scheduleInfo.isPaused ? (
              <PauseIcon className="size-2.5 shrink-0" aria-hidden="true" />
            ) : scheduleInfo.isRecurring ? (
              <RepeatIcon className="size-2.5 shrink-0" aria-hidden="true" />
            ) : (
              <ClockIcon className="size-2.5 shrink-0" aria-hidden="true" />
            )}
            <span className="min-w-0 truncate">{scheduleInfo.badgeLabel}</span>
          </span>
          {scheduleInfo.isPriority ? (
            <VibeSchedulePriorityBadge
              paused={scheduleInfo.isPaused}
              className={VIBE_CARD_STATUS_BADGE_CLASS}
            />
          ) : null}
        </div>
      ) : null}

      {hasTagRow || (item.requiredResources?.length ?? 0) > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          <VibeBlockerTag item={item} className={VIBE_CARD_TAG_PILL_CLASS} />
          <VibeItemQuestionChip item={item} />
          {goesFirst ? <VibePriorityAllocationBadge className={VIBE_CARD_TAG_PILL_CLASS} /> : null}
          {skipsReview ? <VibeSkipReviewBadge className={VIBE_CARD_TAG_PILL_CLASS} /> : null}
          <VibeFastModeBadge fast={fastMode.fast} inherited={fastMode.inherited} />
          {(item.requiredResources ?? []).map((entry) => (
            <span
              key={entry.resource}
              data-testid={`vibe-item-required-resource-${item.itemId}-${entry.resource}`}
              title={`Reserves device resource: ${formatVibeResourceEstimate(entry)}${entry.legacyFallback ? " (legacy default estimate)" : ""}`}
              className={cn(
                VIBE_CARD_TAG_PILL_CLASS,
                "border-sky-500/35 bg-sky-500/10 font-medium text-sky-800 dark:text-sky-200",
              )}
            >
              <span className="min-w-0 truncate">{formatVibeResourceEstimate(entry)}</span>
            </span>
          ))}
          {item.priority ? (
            <span
              className={cn(
                VIBE_CARD_TAG_PILL_CLASS,
                "font-semibold",
                resolvePriorityPresentation(item.priority, tagStyles).badgeClassName,
              )}
            >
              <span className="min-w-0 truncate">
                {resolvePriorityPresentation(item.priority, tagStyles).label}
              </span>
            </span>
          ) : null}
          {item.itemType ? (
            <span
              className={cn(
                VIBE_CARD_TAG_PILL_CLASS,
                "font-semibold",
                resolveItemTypePresentation(item.itemType, tagStyles).badgeClassName,
              )}
            >
              <span className="min-w-0 truncate">
                {resolveItemTypePresentation(item.itemType, tagStyles).label}
              </span>
            </span>
          ) : null}
          {tags.slice(0, 3).map((tag, index) => (
            <span
              key={tag}
              className={cn(
                VIBE_CARD_TAG_PILL_CLASS,
                "md:max-w-[min(100%,7.5rem)] font-medium",
                index >= 2 && "hidden md:inline-flex",
                vibeCustomTagClassName(tag, tagStyles),
              )}
            >
              <span className="min-w-0 truncate">{tag}</span>
            </span>
          ))}
          {tags.length > 2 ? (
            <span
              className={cn(
                VIBE_CARD_TAG_PILL_CLASS,
                "border-transparent bg-muted font-medium text-muted-foreground",
                tags.length === 3 && "md:hidden",
              )}
            >
              <span className="md:hidden">+{tags.length - 2}</span>
              {tags.length > 3 ? (
                <span className="hidden md:inline">+{tags.length - 3}</span>
              ) : null}
            </span>
          ) : null}
        </div>
      ) : null}

      {carriedProvenance ? (
        <div
          data-slot="vibe-card-carried-provenance"
          className={cn(
            "flex flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-lg border border-amber-500/25 bg-amber-500/8 px-2 py-1 wrap-anywhere",
            CARD_ALERT_TYPE,
            CARD_WARNING_COLOR,
          )}
        >
          {carriedProvenance.targetLabel ? (
            <span className="font-mono font-semibold">
              <RedactedInlineText text={carriedProvenance.targetLabel} />
            </span>
          ) : null}
          <span className="min-w-0 wrap-anywhere">
            <RedactedInlineText text={carriedProvenance.compactSummary} />
          </span>
          <span>
            · Earliest:{" "}
            <span className="font-mono font-medium">
              <RedactedInlineText text={carriedProvenance.earliestUncertifiedLabel} />
            </span>
          </span>
          {carriedProvenance.earliestFailedLabel &&
          carriedProvenance.earliestFailedLabel !== carriedProvenance.earliestUncertifiedLabel ? (
            <span>
              · Earliest failed:{" "}
              <span className="font-mono font-medium">
                <RedactedInlineText text={carriedProvenance.earliestFailedLabel} />
              </span>
            </span>
          ) : null}
        </div>
      ) : null}

      {item.attention ? (
        <div
          data-stalled-alert={stalledEscalation ? "true" : undefined}
          className={cn(
            "flex items-start gap-1.5 rounded-lg border px-2.5 py-1.5",
            CARD_ALERT_TYPE,
            cancelled
              ? "border-border bg-muted/40 text-muted-foreground"
              : stalledEscalation
                ? "border-rose-500/35 bg-rose-500/10 text-rose-800 dark:text-rose-200"
                : ["border-amber-500/25 bg-amber-500/10", CARD_WARNING_COLOR],
          )}
        >
          {cancelled ? null : <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />}
          <span
            data-testid={`vibe-item-attention-${item.itemId}`}
            className="min-w-0 wrap-anywhere"
          >
            {attentionGuide?.sentence}
          </span>
        </div>
      ) : item.computerWait ? (
        <VibeComputerWaitLine itemId={item.itemId} wait={item.computerWait} nowMs={nowMs} />
      ) : item.spaceWait ? (
        <div
          data-testid={`vibe-item-space-wait-${item.itemId}`}
          className={cn(
            "flex items-start gap-1.5 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5",
            CARD_ALERT_TYPE,
            CARD_WARNING_COLOR,
          )}
        >
          <HardDriveIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span
            className={cn(
              "min-w-0 wrap-anywhere tabular-nums",
              item.spaceWait.finishedWorktrees ? "line-clamp-6" : "line-clamp-3",
            )}
          >
            <RedactedInlineText text={formatVibeSpaceWait(item.spaceWait)} />
          </span>
        </div>
      ) : mergeHeld || waits ? null : activity ? (
        <div
          data-testid={
            activity.kind === "interruption"
              ? `vibe-item-interrupt-rollup-${item.itemId}`
              : `vibe-item-activity-${item.itemId}`
          }
          // A running card keeps two lines free, so the lane stays put when the text changes.
          className={cn(
            "flex min-w-0 items-start gap-1.5 text-xs leading-relaxed",
            isVibeItemRunning(item) && "min-h-[2lh]",
            activity.kind === "interruption"
              ? "font-medium text-amber-800 dark:text-amber-300"
              : "text-muted-foreground",
          )}
        >
          {activity.kind === "interruption" ? (
            <RepeatIcon className="mt-1 size-3 shrink-0" aria-hidden="true" />
          ) : null}
          <p className="line-clamp-2 min-w-0 wrap-anywhere tabular-nums">
            {activity.kind === "note" ? stripMarkdownPreview(activity.text) : activity.text}
          </p>
        </div>
      ) : item.description ? (
        <p className="line-clamp-2 wrap-anywhere text-xs leading-relaxed text-muted-foreground">
          {stripMarkdownPreview(item.description)}
        </p>
      ) : null}

      <VibeWaitLine item={item} />
      {waitSaidElsewhere ? null : <VibeMergeHoldLine item={item} />}
      {/* The badge of a stuck ticket names the group already when the group is what it waits for. */}
      {waitsForGroup &&
      item.mergeAfter == null &&
      item.mergeGroup?.members.some(({ itemId }) => itemId === stuckWait?.itemId) ? null : (
        <VibeMergeGroupLine item={item} />
      )}

      {hasMetadataRow && !hasFooterRow ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {item.reviewRound > 0 ? (
            <span className={VIBE_CARD_META_PILL_CLASS}>Round {item.reviewRound}</span>
          ) : null}
          {lowest && item.status !== "done" ? (
            <span className={cn(VIBE_CARD_MONO_META_PILL_CLASS, "shrink-0 bg-muted/65")}>
              Last {lowest}
            </span>
          ) : null}
          {attachmentsCount > 0 ? (
            <span className={cn(VIBE_CARD_META_PILL_CLASS, "gap-0.5")}>
              <PaperclipIcon className="size-2.5 shrink-0" />
              {attachmentsCount}
            </span>
          ) : null}
          <VibeWorktreeSizePill item={item} />
          {item.branch ? (
            <span
              data-slot="vibe-card-branch"
              title={item.branch}
              className={cn(
                VIBE_CARD_MONO_META_PILL_CLASS,
                "hidden min-w-0 max-w-[min(100%,11rem)] md:inline-flex",
              )}
            >
              <GitBranchIcon className="size-2.5 shrink-0" />
              <span className="min-w-0 truncate">{item.branch}</span>
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );

  return (
    <div
      className={cn(
        "group flex min-w-0 flex-col gap-2 rounded-xl border bg-card p-3.5 text-left shadow-2xs transition-[border-color,background-color,box-shadow]",
        isOverlay
          ? "border-primary/60 bg-card shadow-lg"
          : (bulkSelected ?? selected)
            ? "border-primary/70 bg-primary/[0.04] ring-1 ring-primary/35 shadow-sm"
            : stalledEscalation
              ? "border-rose-500/45 bg-rose-500/[0.03] hover:border-rose-500/65 hover:shadow-xs dark:bg-rose-500/[0.05]"
              : scheduleInfo.isFutureHeld
                ? "border-dashed border-indigo-500/35 bg-indigo-500/[0.025] hover:border-indigo-500/55 hover:shadow-xs dark:bg-indigo-500/[0.04]"
                : "border-border/80 hover:border-primary/40 hover:shadow-xs",
        bulkSelecting && "cursor-pointer select-none",
      )}
      // The whole card takes the tap while selecting, also from the checkbox button inside it.
      onClick={bulkSelecting ? (event) => onBulkToggle?.(item.itemId, event.shiftKey) : undefined}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        {bulkSelecting ? (
          <span
            aria-hidden="true"
            data-slot="vibe-card-bulk-checkbox"
            className="mt-0.5 flex shrink-0 items-center justify-center p-0.75"
          >
            <span
              className={cn(
                "flex size-4 items-center justify-center rounded-[.25rem] border",
                bulkSelected
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-zinc-500 bg-background dark:bg-input/32",
              )}
            >
              {bulkSelected ? <CheckIcon className="size-3" strokeWidth={3} /> : null}
            </span>
          </span>
        ) : isOverlay ? (
          <span
            aria-hidden="true"
            className="mt-0.5 hidden shrink-0 items-center justify-center rounded-md p-1 text-muted-foreground/70 md:flex"
          >
            <GripVerticalIcon className="size-3.5" />
          </span>
        ) : dragHandleProps ? (
          <>
            <button
              ref={dragHandleRef}
              type="button"
              aria-label={dragHandleLabel ?? `Drag ${item.title}`}
              aria-haspopup={canOpenDragContextMenu ? "menu" : undefined}
              aria-expanded={canOpenDragContextMenu ? isDragContextMenuOpen : undefined}
              className={cn(
                "mt-0.5 shrink-0 touch-none cursor-grab items-center justify-center rounded-md p-1 text-muted-foreground/70 hover:bg-muted/70 hover:text-foreground active:cursor-grabbing",
                hasMobileActions ? "hidden md:flex" : "flex max-md:size-9",
              )}
              {...dragHandleProps}
              onPointerDown={
                dragHandlePointerDown
                  ? (event) => {
                      if (canOpenDragContextMenu && event.ctrlKey && event.button === 0) {
                        return;
                      }
                      dragHandlePointerDown(event);
                    }
                  : undefined
              }
              onContextMenu={
                canOpenDragContextMenu
                  ? (event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setDragContextMenuOpen(true);
                    }
                  : undefined
              }
            >
              <GripVerticalIcon className="size-3.5" />
            </button>
            {isDragContextMenuOpen ? (
              <div
                className="contents"
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
              >
                <Menu open={isDragContextMenuOpen} onOpenChange={setDragContextMenuOpen}>
                  <MenuPopup
                    anchor={dragHandleRef}
                    align="start"
                    side="bottom"
                    aria-label={`Actions for ${item.title}`}
                    className="min-w-44"
                  >
                    <VibeCardActionMenuItems
                      mobileActions={mobileActions}
                      mergeActions={mergeActions}
                    />
                  </MenuPopup>
                </Menu>
              </div>
            ) : null}
          </>
        ) : null}
        {hasMobileActions ? (
          <Menu>
            <MenuTrigger
              aria-label={`Reorder or move ${item.title}`}
              className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground/75 hover:bg-muted/70 hover:text-foreground md:hidden"
              onClick={(event) => event.stopPropagation()}
            >
              <GripVerticalIcon className="size-4" />
            </MenuTrigger>
            <MenuPopup align="start" side="bottom" className="min-w-44">
              <VibeCardActionMenuItems mobileActions={mobileActions} mergeActions={mergeActions} />
            </MenuPopup>
          </Menu>
        ) : null}
        {isOverlay ? (
          <div className="flex min-w-0 flex-1 flex-col gap-2 text-left">{cardBody}</div>
        ) : (
          <button
            id={vibeItemCardFocusId(item.itemId)}
            type="button"
            {...(bulkSelecting
              ? {
                  role: "checkbox",
                  "aria-checked": bulkSelected,
                  "aria-label": `Select ${item.title}`,
                }
              : {})}
            onClick={bulkSelecting ? undefined : onSelect}
            className="flex min-w-0 flex-1 flex-col gap-2 text-left focus-visible:outline-2 focus-visible:outline-ring"
          >
            {cardBody}
          </button>
        )}
      </div>
      {hasFooterRow ? (
        <div
          data-slot="vibe-card-footer"
          inert={bulkSelecting}
          className={cn(
            "flex min-w-0 flex-wrap items-center gap-1.5 border-t border-border/50 pt-2",
            bulkSelecting && "opacity-55",
          )}
        >
          {hasWorkflowChats && environmentId && workflowChats ? (
            <VibeCardWorkflowChatActions
              environmentId={environmentId}
              itemTitle={item.title}
              workflowChats={workflowChats}
            />
          ) : null}
          {hasModelChip && roleModelConfig ? (
            <VibeItemRoleModelChip item={item} config={roleModelConfig} variant="card" />
          ) : null}
          {item.reviewRound > 0 ? (
            <span className={VIBE_CARD_META_PILL_CLASS}>Round {item.reviewRound}</span>
          ) : null}
          {lowest && item.status !== "done" ? (
            <span className={cn(VIBE_CARD_MONO_META_PILL_CLASS, "shrink-0 bg-muted/65")}>
              Last {lowest}
            </span>
          ) : null}
          {attachmentsCount > 0 ? (
            <span className={cn(VIBE_CARD_META_PILL_CLASS, "gap-0.5")}>
              <PaperclipIcon className="size-2.5 shrink-0" />
              {attachmentsCount}
            </span>
          ) : null}
          <VibeWorktreeSizePill item={item} />
          {item.branch ? (
            <span
              data-slot="vibe-card-branch"
              title={item.branch}
              className={cn(
                VIBE_CARD_MONO_META_PILL_CLASS,
                "hidden min-w-0 max-w-[min(100%,10rem)] md:inline-flex",
              )}
            >
              <GitBranchIcon className="size-2.5 shrink-0" />
              <span className="min-w-0 truncate">{item.branch}</span>
            </span>
          ) : null}
          {hasQuickAction ? (
            <div
              data-slot="vibe-card-footer-actions"
              className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1"
            >
              {canSwitchModel ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid={`vibe-item-switch-model-${item.itemId}`}
                  aria-label={`Switch model or account for ${item.title}`}
                  title="Pick another model or account, and the ticket goes on"
                  className={cn(
                    VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                    "shrink-0 border-amber-500/45 bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-200",
                  )}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSwitchModel?.(event.currentTarget);
                  }}
                >
                  <ArrowLeftRightIcon className="size-2.5" aria-hidden="true" />
                  Switch model
                </Button>
              ) : null}
              {canRetry ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-label={`Retry ${item.title}`}
                  disabled={retryPending}
                  className={cn(VIBE_CARD_INTERACTIVE_CONTROL_CLASS, "shrink-0")}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRetry?.();
                  }}
                >
                  Retry
                </Button>
              ) : null}
              <VibeItemSteerTrigger item={item} steer={steer} variant="card" />
              {onUnblock && stuckWait ? (
                <VibeUnblockButton
                  item={item}
                  stuck={stuckWait}
                  onUnblock={onUnblock}
                  className={cn(
                    VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                    "max-w-[min(100%,14rem)] border-sky-500/40 bg-sky-500/10 text-sky-700 hover:bg-sky-500/20 dark:text-sky-300",
                  )}
                />
              ) : null}
              {onClearMergeWait ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid={`vibe-item-clear-merge-wait-${item.itemId}`}
                  aria-label={
                    wait?.target.kind === "item"
                      ? `Resume without it: ${item.title} goes on without ${wait.target.title}`
                      : `End the wait of ${item.title}`
                  }
                  disabled={clearMergeWaitDisabled}
                  title={describeVibeEndedWait(item)}
                  className={cn(
                    VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                    "shrink-0",
                    canUnblock
                      ? "border-border/80 bg-background/80 text-muted-foreground hover:text-foreground"
                      : "border-amber-500/45 bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-200",
                  )}
                  onClick={(event) => {
                    event.stopPropagation();
                    onClearMergeWait();
                  }}
                >
                  {canUnblock ? null : <PlayIcon className="size-2.5" aria-hidden="true" />}
                  {vibeEndWaitLabel(wait)}
                </Button>
              ) : null}
              {hasSwapMenu ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        aria-label={`Start ${item.title}`}
                        disabled={startDisabled}
                        title={startTooltip}
                        className={cn(
                          VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                          "shrink-0 border-sky-500/40 bg-sky-500/10 text-sky-700 hover:bg-sky-500/20 dark:text-sky-300",
                        )}
                        onClick={(event) => event.stopPropagation()}
                      />
                    }
                  >
                    <PlayIcon className="size-2.5" aria-hidden="true" />
                    {scheduleInfo.isFutureHeld ? "Start now" : "Start"}
                    <ChevronDownIcon className="size-2.5 opacity-75" aria-hidden="true" />
                  </MenuTrigger>
                  <MenuPopup align="end" side="bottom" className="min-w-52 max-w-72">
                    <div className="px-2 py-1 text-caption font-medium text-muted-foreground">
                      {swapCapacityLabel
                        ? `Slots full (${swapCapacityLabel}) — pause & swap:`
                        : "Slots full — pause & swap:"}
                    </div>
                    <MenuSeparator />
                    {swapOptions?.map((active) => (
                      <MenuItem
                        key={active.itemId}
                        disabled={startDisabled}
                        onClick={() => onSwapStart?.(active)}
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
                        disabled={startDisabled}
                        onSelect={() => onAddSlotStart?.(addSlotOffer)}
                      />
                    ) : null}
                  </MenuPopup>
                </Menu>
              ) : onStart ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-label={`Start ${item.title}`}
                  disabled={startDisabled}
                  title={startTooltip}
                  className={cn(
                    VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                    "shrink-0 border-sky-500/40 bg-sky-500/10 text-sky-700 hover:bg-sky-500/20 dark:text-sky-300",
                  )}
                  onClick={(event) => {
                    event.stopPropagation();
                    onStart();
                  }}
                >
                  <PlayIcon className="size-2.5" aria-hidden="true" />
                  {scheduleInfo.isFutureHeld ? "Start now" : "Start"}
                </Button>
              ) : onStop ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-label={`Stop ${item.title}`}
                  disabled={stopDisabled}
                  title={stopTooltip}
                  className={cn(
                    VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                    "shrink-0 border-border/80 bg-background/80 text-muted-foreground hover:border-amber-500/45 hover:bg-amber-500/10 hover:text-amber-800 dark:hover:text-amber-300",
                  )}
                  onClick={(event) => {
                    event.stopPropagation();
                    onStop();
                  }}
                >
                  <SquareIcon className="size-2 fill-current" aria-hidden="true" />
                  Stop
                </Button>
              ) : null}
              {mergeActions.length > 0 ? (
                <VibeCardMoreMenu
                  item={item}
                  actions={mergeActions}
                  // On a phone these are in the card's own menu, when it has one.
                  className={hasMobileActions ? "max-md:hidden" : undefined}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {isOverlay ? null : (
        <div inert={bulkSelecting} className="contents">
          <VibeItemSteerPanel item={item} steer={steer} variant="card" />
        </div>
      )}
    </div>
  );
}

const QUEUED_DRAG_DATA: VibeDragItemData = { kind: "queued" };
const LOCKED_QUEUED_DRAG_DATA: VibeDragItemData = { kind: "queued", reorderLocked: true };
const NO_SWAP_OPTIONS: ReadonlyArray<SwappableActiveOption> = [];

/** What cards in long lists can do. The board passes one unchanging object to all of them. */
interface VibeCardActions {
  readonly open: (itemId: VibeItemId, trigger: HTMLButtonElement) => void;
  readonly start: (item: VibeItem, replaceItem?: SwappableActiveOption) => void;
  readonly addSlotAndStart: (item: VibeItem, offer: VibeAddSlotOffer) => void;
  readonly chooseSwap: (item: VibeItem) => void;
  readonly move: (itemId: VibeItemId, to: "top" | "up" | "down" | "bottom") => void;
  readonly steer: (
    item: VibeItem,
    ...args: Parameters<VibeItemSteerHandler>
  ) => ReturnType<VibeItemSteerHandler>;
  readonly retry: (item: VibeItem) => void;
  /** Asks to accept the ticket as it is. */
  readonly accept: (item: VibeItem) => void;
  /** Selects or deselects the card while its lane selects several. */
  readonly bulkToggle: (itemId: VibeItemId, range: boolean) => void;
  readonly unblock: VibeUnblockHandler;
  /** Ends the wait of a ticket, so it goes on without skipping any check. */
  readonly endWait: (item: VibeItem) => void;
  readonly mergeHold: VibeMergeHoldHandlers;
  readonly mergeGroup: VibeMergeGroupHandlers;
}

interface VibeListCardProps {
  readonly environmentId: EnvironmentId;
  readonly item: VibeItem;
  readonly latestNote: VibeNote | undefined;
  readonly reviews: ReadonlyArray<VibeReview> | undefined;
  readonly recentReleases: ReadonlyArray<VibeReleaseHistoryEntry>;
  readonly tagStyles: VibeTagStylesMap | undefined;
  readonly selected: boolean;
  readonly roleModelConfig: VibeItemRoleModelConfig | undefined;
  /** Set only while the card shows a time that moves, so the clock does not redraw the others. */
  readonly scheduleNowMs: number | undefined;
  /** Whether this board can hold merges at all. */
  readonly canHoldMerges: boolean;
  /** Whether this board can merge tickets together at all. */
  readonly canGroupMerges: boolean;
  readonly actions: VibeCardActions;
  /** Whether the card is selected while its lane selects several; `undefined` the rest of the time. */
  readonly bulkSelected?: boolean | undefined;
}

/** "Accept as Staged…" in a card's menu. */
const acceptCardAction = (onSelect: () => void): MobileCardAction => ({
  id: "accept-done",
  label: "Accept as Staged…",
  icon: <CheckCircle2Icon className="size-4" />,
  onSelect,
});

/**
 * A card in a list that can grow long. It redraws only when its own data changes, so every prop has
 * to keep its identity between board updates: no inline functions, objects or arrays.
 */
const BoardListCard = memo(function BoardListCard({
  reviews,
  actions,
  canSteer = false,
  canRetry = false,
  canAccept = false,
  canHoldMerges,
  canGroupMerges,
  ...card
}: VibeListCardProps & {
  readonly canSteer?: boolean;
  readonly canRetry?: boolean;
  readonly canAccept?: boolean;
  readonly retryPending?: boolean;
  readonly mergeHoldTooltip?: string | null;
  readonly stuckWait?: VibeStuckCardWait | undefined;
}) {
  const { item, recentReleases } = card;
  return (
    <VibeItemCard
      {...card}
      latestReview={reviews?.at(-1)}
      workflowChats={resolveVibeItemWorkflowChats({ item, reviews, recentReleases })}
      onSelect={(event) => actions.open(item.itemId, event.currentTarget)}
      onBulkToggle={actions.bulkToggle}
      onSteer={canSteer ? (...args) => actions.steer(item, ...args) : undefined}
      onRetry={canRetry ? () => actions.retry(item) : undefined}
      mobileActions={canAccept ? [acceptCardAction(() => actions.accept(item))] : undefined}
      onUnblock={actions.unblock}
      mergeHold={canHoldMerges ? actions.mergeHold : undefined}
      mergeGroup={canGroupMerges ? actions.mergeGroup : undefined}
    />
  );
});

interface QueuedCardProps extends VibeListCardProps {
  readonly isFirst: boolean;
  readonly isLast: boolean;
  /** While the lane is searched its neighbors are not the queue's, so only top and bottom stay. */
  readonly reorderLocked: boolean;
  /** Why the board's priority blocker keeps this item waiting, or `null` when it can start. */
  readonly holdMessage: string | null;
  readonly busy: boolean;
  /** Slots used, such as `2/2`, while every agent slot is taken; otherwise `null`. */
  readonly capacityLabel: string | null;
  /** The active items this one could replace. Empty while a slot is free. */
  readonly swapOptions: ReadonlyArray<SwappableActiveOption>;
  readonly addSlotOffer: VibeAddSlotOffer | null;
  /** Set while the ticket it waits for needs someone. */
  readonly stuckWait: VibeStuckCardWait | undefined;
}

/** The queued card itself. Separate from its drag wrapper, which redraws on every drag movement. */
const QueuedCard = memo(function QueuedCard({
  reviews,
  actions,
  isFirst,
  isLast,
  reorderLocked,
  holdMessage,
  busy,
  capacityLabel,
  swapOptions,
  addSlotOffer,
  canHoldMerges,
  canGroupMerges,
  ...card
}: QueuedCardProps & { readonly dragHandleProps: Record<string, unknown> | undefined }) {
  const { item, recentReleases, scheduleNowMs } = card;
  const held = holdMessage !== null;
  // A vetoed hold is parked; Escalate or Reinstate resumes it.
  const parked = vibeItemHoldVetoed(item);
  // Its work is already in another ticket, so there is nothing to start.
  const contained = isVibeContained(item);
  // It starts once its wait is over, so the card offers to end that instead.
  const waits = isVibeItemWaiting(item);
  const slotsFull = capacityLabel !== null;
  const nothingToSwap = slotsFull && swapOptions.length === 0;
  const canSwapStart =
    !contained && !waits && !held && !parked && slotsFull && swapOptions.length > 0;
  const mobileActions: ReadonlyArray<MobileCardAction> = [
    {
      id: "move-top",
      label: "Move to top",
      icon: <ArrowUpToLineIcon className="size-4" />,
      disabled: isFirst,
      onSelect: () => actions.move(item.itemId, "top"),
    },
    ...(reorderLocked
      ? []
      : [
          {
            id: "move-up",
            label: "Move up",
            icon: <ArrowUpIcon className="size-4" />,
            disabled: isFirst,
            onSelect: () => actions.move(item.itemId, "up"),
          },
          {
            id: "move-down",
            label: "Move down",
            icon: <ArrowDownIcon className="size-4" />,
            disabled: isLast,
            onSelect: () => actions.move(item.itemId, "down"),
          },
        ]),
    {
      id: "move-bottom",
      label: "Move to bottom",
      icon: <ArrowDownToLineIcon className="size-4" />,
      disabled: isLast,
      onSelect: () => actions.move(item.itemId, "bottom"),
    },
    ...(waits
      ? [
          {
            id: "clear-merge-wait",
            label: vibeEndWaitLabel(vibeItemWait(item)),
            icon: <PlayIcon className="size-4" />,
            separatorBefore: true,
            disabled: busy,
            onSelect: () => actions.endWait(item),
          },
        ]
      : []),
    ...(contained || waits
      ? []
      : [
          {
            id: "start-now",
            label:
              slotsFull && swapOptions.length === 1
                ? `Swap with "${swapOptions[0]!.title}"`
                : slotsFull && swapOptions.length > 1
                  ? "Swap into active slot…"
                  : "Start now",
            icon: <PlayIcon className="size-4" />,
            separatorBefore: true,
            disabled: held || busy || nothingToSwap,
            onSelect: () => {
              if (slotsFull && swapOptions.length > 1) actions.chooseSwap(item);
              else if (!nothingToSwap) actions.start(item, swapOptions[0]);
            },
          },
        ]),
    ...(canSwapStart && addSlotOffer?.blockedReason === null
      ? [
          {
            id: "add-slot-start",
            label: addSlotOffer.label,
            icon: <PlusIcon className="size-4" />,
            disabled: busy,
            onSelect: () => actions.addSlotAndStart(item, addSlotOffer),
          },
        ]
      : []),
  ];
  const startTooltip = parked
    ? "The hold is vetoed. Open the item to escalate or reinstate it."
    : held
      ? holdMessage
      : nothingToSwap
        ? "All agent slots are currently busy with items that cannot be swapped."
        : slotsFull
          ? `Slots full (${capacityLabel}) — click to ${addSlotOffer?.blockedReason === null ? "add a slot or " : ""}pause an active item and start now`
          : isVibeItemHeldBySchedule(item, scheduleNowMs ?? Date.now())
            ? "Start immediately ahead of schedule"
            : "Start this item now";
  return (
    <VibeItemCard
      {...card}
      latestReview={reviews?.at(-1)}
      workflowChats={resolveVibeItemWorkflowChats({ item, reviews, recentReleases })}
      onSelect={(event) => actions.open(item.itemId, event.currentTarget)}
      onBulkToggle={actions.bulkToggle}
      onStart={canSwapStart || contained || waits ? undefined : () => actions.start(item)}
      onClearMergeWait={waits ? () => actions.endWait(item) : undefined}
      clearMergeWaitDisabled={busy}
      onUnblock={actions.unblock}
      startDisabled={held || parked || busy || nothingToSwap}
      startTooltip={startTooltip}
      swapOptions={canSwapStart ? swapOptions : undefined}
      swapCapacityLabel={canSwapStart ? capacityLabel : undefined}
      onSwapStart={canSwapStart ? (replaceItem) => actions.start(item, replaceItem) : undefined}
      addSlotOffer={canSwapStart ? addSlotOffer : undefined}
      onAddSlotStart={(offer) => actions.addSlotAndStart(item, offer)}
      onSteer={(...args) => actions.steer(item, ...args)}
      mergeHold={canHoldMerges ? actions.mergeHold : undefined}
      mergeGroup={canGroupMerges ? actions.mergeGroup : undefined}
      dragHandleLabel={`Reorder ${item.title}`}
      mobileActions={mobileActions}
    />
  );
});

const SortableQueuedCard = memo(function SortableQueuedCard(props: QueuedCardProps) {
  const selecting = props.bulkSelected !== undefined;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.item.itemId,
    data: props.reorderLocked ? LOCKED_QUEUED_DRAG_DATA : QUEUED_DRAG_DATA,
    disabled: selecting || props.reorderLocked,
  });
  const dragHandleProps = useMemo(
    () => (props.reorderLocked ? undefined : { ...attributes, ...listeners }),
    [attributes, listeners, props.reorderLocked],
  );
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      data-dragging={isDragging ? "true" : undefined}
      className={cn(
        isDragging &&
          "opacity-30 [&>div]:border-dashed [&>div]:border-primary/45 [&>div]:bg-primary/[0.03]",
      )}
    >
      <QueuedCard {...props} dragHandleProps={dragHandleProps} />
    </div>
  );
});

export function selectVibeAttentionItem(items: readonly VibeItem[]): VibeItem | null {
  return (
    items.find(vibeItemAwaitsReviewerEditDecision) ??
    items.find(
      (item) => item.attention !== null && item.attention.kind !== "reviewer-edit-cancelled",
    ) ??
    null
  );
}

function DraggableActiveCard({
  environmentId,
  item,
  latestNote,
  latestReview,
  recentReleases,
  workflowChats,
  tagStyles,
  selected,
  canAcceptToDone = true,
  onSelect,
  onStop,
  stopDisabled,
  stopTooltip,
  onClearMergeWait,
  clearMergeWaitDisabled,
  mergeHold,
  mergeGroup,
  stuckWait,
  onUnblock,
  onRetry,
  retryPending,
  onSwitchModel,
  onSteer,
  roleModelConfig,
  mobileActions,
  scheduleNowMs,
  bulkSelected,
  onBulkToggle,
}: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly item: VibeItem;
  readonly latestNote: VibeNote | undefined;
  readonly latestReview: VibeReview | undefined;
  readonly recentReleases?: ReadonlyArray<VibeReleaseHistoryEntry> | undefined;
  readonly workflowChats?: VibeItemWorkflowChats | undefined;
  readonly tagStyles?: VibeTagStylesMap | undefined;
  readonly selected: boolean;
  readonly canAcceptToDone?: boolean | undefined;
  readonly onSelect: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  readonly onStop?: (() => void) | undefined;
  readonly stopDisabled?: boolean | undefined;
  readonly stopTooltip?: string | undefined;
  readonly onClearMergeWait?: (() => void) | undefined;
  readonly clearMergeWaitDisabled?: boolean | undefined;
  /** Set while this card can hold its merge or lift that hold. */
  readonly mergeHold?: VibeMergeHoldHandlers | undefined;
  /** Set while this card can merge together with others or undo that. */
  readonly mergeGroup?: VibeMergeGroupHandlers | undefined;
  /** Set while nothing on the board will end this item's wait by itself. */
  readonly stuckWait?: VibeStuckCardWait | undefined;
  readonly onUnblock?: VibeUnblockHandler | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly retryPending?: boolean | undefined;
  /** Opens the switch for a ticket that ran out of usage. */
  readonly onSwitchModel?: ((trigger: HTMLElement) => void) | undefined;
  readonly onSteer?: VibeItemSteerHandler | undefined;
  readonly roleModelConfig?: VibeItemRoleModelConfig | undefined;
  readonly mobileActions?: ReadonlyArray<MobileCardAction> | undefined;
  readonly scheduleNowMs?: number | undefined;
  readonly bulkSelected?: boolean | undefined;
  readonly onBulkToggle?: ((itemId: VibeItemId, range: boolean) => void) | undefined;
}) {
  const isActiveStatus =
    item.status === "working" ||
    item.status === "reviewing" ||
    item.status === "waiting-resource" ||
    item.status === "waiting-merge";
  const canDrag =
    bulkSelected === undefined &&
    (isActiveStatus || (item.status === "needs-you" && canAcceptToDone));
  const dragKind: VibeDragItemKind = isActiveStatus ? "active" : "needs-you";
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: item.itemId,
    disabled: !canDrag,
    data: { kind: dragKind } satisfies VibeDragItemData,
  });
  const dragHandleLabel = isActiveStatus
    ? canAcceptToDone
      ? `Drag ${item.title} to Queue or Staged`
      : `Drag ${item.title} to Queue`
    : `Drag ${item.title} to Staged`;
  return (
    <div
      ref={setNodeRef}
      data-dragging={isDragging ? "true" : undefined}
      className={cn(isDragging && "opacity-35 [&>div]:border-dashed [&>div]:border-primary/45")}
    >
      <VibeItemCard
        environmentId={environmentId}
        item={item}
        latestNote={latestNote}
        latestReview={latestReview}
        recentReleases={recentReleases}
        workflowChats={workflowChats}
        tagStyles={tagStyles}
        selected={selected}
        onSelect={onSelect}
        onStop={onStop}
        stopDisabled={stopDisabled}
        stopTooltip={stopTooltip}
        onClearMergeWait={onClearMergeWait}
        clearMergeWaitDisabled={clearMergeWaitDisabled}
        mergeHold={mergeHold}
        mergeGroup={mergeGroup}
        stuckWait={stuckWait}
        onUnblock={onUnblock}
        onRetry={onRetry}
        retryPending={retryPending}
        onSwitchModel={onSwitchModel}
        onSteer={onSteer}
        roleModelConfig={roleModelConfig}
        dragHandleProps={canDrag ? { ...attributes, ...listeners } : undefined}
        dragHandleLabel={dragHandleLabel}
        mobileActions={mobileActions}
        scheduleNowMs={scheduleNowMs}
        bulkSelected={bulkSelected}
        onBulkToggle={onBulkToggle}
      />
    </div>
  );
}

type LaneSearchProps = Pick<
  ComponentProps<typeof VibeSearchableLane>,
  "boardKey" | "lane" | "searchItems" | "tagStyles"
>;

function InProgressDropColumn({
  search,
  hidden,
  panelProps,
  draggingQueuedItem,
  dropHint,
  header,
  children,
}: {
  readonly search: LaneSearchProps;
  readonly hidden: boolean;
  readonly panelProps: HTMLAttributes<HTMLDivElement> | undefined;
  readonly draggingQueuedItem: boolean;
  readonly dropHint?: string | undefined;
  readonly header: ReactNode;
  readonly children: ReactNode;
}) {
  const { isOver, setNodeRef } = useDroppable({
    id: IN_PROGRESS_DROPPABLE_ID,
    disabled: !draggingQueuedItem,
  });
  return (
    <VibeSearchableLane
      {...search}
      ref={setNodeRef}
      {...panelProps}
      className={cn(
        "flex min-w-0 flex-1 flex-col md:min-w-[15rem] md:rounded-2xl md:border md:bg-card/60 md:shadow-2xs md:transition-[border-color,box-shadow,background-color] md:dark:bg-card/45",
        draggingQueuedItem && isOver
          ? "md:border-sky-500/70 md:bg-sky-500/[0.06] md:ring-2 md:ring-sky-500/30"
          : draggingQueuedItem
            ? "md:border-sky-500/40 md:border-dashed"
            : "md:border-border/75",
        hidden && "max-md:hidden",
      )}
    >
      {header}
      <VibeLaneBody className={COLUMN_BODY_CLASS}>
        {draggingQueuedItem ? (
          <div className="rounded-xl border border-dashed border-sky-500/50 bg-sky-500/10 px-3 py-2 text-center text-caption font-medium text-sky-700 dark:text-sky-300">
            {dropHint ?? "Drop here to start now"}
          </div>
        ) : null}
        {children}
      </VibeLaneBody>
    </VibeSearchableLane>
  );
}

function DoneDropColumn({
  search,
  hidden,
  panelProps,
  draggingAcceptableItem,
  header,
  children,
}: {
  readonly search: LaneSearchProps;
  readonly hidden: boolean;
  readonly panelProps: HTMLAttributes<HTMLDivElement> | undefined;
  readonly draggingAcceptableItem: boolean;
  readonly header: ReactNode;
  readonly children: ReactNode;
}) {
  const { isOver, setNodeRef } = useDroppable({
    id: DONE_DROPPABLE_ID,
    disabled: !draggingAcceptableItem,
  });
  return (
    <VibeSearchableLane
      {...search}
      ref={setNodeRef}
      {...panelProps}
      className={cn(
        "flex min-w-0 flex-1 flex-col md:min-w-[15rem] md:rounded-2xl md:border md:bg-card/60 md:shadow-2xs md:transition-[border-color,box-shadow,background-color] md:dark:bg-card/45",
        draggingAcceptableItem && isOver
          ? "md:border-emerald-500/70 md:bg-emerald-500/[0.06] md:ring-2 md:ring-emerald-500/30"
          : draggingAcceptableItem
            ? "md:border-emerald-500/40 md:border-dashed"
            : "md:border-border/75",
        hidden && "max-md:hidden",
      )}
    >
      {header}
      <VibeLaneBody className={COLUMN_BODY_CLASS}>
        {draggingAcceptableItem ? (
          <div className="rounded-xl border border-dashed border-emerald-500/50 bg-emerald-500/10 px-3 py-2 text-center text-caption font-medium text-emerald-700 dark:text-emerald-300">
            Drop here to accept as Staged
          </div>
        ) : null}
        {children}
      </VibeLaneBody>
    </VibeSearchableLane>
  );
}

function QueueDropColumn({
  search,
  hidden,
  panelProps,
  draggingActiveItem,
  dropHint,
  header,
  children,
}: {
  readonly search: LaneSearchProps;
  readonly hidden: boolean;
  readonly panelProps: HTMLAttributes<HTMLDivElement> | undefined;
  readonly draggingActiveItem: boolean;
  readonly dropHint?: string | undefined;
  readonly header: ReactNode;
  readonly children: ReactNode;
}) {
  const { isOver, setNodeRef } = useDroppable({
    id: QUEUE_DROPPABLE_ID,
    disabled: !draggingActiveItem,
  });
  return (
    <VibeSearchableLane
      {...search}
      ref={setNodeRef}
      {...panelProps}
      className={cn(
        "flex min-w-0 flex-1 flex-col md:min-w-[15rem] md:rounded-2xl md:border md:bg-card/60 md:shadow-2xs md:transition-[border-color,box-shadow,background-color] md:dark:bg-card/45",
        draggingActiveItem && isOver
          ? "md:border-primary/70 md:bg-primary/[0.05] md:ring-2 md:ring-primary/30"
          : draggingActiveItem
            ? "md:border-primary/40 md:border-dashed"
            : "md:border-border/75",
        hidden && "max-md:hidden",
      )}
    >
      {header}
      <VibeLaneBody className={COLUMN_BODY_CLASS}>
        {draggingActiveItem ? (
          <div className="rounded-xl border border-dashed border-primary/50 bg-primary/10 px-3 py-2 text-center text-caption font-medium text-primary">
            {dropHint ?? "Drop here to move back to Queue"}
          </div>
        ) : null}
        {children}
      </VibeLaneBody>
    </VibeSearchableLane>
  );
}

export function VibeBoardPage({
  environmentId,
  projectId,
  requestedAction,
  onActionConsumed,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** Opens this panel once the board has loaded, then calls `onActionConsumed`. */
  readonly requestedAction?: VibeBoardAction | undefined;
  /** Must drop `requestedAction`, or the panel reopens. */
  readonly onActionConsumed?: (() => void) | undefined;
}) {
  const navigate = useNavigate();
  const setLastBoard = useVibeNavigationStore((state) => state.setLastBoard);
  const projects = useProjects();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const config = configs.get(environmentId);
  const environmentSettings = useEnvironmentSettings(environmentId);
  const { timestampFormat } = useClientSettings();
  const recordProviderUsage = useProviderUsageStore((state) => state.record);
  const project = useMemo(
    () =>
      projects.find((entry) => entry.environmentId === environmentId && entry.id === projectId) ??
      null,
    [environmentId, projectId, projects],
  );

  useEffect(() => {
    setLastBoard({ environmentId, projectId });
  }, [environmentId, projectId, setLastBoard]);

  const boardAtom = useMemo(
    () => vibeEnvironment.board({ environmentId, input: { projectId } }),
    [environmentId, projectId],
  );
  const boardResult = useAtomValue(boardAtom);
  const refreshBoard = useAtomRefresh(boardAtom);
  const snapshot = Option.getOrNull(AsyncResult.value(boardResult));
  const boardLoadError = AsyncResult.isFailure(boardResult)
    ? (() => {
        const failure = squashAtomCommandFailure(boardResult);
        return failure instanceof Error ? failure.message : String(failure);
      })()
    : null;
  const boardEnvironment = useEnvironment(environmentId);
  const boardConnection = boardEnvironment?.connection ?? null;
  const boardLiveData = useVibeLiveDataStatus({
    key: `${environmentId}:${projectId}`,
    value: snapshot,
    connection: boardConnection,
  });
  const retryBoardConnection = useVibeConnectionRetry(
    environmentId,
    boardConnection?.phase ?? null,
    refreshBoard,
  );
  const openConnectionSettings = useCallback(() => {
    void navigate({ to: "/settings/connections" });
  }, [navigate]);

  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const steerBoard = useAtomCommand(vibeEnvironment.steerBoard, { reportFailure: false });
  const createItem = useAtomCommand(vibeEnvironment.createItem, { reportFailure: false });
  const updateItem = useAtomCommand(vibeEnvironment.updateItem, { reportFailure: false });
  const autoIntake = useAtomCommand(vibeEnvironment.autoIntake, { reportFailure: false });
  const steerAutoIntake = useAtomCommand(vibeEnvironment.steerAutoIntake, { reportFailure: false });
  const retryAutoIntake = useAtomCommand(vibeEnvironment.retryAutoIntake, {
    reportFailure: false,
  });
  const dismissAutoIntake = useAtomCommand(vibeEnvironment.dismissAutoIntake, {
    reportFailure: false,
  });
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const shipRelease = useAtomCommand(vibeEnvironment.shipRelease, { reportFailure: false });
  const deployRelease = useAtomCommand(vibeEnvironment.deployRelease, { reportFailure: false });
  const acceptItem = useAtomCommand(vibeEnvironment.acceptItem, { reportFailure: false });
  const startItem = useAtomCommand(vibeEnvironment.startItem, { reportFailure: false });
  const clearMergeWait = useAtomCommand(vibeEnvironment.clearMergeWait, { reportFailure: false });
  const liftMergeAfter = useAtomCommand(vibeEnvironment.liftMergeAfter, { reportFailure: false });
  const setContainedIn = useAtomCommand(vibeEnvironment.setContainedIn, { reportFailure: false });
  const clearMergeGroup = useAtomCommand(vibeEnvironment.clearMergeGroup, { reportFailure: false });
  const retryItem = useAtomCommand(vibeEnvironment.retryItem, { reportFailure: false });
  const steerItem = useAtomCommand(vibeEnvironment.steerItem, { reportFailure: false });
  const clearInterruptHold = useAtomCommand(vibeEnvironment.clearInterruptHold, {
    reportFailure: false,
  });
  const clearDone = useAtomCommand(vibeEnvironment.clearDone, { reportFailure: false });
  const cleanupStorage = useAtomCommand(vibeEnvironment.cleanupStorage, { reportFailure: false });
  const saveRetention = useAtomCommand(vibeEnvironment.setWorktreeRetention, {
    reportFailure: false,
  });
  const [savingRetention, setSavingRetention] = useState(false);
  const [clearingInterruptHold, setClearingInterruptHold] = useState(false);
  const [cleanupDialogOpen, setCleanupDialogOpen] = useState(false);
  const [clearingDone, setClearingDone] = useState(false);
  const [cleaningStorage, setCleaningStorage] = useState(false);
  const [updatingDeployMode, setUpdatingDeployMode] = useState(false);
  const [inspectingStorage, setInspectingStorage] = useState(false);
  const [storageInspection, setStorageInspection] = useState<
    | (StorageUsage & {
        readonly cleanRemovableCount: number;
        readonly keptWorktrees: number;
        readonly keptDetails: ReadonlyArray<VibeKeptWorktreeDetail>;
      })
    | null
  >(null);
  const [storageInspectionError, setStorageInspectionError] = useState<string | null>(null);
  const [confirmDiscardWorktree, setConfirmDiscardWorktree] = useState<string | null>(null);
  const [discardingWorktree, setDiscardingWorktree] = useState(false);
  const storageInspectSeqRef = useRef(0);
  const moveItem = useAtomCommand(vibeEnvironment.moveItem, { reportFailure: false });
  const refreshServerProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const consumeProviderUsageReset = useAtomCommand(serverEnvironment.consumeProviderUsageReset, {
    reportFailure: false,
  });
  const openTerminal = useAtomCommand(terminalEnvironment.open, { reportFailure: false });
  const writeTerminal = useAtomCommand(terminalEnvironment.write, { reportFailure: false });

  const boardKeybindings = config?.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS;
  const boardTerminalThreadId = useMemo(() => vibeBoardTerminalThreadId(projectId), [projectId]);
  const boardTerminalRef = useMemo(
    () => scopeThreadRef(environmentId, boardTerminalThreadId),
    [boardTerminalThreadId, environmentId],
  );
  const [terminalDrawerOpen, setTerminalDrawerOpen] = useState(false);
  const [terminalFocusRequestId, setTerminalFocusRequestId] = useState(0);
  const [lastInvokedScriptByProjectId, setLastInvokedScriptByProjectId] = useLocalStorage(
    LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
    {},
    LastInvokedScriptByProjectSchema,
  );
  const knownBoardTerminals = useKnownTerminalSessions({
    environmentId,
    threadId: boardTerminalThreadId,
  });
  const boardTerminalMetadataLoaded = useTerminalMetadataLoaded(environmentId);
  const boardTerminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, boardTerminalRef),
  );
  const serverBoardTerminalIds = useMemo(
    () => knownBoardTerminals.map((session) => session.target.terminalId),
    [knownBoardTerminals],
  );
  useTerminalSessionReconciliation(
    boardTerminalRef,
    serverBoardTerminalIds,
    boardTerminalUiState.terminalIds,
    boardTerminalMetadataLoaded,
  );
  const boardRunningTerminalIds = useMemo(
    () => selectRunningSubprocessTerminalIds(knownBoardTerminals),
    [knownBoardTerminals],
  );
  const boardTerminalWorking = useMemo(
    () =>
      knownBoardTerminals.some(
        (session) => session.state.hasRunningSubprocess || session.state.working === true,
      ),
    [knownBoardTerminals],
  );

  const handleRunProjectScript = useCallback(
    async (script: ProjectScript) => {
      if (!project || isBuiltInProject(project)) return;
      if (!scriptsForThread([script], project.id, null).length) return;
      setLastInvokedScriptByProjectId((current) =>
        current[project.id] === script.id ? current : { ...current, [project.id]: script.id },
      );

      const uiState = selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        boardTerminalRef,
      );
      const knownIds = Array.from(
        new Set([
          ...uiState.terminalIds,
          ...knownBoardTerminals.map((session) => session.target.terminalId),
        ]),
      );
      const { terminalId: targetTerminalId, shouldCreateNewTerminal } =
        resolveProjectScriptTerminalTarget({
          panelActiveTerminalId: null,
          fallbackActiveTerminalId: uiState.activeTerminalId || null,
          knownTerminalIds: knownIds,
          panelTerminalIds: [],
          runningTerminalIds: boardRunningTerminalIds,
          defaultTerminalId: DEFAULT_THREAD_TERMINAL_ID,
        });

      const cwd = project.workspaceRoot;
      const runtimeEnv = projectScriptRuntimeEnv({ project: { cwd } });
      requestTerminalGeometryActivation(boardTerminalRef, targetTerminalId, "drawer");
      if (shouldCreateNewTerminal) {
        useTerminalUiStateStore.getState().newTerminal(boardTerminalRef, targetTerminalId);
      } else {
        useTerminalUiStateStore.getState().ensureTerminal(boardTerminalRef, targetTerminalId);
      }
      setTerminalDrawerOpen(true);
      setTerminalFocusRequestId((value) => value + 1);

      const openResult = await openTerminal({
        environmentId,
        input: shouldCreateNewTerminal
          ? {
              threadId: boardTerminalThreadId,
              terminalId: targetTerminalId,
              cwd,
              env: runtimeEnv,
              cols: 120,
              rows: 30,
            }
          : {
              threadId: boardTerminalThreadId,
              terminalId: targetTerminalId,
              cwd,
              env: runtimeEnv,
            },
      });
      if (openResult._tag === "Failure") {
        if (shouldCreateNewTerminal) {
          useTerminalUiStateStore
            .getState()
            .rejectPendingTerminalOpen(boardTerminalRef, targetTerminalId);
        }
        if (!isAtomCommandInterrupted(openResult)) {
          const error = squashAtomCommandFailure(openResult);
          toastManager.add({
            type: "error",
            title: `Failed to run "${script.name}"`,
            description: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }

      const writeResult = await writeTerminal({
        environmentId,
        input: {
          threadId: boardTerminalThreadId,
          terminalId: targetTerminalId,
          data: `${script.command}\r`,
        },
      });
      if (writeResult._tag === "Failure" && !isAtomCommandInterrupted(writeResult)) {
        const error = squashAtomCommandFailure(writeResult);
        toastManager.add({
          type: "error",
          title: `Failed to run "${script.name}"`,
          description: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [
      boardRunningTerminalIds,
      boardTerminalRef,
      boardTerminalThreadId,
      environmentId,
      knownBoardTerminals,
      openTerminal,
      project,
      setLastInvokedScriptByProjectId,
      writeTerminal,
    ],
  );

  const mobileLayout = useIsMobile();
  const settingsScrollRef = useRef<HTMLDivElement>(null);
  const columnId = useId();
  const [selectedItemId, setSelectedItemId] = useState<VibeItemId | null>(null);
  const detailTriggerRef = useRef<HTMLButtonElement | null>(null);
  const mobileStatusLightRef = useRef<HTMLButtonElement>(null);
  const mobileMenuToggleRef = useRef<HTMLButtonElement>(null);
  const desktopReleaseRef = useRef<HTMLButtonElement>(null);
  const releaseDetailFocusRef = useRef<(() => HTMLButtonElement | null) | null>(null);
  const releaseFocusCleanupRef = useRef<(() => void) | null>(null);
  const boardHeaderRef = useRef<HTMLElement>(null);
  const deployHoldItemIds = useMemo(
    () => new Set((snapshot?.deployHolds ?? []).map((hold) => hold.itemId)),
    [snapshot?.deployHolds],
  );
  const clearableDoneCount = useMemo(
    () =>
      (snapshot?.items ?? []).filter(
        (item) => item.status === "done" && !deployHoldItemIds.has(item.itemId),
      ).length,
    [deployHoldItemIds, snapshot?.items],
  );
  const heldDoneCount = useMemo(
    () =>
      (snapshot?.items ?? []).filter(
        (item) => item.status === "done" && deployHoldItemIds.has(item.itemId),
      ).length,
    [deployHoldItemIds, snapshot?.items],
  );
  const keptWorktreeCount = snapshot?.keptWorktreeCount ?? 0;
  const hasCleanupActions =
    snapshot?.usesWorktrees || clearableDoneCount > 0 || keptWorktreeCount > 0;
  const snapshotItemsRef = useLatestRef<ReadonlyArray<VibeItem>>(snapshot?.items ?? []);
  const keptWorktreeCountRef = useLatestRef(keptWorktreeCount);
  const usesWorktreesRef = useLatestRef(snapshot?.usesWorktrees === true);
  const hasFinishedWorktreesRef = useLatestRef(snapshot?.finishedWorktrees !== undefined);

  const buildFallbackKeptDetails = useCallback(
    (keptCount: number): ReadonlyArray<VibeKeptWorktreeDetail> => {
      const doneWithPaths = snapshotItemsRef.current.filter(
        (item) => item.status === "done" && item.worktreePath !== null,
      );
      if (doneWithPaths.length > 0) {
        return doneWithPaths.map((item) => ({
          itemId: item.itemId,
          title: item.title,
          worktreePath: item.worktreePath!,
          branch: item.branch,
          mergedCommit: item.mergedCommit,
          discardable: false,
          reason: keptCount > 0 ? ("remove-failed" as const) : null,
          detail: keptCount > 0 ? "Inspection details unavailable." : "Clean and safe to remove.",
          removableCleanly: keptCount === 0,
        }));
      }
      return [];
    },
    [],
  );

  const storageDialogRef = useRef<HTMLDivElement>(null);
  const inspectStorage = useCallback(async () => {
    const seq = ++storageInspectSeqRef.current;
    setInspectingStorage(true);
    setStorageInspectionError(null);
    try {
      const result = await cleanupStorage({
        environmentId,
        input: { projectId, dryRun: true, measureUsage: true },
      });
      if (seq !== storageInspectSeqRef.current) return;
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        setStorageInspectionError(
          failure instanceof Error ? failure.message : "Could not inspect kept worktrees.",
        );
        return;
      }
      const keptDetails =
        result.value.keptDetails ?? buildFallbackKeptDetails(result.value.keptWorktrees);
      const cleanRemovableCount =
        result.value.cleanRemovableCount ??
        keptDetails.filter((entry) => entry.removableCleanly).length;
      setStorageInspection({
        ...result.value,
        cleanRemovableCount,
        keptWorktrees: result.value.keptWorktrees,
        keptDetails,
      });
    } finally {
      if (seq === storageInspectSeqRef.current) {
        setInspectingStorage(false);
      }
    }
  }, [buildFallbackKeptDetails, cleanupStorage, environmentId, projectId]);

  useEffect(() => {
    if (!cleanupDialogOpen) {
      storageInspectSeqRef.current += 1;
      setConfirmDiscardWorktree(null);
      setStorageInspectionError(null);
      setStorageInspection(null);
      return;
    }
    if (
      keptWorktreeCountRef.current > 0 ||
      usesWorktreesRef.current ||
      hasFinishedWorktreesRef.current
    ) {
      void inspectStorage();
    } else {
      setStorageInspection({
        cleanRemovableCount: 0,
        keptWorktrees: 0,
        keptDetails: [],
      });
    }
  }, [cleanupDialogOpen, inspectStorage]);

  async function handleClearDone() {
    if (clearableDoneCount === 0) return;
    await boardActionGuard.run("clear-done", async () => {
      setClearingDone(true);
      try {
        const result = await clearDone({
          environmentId,
          input: { projectId },
        });
        if (result._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: "Could not clear finished items",
            description:
              squashAtomCommandFailure(result) instanceof Error
                ? (squashAtomCommandFailure(result) as Error).message
                : "Try again in a moment.",
          });
          return;
        }
        const count = result.value.deletedCount;
        toastManager.add({
          type: "success",
          title:
            count === 0
              ? "No finished items to clear"
              : `Cleared ${count} finished ${count === 1 ? "item" : "items"}`,
          description:
            heldDoneCount > 0
              ? `${heldDoneCount} deploy-held ${heldDoneCount === 1 ? "item was" : "items were"} kept.`
              : undefined,
        });
        const hasWorktreesToRecheck =
          keptWorktreeCountRef.current > 0 || (storageInspection?.keptDetails.length ?? 0) > 0;
        if (!hasWorktreesToRecheck) {
          setCleanupDialogOpen(false);
        } else {
          void inspectStorage();
        }
      } finally {
        setClearingDone(false);
      }
    });
  }

  async function handleCleanupStorage(onlyCleanPath?: string) {
    if (cleaningStorage || discardingWorktree || inspectingStorage) return;
    await boardActionGuard.run("cleanup-storage", async () => {
      setCleaningStorage(true);
      try {
        const result = await cleanupStorage({
          environmentId,
          input: { projectId, ...(onlyCleanPath ? { onlyCleanPath } : {}) },
        });
        if (result._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: "Worktree cleanup failed",
            description:
              squashAtomCommandFailure(result) instanceof Error
                ? (squashAtomCommandFailure(result) as Error).message
                : "Try again in a moment.",
          });
          return;
        }
        const { removedWorktrees, removedBranches, keptWorktrees } = result.value;
        const keptDetails =
          result.value.keptDetails ?? buildFallbackKeptDetails(result.value.keptWorktrees);
        const cleanRemovableCount =
          result.value.cleanRemovableCount ??
          keptDetails.filter((entry) => entry.removableCleanly).length;
        setStorageInspection({
          ...result.value,
          cleanRemovableCount,
          keptWorktrees,
          keptDetails,
        });
        if (storageInspection?.usage) void inspectStorage();
        toastManager.add({
          type: "success",
          title:
            removedWorktrees > 0 || removedBranches > 0
              ? `Removed ${removedWorktrees} ${removedWorktrees === 1 ? "worktree" : "worktrees"}`
              : "No clean worktrees to remove",
          description:
            keptWorktrees > 0
              ? `${keptWorktrees} ${keptWorktrees === 1 ? "worktree was" : "worktrees were"} kept for review.`
              : undefined,
        });
      } finally {
        setCleaningStorage(false);
      }
    });
  }

  async function handleDiscardKeptWorktrees(entries: ReadonlyArray<VibeKeptWorktreeDetail>) {
    const discardTokens = entries.flatMap((entry) =>
      entry.discardToken ? [entry.discardToken] : [],
    );
    if (discardingWorktree || !entries.length || discardTokens.length !== entries.length) return;
    const itemIds = entries.flatMap((entry) => (entry.itemId ? [entry.itemId] : []));
    const paths = entries.flatMap((entry) => (entry.itemId === null ? [entry.worktreePath] : []));
    await boardActionGuard.run("discard-worktree", async () => {
      setDiscardingWorktree(true);
      try {
        const result = await cleanupStorage({
          environmentId,
          input: {
            projectId,
            discardTokens,
            ...(itemIds.length > 0 ? { forceRemoveItemIds: [...itemIds] } : {}),
            ...(paths.length > 0 ? { forceRemovePaths: [...paths] } : {}),
          },
        });
        if (result._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: "Could not discard kept worktree",
            description:
              squashAtomCommandFailure(result) instanceof Error
                ? (squashAtomCommandFailure(result) as Error).message
                : "Try again in a moment.",
          });
          return;
        }
        setConfirmDiscardWorktree(null);
        const { removedWorktrees, keptWorktrees } = result.value;
        const keptDetails =
          result.value.keptDetails ?? buildFallbackKeptDetails(result.value.keptWorktrees);
        const cleanRemovableCount =
          result.value.cleanRemovableCount ??
          keptDetails.filter((entry) => entry.removableCleanly).length;
        setStorageInspection({
          ...result.value,
          cleanRemovableCount,
          keptWorktrees,
          keptDetails,
        });
        if (storageInspection?.usage) void inspectStorage();
        toastManager.add({
          type: "success",
          title:
            removedWorktrees > 0
              ? `Discarded ${removedWorktrees} kept ${removedWorktrees === 1 ? "worktree" : "worktrees"}`
              : "No kept worktrees were removed",
          description:
            removedWorktrees < entries.length
              ? "Some worktrees were skipped. Review the refreshed details before confirming again."
              : "Merged commits in your Git repository and Merge History remain intact.",
        });
      } finally {
        setDiscardingWorktree(false);
      }
    });
  }

  async function handleCopyWorktreePath(worktreePath: string) {
    try {
      await navigator.clipboard?.writeText(worktreePath);
      toastManager.add({
        type: "success",
        title: "Copied worktree path",
      });
    } catch {
      toastManager.add({
        type: "error",
        title: "Could not copy path",
      });
    }
  }

  const openItem = (itemId: VibeItemId, trigger?: HTMLButtonElement) => {
    detailTriggerRef.current = trigger ?? null;
    releaseDetailFocusRef.current = null;
    setSelectedItemId(itemId);
  };
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [detailMobileLayoutAtReleaseOpen, setDetailMobileLayoutAtReleaseOpen] =
    useState(mobileLayout);
  useEffect(() => () => releaseFocusCleanupRef.current?.(), []);
  const handleReleaseCloseComplete = () => {
    const resolveTarget = releaseDetailFocusRef.current;
    releaseDetailFocusRef.current = null;
    if (!resolveTarget) return;

    // Resolve the control after the detail becomes interactive again.
    releaseFocusCleanupRef.current = restoreFocusWhenBackgroundInteractive(() => {
      syncAriaHiddenInert();
      const target = resolveTarget();
      if (!target || !focusElementIfAvailable(target) || document.activeElement !== target) {
        return false;
      }
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
      return true;
    });
  };
  const [releaseHistoryTarget, setReleaseHistoryTarget] = useState<{
    readonly releaseId?: VibeReleaseId;
    readonly holdItemId?: VibeItemId;
  } | null>(null);
  const [releaseInitialTab, setReleaseInitialTab] = useState<"current" | "deploy" | "history">(
    "current",
  );
  const [quickShipping, setQuickShipping] = useState(false);
  const [manualDeployingReleaseId, setManualDeployingReleaseId] = useState<VibeReleaseId | null>(
    null,
  );
  const manualDeployingReleaseIdRef = useRef<VibeReleaseId | null>(null);
  const [optimisticQueuedDeployIds, setOptimisticQueuedDeployIds] = useState<
    ReadonlySet<VibeReleaseId>
  >(() => new Set());
  const optimisticQueuedDeployIdsRef = useRef<Set<VibeReleaseId>>(new Set());
  const optimisticQueuedTimersRef = useRef<Map<VibeReleaseId, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  const boardActionGuard = usePendingActionGuard();
  const togglingScheduler = boardActionGuard.isPending("toggle-scheduler");
  const [boardSteerOpen, setBoardSteerOpen] = useState(false);
  const [stoppingBoardSteer, setStoppingBoardSteer] = useState(false);
  const [customAgentsOpen, setCustomAgentsOpen] = useState(false);
  const [customAgentsInput, setCustomAgentsInput] = useState("");
  const [customAgentsError, setCustomAgentsError] = useState<string | null>(null);
  const [pendingDoneDropItem, setPendingDoneDropItem] = useState<VibeItem | null>(null);
  const [acceptingDoneDrop, setAcceptingDoneDrop] = useState(false);
  const [tagFilter, setTagFilter] = useState<VibeTagFilterState>(EMPTY_VIBE_TAG_FILTER);
  const [questionsOnly, setQuestionsOnly] = useState(false);
  const [desktopFilterOpen, setDesktopFilterOpen] = useState(false);
  const [mobileTagFilterOpen, setMobileTagFilterOpen] = useState(false);
  const [manageTagsOpen, setManageTagsOpen] = useState(false);
  const [mobileColumn, setMobileColumn] = useState<MobileColumnKey>(() =>
    readRememberedMobileColumn(environmentId, projectId),
  );
  const [modelsSettingsOpen, setModelsSettingsOpen] = useState(false);
  const [mobileStatusOpen, setMobileStatusOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [mobileMenuHasOpened, setMobileMenuHasOpened] = useState(false);
  const desktopSettingsToggleRef = useRef<HTMLButtonElement | null>(null);
  const boardScrollportRef = useRef<HTMLDivElement>(null);
  // Board scroll offset captured just before the phone settings panel hides the lanes. Keyed
  // by board so switching projects while the panel is open never scrolls the next board.
  const savedBoardScrollRef = useRef<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly top: number;
  } | null>(null);
  const settingsHeadingId = useId();
  const desktopFilterToggleRef = useRef<HTMLButtonElement | null>(null);
  const [draggingItemId, setDraggingItemId] = useState<VibeItemId | null>(null);
  const [optimisticQueueOrder, setOptimisticQueueOrder] = useState<OptimisticQueueOrder | null>(
    null,
  );
  const optimisticQueueGenRef = useRef(0);
  const [pendingSwapItem, setPendingSwapItem] = useState<VibeItem | null>(null);
  const [mergeDialog, setMergeDialog] = useState<{
    readonly kind: "merge-after" | "contained-in" | "merge-group";
    readonly itemId: VibeItemId;
  } | null>(null);
  const ticketDialogTriggerRef = useRef<HTMLElement | null>(null);
  const [mergeAnywayHeld, setMergeAnywayHeld] = useState<VibeMergeHeldItem | null>(null);
  /** The ticket whose model is being switched, as it was when the dialog opened. */
  const [switchModelItem, setSwitchModelItem] = useState<VibeUsagePausedItem | null>(null);
  const [pendingItemIds, setPendingItemIds] = useState<ReadonlySet<VibeItemId>>(
    () => new Set<VibeItemId>(),
  );
  const pendingItemIdsRef = useRef<Set<VibeItemId>>(new Set());

  // Local drafts for Builder, Advisor, Reviewer, and Release Agent (Apply / Revert workflow)
  const [draftBuilder, setDraftBuilder] = useState<ModelSelection | null | undefined>(undefined);
  const [draftAdvisor, setDraftAdvisor] = useState<ModelSelection | null | undefined>(undefined);
  const [draftReviewer, setDraftReviewer] = useState<ModelSelection | null | undefined>(undefined);
  const [draftRelease, setDraftRelease] = useState<ModelSelection | null | undefined>(undefined);
  const [deployDraft, setDeployDraft] = useState<{
    root: string;
    selection: ModelSelection | null;
  }>();
  const deployModelRoot = snapshot?.deployWorkspaceRoot ?? snapshot?.workspaceRoot;
  const draftDeploy = sameVibeWorkspacePath(deployDraft?.root, deployModelRoot)
    ? deployDraft?.selection
    : undefined;
  const setDraftDeploy = useCallback(
    (selection: ModelSelection | null | undefined) => {
      if (selection === undefined) setDeployDraft(undefined);
      else if (deployModelRoot) setDeployDraft({ root: deployModelRoot, selection });
    },
    [deployModelRoot],
  );
  const [applyingModels, setApplyingModels] = useState(false);
  const [showShippedArchive, setShowShippedArchive] = useState(false);

  // New item dialog state ("auto" quick triage vs "manual" structured card)
  const [createOpen, setCreateOpen] = useState(false);
  const [keepChoice, setKeepChoice] = useState<boolean>();
  const [mobileModelControlsExpanded, setMobileModelControlsExpanded] = useState(false);
  const [mobileManualMetaExpanded, setMobileManualMetaExpanded] = useState(false);
  const [createDragOver, setCreateDragOver] = useState(false);
  const createDragDepthRef = useRef(0);
  const [attachmentFeedback, setAttachmentFeedback] = useState<
    (VibeAttachmentFeedback & { readonly verb: "Pasted" | "Attached" }) | null
  >(null);
  const attachmentFeedbackRef = useRef<
    (VibeAttachmentFeedback & { readonly verb: "Pasted" | "Attached" }) | null
  >(null);
  const [attachmentStatusMessage, setAttachmentStatusMessage] = useState("");
  const attachmentFeedbackTimerRef = useRef<number | null>(null);
  const attachmentFeedbackSeqRef = useRef(0);
  const clearAttachmentFeedbackTimer = useCallback(() => {
    if (attachmentFeedbackTimerRef.current !== null) {
      window.clearTimeout(attachmentFeedbackTimerRef.current);
      attachmentFeedbackTimerRef.current = null;
    }
  }, []);
  const setAttachmentFeedbackState = useCallback(
    (next: (VibeAttachmentFeedback & { readonly verb: "Pasted" | "Attached" }) | null) => {
      attachmentFeedbackRef.current = next;
      setAttachmentFeedback(next);
    },
    [],
  );
  useEffect(() => clearAttachmentFeedbackTimer, [clearAttachmentFeedbackTimer]);
  useEffect(() => {
    if (createOpen) {
      setNewScheduleDraft((prev) =>
        prev.mode === "none" ? createDefaultVibeScheduleDraft(Date.now()) : prev,
      );
      return;
    }
    setKeepChoice(undefined);
    setMobileModelControlsExpanded(false);
    setMobileManualMetaExpanded(false);
    setCreateDragOver(false);
    createDragDepthRef.current = 0;
    clearAttachmentFeedbackTimer();
    setAttachmentFeedbackState(null);
    setAttachmentStatusMessage("");
  }, [createOpen, clearAttachmentFeedbackTimer, setAttachmentFeedbackState]);
  const projectKeep = snapshot?.board.keepWorktreeDefault;
  const canChooseRetention = snapshot?.usesWorktrees && projectKeep !== undefined;
  const keepInput =
    canChooseRetention && keepChoice !== undefined ? { keepWorktree: keepChoice } : {};
  const [createMode, setCreateMode] = useState<"auto" | "manual">("auto");
  const [autoPrompt, setAutoPrompt] = useState("");
  const [editingFailedIntakeRun, setEditingFailedIntakeRun] = useState<VibeAutoIntakeRun | null>(
    null,
  );
  const [keptFailedAttachments, setKeptFailedAttachments] = useState<
    ReadonlyArray<ChatImageAttachment>
  >([]);
  const [rememberedAutoModel, setRememberedAutoModel] = useState<ModelSelection | null>(() =>
    readRememberedAutoIntakeModel(environmentId, projectId),
  );
  const [newTitle, setNewTitle] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newItemType, setNewItemType] = useState<VibeItemType | null>(null);
  const [newPriority, setNewPriority] = useState<VibeItemPriority | null>(null);
  const [newFastMode, setNewFastMode] = useState<VibeFastModeChoice>("inherit");
  const newFastModeLabelId = useId();
  const [newPriorityAllocation, setNewPriorityAllocation] = useState(false);
  const [newSkipReview, setNewSkipReview] = useState(false);
  const [newTags, setNewTags] = useState<ReadonlyArray<VibeTag>>([]);
  const [newRequiredResources, setNewRequiredResources] = useState<
    ReadonlyArray<VibeResourceEstimate>
  >([]);
  const [newScheduleOpen, setNewScheduleOpen] = useState(false);
  const [newScheduleDraft, setNewScheduleDraft] = useState<VibeScheduleDraft>(() =>
    createDefaultVibeScheduleDraft(Date.now()),
  );
  const [scheduleClockMs, setScheduleClockMs] = useState(() => Date.now());
  const [newAttachments, setNewAttachments] = useState<ReadonlyArray<VibeDraftAttachment>>([]);
  const newAttachmentsRef = useRef(newAttachments);
  const draftAttachmentGenerationRef = useRef(0);
  const nextDraftAttachmentIdRef = useRef(0);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const createDialogPopupRef = useRef<HTMLDivElement | null>(null);
  const createAutoPromptRef = useRef<HTMLTextAreaElement | null>(null);
  const createManualTitleRef = useRef<HTMLInputElement | null>(null);
  const createManualDescriptionRef = useRef<HTMLTextAreaElement | null>(null);
  const createAttachmentInputRef = useRef<HTMLInputElement | null>(null);
  const createAutoTabRef = useRef<HTMLButtonElement | null>(null);
  const createManualTabRef = useRef<HTMLButtonElement | null>(null);
  const newClaudeAccountLoginRef =
    useRef<PendingClaudeAccountLogin<VibeClaudeAccountTarget> | null>(null);

  useEffect(() => {
    if (!mobileLayout) {
      setMobileStatusOpen(false);
      setMobileMenuOpen(false);
    }
  }, [mobileLayout]);

  useEffect(() => {
    setDraftBuilder(undefined);
    setDraftAdvisor(undefined);
    setDraftReviewer(undefined);
    setDraftRelease(undefined);
    setDeployDraft(undefined);
    setShowShippedArchive(false);
    setRememberedAutoModel(readRememberedAutoIntakeModel(environmentId, projectId));
    setMobileColumn(readRememberedMobileColumn(environmentId, projectId));
    setTagFilter(EMPTY_VIBE_TAG_FILTER);
    setDesktopFilterOpen(false);
    setModelsSettingsOpen(false);
    setMobileStatusOpen(false);
    setMobileMenuOpen(false);
    setMobileMenuHasOpened(false);
    setOptimisticQueueOrder(null);
    setPendingSwapItem(null);
    setPendingItemIds(new Set());
    setTerminalDrawerOpen(false);
  }, [environmentId, projectId]);

  const boardLoaded = snapshot !== null;
  useEffect(() => {
    if (requestedAction === undefined || !boardLoaded) return;
    setCreateMode("auto");
    setCreateOpen(true);
    onActionConsumed?.();
  }, [boardLoaded, onActionConsumed, requestedAction]);

  const sensors = useSensors(useSensor(PointerSensor, DRAG_POINTER_OPTIONS));

  const notesByItem = useRowsByItem(snapshot?.notes);
  const reviewsByItem = useRowsByItem(snapshot?.reviews);

  /** Items with a role's question open, for the board's Questions filter. */
  const openQuestionItemCount = useMemo(
    () => (snapshot?.items ?? []).filter((item) => (item.openQuestions?.length ?? 0) > 0).length,
    [snapshot?.items],
  );
  // The filter switches itself off once no question is left, so the board cannot sit empty.
  const filteringQuestions = questionsOnly && openQuestionItemCount > 0;
  const filteredItems = useMemo(() => {
    const items = snapshot?.items ?? [];
    const tagged = hasActiveVibeTagFilter(tagFilter)
      ? items.filter((item) => itemMatchesVibeTagFilter(item, tagFilter))
      : items;
    return filteringQuestions
      ? tagged.filter((item) => (item.openQuestions?.length ?? 0) > 0)
      : tagged;
  }, [filteringQuestions, snapshot?.items, tagFilter]);

  const serverColumns = useMemo(() => {
    const queued: VibeItem[] = [];
    const inProgress: VibeItem[] = [];
    const inReview: VibeItem[] = [];
    const done: VibeItem[] = [];
    const shippedArchive: VibeItem[] = [];
    const needsYou: VibeItem[] = [];
    for (const item of filteredItems) {
      switch (vibeColumnForItem(item, reviewsByItem.get(item.itemId))) {
        case "queue":
          queued.push(item);
          break;
        case "in-progress":
          inProgress.push(item);
          break;
        case "in-review":
          inReview.push(item);
          break;
        case "done":
          if (
            item.status === "done" &&
            (snapshot?.usesWorktrees || isVibeItemInShippedArchive(item))
          ) {
            shippedArchive.push(item);
          } else {
            done.push(item);
          }
          break;
        case "needs-you":
          needsYou.push(item);
          break;
      }
    }
    queued.sort((a, b) => a.position - b.position);
    shippedArchive.sort((a, b) =>
      (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt),
    );
    return { queued, inProgress, inReview, done, shippedArchive, needsYou };
  }, [filteredItems, reviewsByItem, snapshot?.usesWorktrees]);

  useEffect(() => {
    if (
      shouldClearOptimisticQueueOrder(
        serverColumns.queued,
        optimisticQueueOrder,
        snapshot?.items ?? [],
      )
    ) {
      setOptimisticQueueOrder(null);
    }
  }, [optimisticQueueOrder, serverColumns.queued, snapshot?.items]);

  const displayedQueued = useMemo(
    () => applyOptimisticQueueOrder(serverColumns.queued, optimisticQueueOrder?.orderedIds ?? null),
    [optimisticQueueOrder?.orderedIds, serverColumns.queued],
  );
  const columns = useMemo(
    () => ({ ...serverColumns, queued: displayedQueued }),
    [displayedQueued, serverColumns],
  );
  const effectiveMobileColumn: MobileColumnKey =
    mobileColumn === "needs-you" && columns.needsYou.length === 0 ? "queue" : mobileColumn;
  const [attentionItems, cancelledItems] = useMemo(() => {
    const isCancelled = (item: VibeItem) => item.attention?.kind === "reviewer-edit-cancelled";
    return [
      columns.needsYou.filter((item) => !isCancelled(item)),
      columns.needsYou.filter(isCancelled),
    ];
  }, [columns.needsYou]);
  /** Each lane's lists from top to bottom. A search sorts every list by itself. */
  const bulkLists = useMemo(
    () => ({
      queue: [columns.queued],
      "needs-you": [attentionItems, cancelledItems],
      done: [columns.done],
    }),
    [attentionItems, cancelledItems, columns.done, columns.queued],
  );
  const bulkLanes = useMemo(
    () => ({
      queue: columns.queued,
      "needs-you": bulkLists["needs-you"].flat(),
      done: columns.done,
    }),
    [bulkLists, columns.done, columns.queued],
  );
  const heldDeployItemIds = useMemo(
    () => new Set((snapshot?.deployHolds ?? []).map((hold) => hold.itemId)),
    [snapshot?.deployHolds],
  );
  const bulk = useVibeBulkSelect({
    environmentId,
    projectId,
    items: snapshot?.items,
    lanes: bulkLanes,
    shownLane: mobileLayout ? effectiveMobileColumn : null,
    allowedTags: snapshot?.board.allowedTags,
    heldDeployItemIds,
  });
  /** Hidden while a lane has nothing to select, so an empty lane keeps a clean header. */
  const bulkToggle = (lane: VibeBulkLane) =>
    bulkLanes[lane].length > 0 || bulk.lane === lane ? (
      <VibeBulkSelectToggle bulk={bulk} lane={lane} />
    ) : null;
  const bulkBar = (lane: VibeBulkLane) =>
    bulk.lane === lane ? (
      <VibeBulkBar
        bulk={bulk}
        lane={lane}
        lists={bulkLists[lane]}
        environmentId={environmentId}
        board={snapshot?.board}
        switchModelConfig={config?.vibeSwitchPausedModel === true ? itemRoleModelConfig : undefined}
      />
    ) : null;
  const inProgressCounts = useMemo(() => {
    const { working, waitingResource, waitingMerge } = countVibeWorkingItems(columns.inProgress);
    return { working, waiting: waitingResource + waitingMerge };
  }, [columns.inProgress]);
  const queuedItemIdSet = useMemo(
    () => new Set<string>(columns.queued.map((item) => item.itemId)),
    [columns.queued],
  );

  const canHoldMerges = config?.vibeMergeAfter === true && snapshot?.usesWorktrees === true;
  const canMarkContained = canHoldMerges && config?.vibeContainedIn === true;
  const canMergeAnyway = canHoldMerges && config?.vibeMergeAnyway === true;
  const mergeDialogItem = mergeDialog
    ? (snapshot?.items.find((item) => item.itemId === mergeDialog.itemId) ?? null)
    : null;
  const canGroupMerges = config?.vibeMergeGroups === true && snapshot?.usesWorktrees === true;
  const selectedItem = useMemo(
    () =>
      selectedItemId
        ? (snapshot?.items.find((item) => item.itemId === selectedItemId) ?? null)
        : null,
    [selectedItemId, snapshot?.items],
  );

  const selectedHeldDeployReleaseIds = useMemo(
    () =>
      selectedItemId
        ? (snapshot?.deployHolds ?? [])
            .filter((hold) => hold.itemId === selectedItemId)
            .map((hold) => hold.releaseId)
        : [],
    [selectedItemId, snapshot?.deployHolds],
  );

  const blocker = useMemo(() => vibeActivationBlocker(snapshot?.items ?? []), [snapshot?.items]);
  const pendingInterrupts = snapshot?.pendingInterrupts === true;
  const interruptStopUnconfirmed = pendingInterrupts && snapshot?.interruptStopUnconfirmed === true;
  const blockerInterrupts = snapshot?.blockerInterrupts;
  const heldByBlocker = useCallback(
    (item: VibeItem) =>
      !vibeCanActivate(
        { blockerId: blocker?.itemId ?? null, pendingInterrupts, blockerInterrupts },
        item.itemId,
      ),
    [blocker?.itemId, blockerInterrupts, pendingInterrupts],
  );
  const acceptHoldMessage = pendingInterrupts
    ? interruptStopUnconfirmed
      ? "A provider stop could not be confirmed. Check the interrupted chats below, then confirm stopped to release the hold."
      : "Waiting for the interrupted chats to stop."
    : null;
  /** Why this ticket cannot be accepted yet. The blocker waits only for the chats it needs. */
  const acceptHoldFor = useCallback(
    (item: VibeItem) =>
      vibeWaitsForStoppingChats(
        { blockerId: blocker?.itemId ?? null, pendingInterrupts, blockerInterrupts },
        item.itemId,
      )
        ? acceptHoldMessage
        : null,
    [acceptHoldMessage, blocker?.itemId, blockerInterrupts, pendingInterrupts],
  );
  const canAcceptBoardItem = useCallback(
    (item: VibeItem) => canAcceptVibeItem(item) && !isVibeItemAcceptHeld(item, acceptHoldFor(item)),
    [acceptHoldFor],
  );
  const pendingDoneDropTarget = useMemo(() => {
    if (pendingDoneDropItem === null) return null;
    const live = snapshot?.items.find((entry) => entry.itemId === pendingDoneDropItem.itemId);
    if (snapshot && !live) return null;
    const resolved = live ?? pendingDoneDropItem;
    return canAcceptVibeItem(resolved) ? resolved : null;
  }, [pendingDoneDropItem, snapshot]);

  useEffect(() => {
    if (pendingDoneDropItem !== null && pendingDoneDropTarget === null) {
      setPendingDoneDropItem(null);
    }
  }, [pendingDoneDropItem, pendingDoneDropTarget]);

  const draggingItem = useMemo(
    () =>
      draggingItemId
        ? (snapshot?.items.find((item) => item.itemId === draggingItemId) ?? null)
        : null,
    [draggingItemId, snapshot?.items],
  );
  const draggingQueuedItem = draggingItem?.status === "queued";
  const draggingActiveItem =
    draggingItem?.status === "working" ||
    draggingItem?.status === "reviewing" ||
    draggingItem?.status === "waiting-resource" ||
    draggingItem?.status === "waiting-merge";
  const draggingAcceptableItem = draggingItem !== null && canAcceptBoardItem(draggingItem);

  const envProviders = useMemo(() => config?.providers ?? [], [config?.providers]);
  const fallbackModelSelection = useMemo(
    () => resolveAppModelSelectionState(environmentSettings, envProviders),
    [envProviders, environmentSettings],
  );
  const projectDefaultSelection = project?.defaultModelSelection ?? fallbackModelSelection;
  const board = snapshot?.board;
  // On phones the open settings panel replaces the board lanes, so one flag drives both.
  const settingsExpanded = Boolean(board) && modelsSettingsOpen;

  // Hiding the lanes clamps the scrollport to the top; put the board back where it was on close.
  useLayoutEffect(() => {
    if (settingsExpanded) return;
    const saved = savedBoardScrollRef.current;
    savedBoardScrollRef.current = null;
    if (
      saved &&
      saved.environmentId === environmentId &&
      saved.projectId === projectId &&
      boardScrollportRef.current
    ) {
      boardScrollportRef.current.scrollTop = saved.top;
    }
  }, [environmentId, projectId, settingsExpanded]);

  const effectiveBuilderSelection =
    (draftBuilder !== undefined ? draftBuilder : board?.modelSelection) ?? projectDefaultSelection;
  const effectiveReviewerSelection =
    (draftReviewer !== undefined ? draftReviewer : board?.reviewerModelSelection) ??
    effectiveBuilderSelection;
  const effectiveAutoIntakeSelection = rememberedAutoModel ?? effectiveBuilderSelection;
  const autoIntakeModelOptionsByInstance = useMemo(
    () =>
      getCustomModelOptionsByInstance(
        environmentSettings,
        envProviders,
        effectiveAutoIntakeSelection.instanceId,
        effectiveAutoIntakeSelection.model,
      ),
    [
      effectiveAutoIntakeSelection.instanceId,
      effectiveAutoIntakeSelection.model,
      envProviders,
      environmentSettings,
    ],
  );
  const updateAutoIntakeModel = useCallback(
    (next: ModelSelection) => {
      setRememberedAutoModel(next);
      writeRememberedAutoIntakeModel(environmentId, projectId, next);
    },
    [environmentId, projectId],
  );
  const activeBuilderProvider = useMemo(
    () =>
      envProviders.find(
        (provider) => provider.instanceId === effectiveBuilderSelection.instanceId,
      ) ?? null,
    [effectiveBuilderSelection.instanceId, envProviders],
  );
  const instanceEntries = useMemo(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(
          deriveProviderInstanceEntries(envProviders),
          environmentSettings,
        ),
      ),
    [envProviders, environmentSettings],
  );
  const activeAutoIntakeEntry = useMemo(
    () =>
      instanceEntries.find(
        (entry) => entry.instanceId === effectiveAutoIntakeSelection.instanceId,
      ) ?? null,
    [effectiveAutoIntakeSelection.instanceId, instanceEntries],
  );
  const roleLabel = useCallback(
    (assigned: ModelSelection) => {
      if (environmentSettings.chatMode !== "shared-backend") {
        return formatCompactRoleModel(assigned, instanceEntries);
      }
      const route = vibeSharedRoute(environmentSettings, envProviders, assigned);
      return route?.available ? route.model : "Unavailable";
    },
    [environmentSettings, envProviders, instanceEntries],
  );
  const autoIntakeCompactModelLabel = useMemo(
    () => roleLabel(effectiveAutoIntakeSelection),
    [effectiveAutoIntakeSelection, roleLabel],
  );
  const manualMetaCompactLabel = useMemo(() => {
    const parts: string[] = [];
    if (newItemType) parts.push(VIBE_ITEM_TYPE_META[newItemType].label);
    if (newPriority) parts.push(VIBE_PRIORITY_META[newPriority].label);
    return parts.length > 0 ? parts.join(" · ") : "Type & Priority";
  }, [newItemType, newPriority]);
  const isMacShortcuts =
    typeof navigator !== "undefined" && isMacPlatform(navigator.platform || navigator.userAgent);
  const rolePresets = useMemo(() => buildVibeRolePresets(instanceEntries), [instanceEntries]);

  const boardDiscoveryInstanceIds = useMemo(
    () =>
      envProviders
        .filter((provider) => provider.enabled && provider.supportsAccountSwitch)
        .map((provider) => provider.instanceId),
    [envProviders],
  );
  const accountSwitch = useChatProviderAccountSwitch({
    environmentId,
    providerStatuses: envProviders,
    activeProviderStatus: activeBuilderProvider,
    discoverInstanceIds: boardDiscoveryInstanceIds,
    newClaudeAccountLoginRef,
  });
  const [pendingClaudeTarget, setPendingClaudeTarget] =
    useState<VibeClaudeAccountTarget>("builder");
  const { requestProviderAccountSwitch } = accountSwitch;
  const roleSwitchHandlers = useMemo<
    Record<VibeClaudeAccountTarget, RequestProviderAccountAction>
  >(() => {
    const makeHandler =
      (target: VibeClaudeAccountTarget): RequestProviderAccountAction =>
      (instanceId, intent) => {
        setPendingClaudeTarget(target);
        requestProviderAccountSwitch(instanceId, intent);
      };
    return {
      builder: makeHandler("builder"),
      advisor: makeHandler("advisor"),
      reviewer: makeHandler("reviewer"),
      release: makeHandler("release"),
      deploy: makeHandler("deploy"),
      releaseDialog: makeHandler("releaseDialog"),
      deployDialog: makeHandler("deployDialog"),
      autoIntake: makeHandler("autoIntake"),
    };
  }, [requestProviderAccountSwitch]);
  const requestRoleProviderAccountSwitch = useCallback(
    (target: VibeClaudeAccountTarget): RequestProviderAccountAction => roleSwitchHandlers[target],
    [roleSwitchHandlers],
  );

  const boardEnvironmentLabel = boardEnvironment?.label ?? config?.environment.label ?? null;
  const boardConnectionCopy =
    boardLiveData.status === "loading" || boardLiveData.status === "live"
      ? null
      : vibeConnectionCopy({
          status: boardLiveData.status,
          phase: boardConnection?.phase ?? null,
          hostLabel: boardEnvironmentLabel,
          keepsDropping: boardLiveData.keepsDropping,
          view: "board",
        });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const openProviderSettings = useCallback(() => {
    void navigate({ to: "/settings/providers" });
  }, [navigate]);
  const manageProviderAccounts =
    primaryEnvironmentId === environmentId ? openProviderSettings : undefined;

  const releasePreviewAtom = useMemo(
    () => vibeEnvironment.releasePreview({ environmentId, input: { projectId } }),
    [environmentId, projectId],
  );
  const refreshReleasePreview = useAtomRefresh(releasePreviewAtom);

  const applyingModelsCountRef = useRef(0);
  const applyModelChanges = useCallback(
    async (
      patch: {
        readonly modelSelection?: ModelSelection | null;
        readonly advisorModelSelection?: ModelSelection | null;
        readonly reviewerModelSelection?: ModelSelection | null;
        readonly releaseModelSelection?: ModelSelection | null;
        readonly deployModelSelection?: ModelSelection | null;
      },
      options?: {
        readonly notifyRole?: "Merge Agent" | "Deploy Agent";
        readonly refreshReleasePreview?: boolean;
      },
    ) => {
      const deployRoot = options?.notifyRole ? deployModelRoot : deployDraft?.root;
      if (
        (applyingModelsCountRef.current > 0 && !options?.notifyRole) ||
        ("deployModelSelection" in patch &&
          (!deployRoot || !sameVibeWorkspacePath(deployRoot, deployModelRoot)))
      ) {
        return;
      }
      applyingModelsCountRef.current += 1;
      setApplyingModels(true);
      try {
        const result = await updateBoard({
          environmentId,
          input: {
            projectId,
            ...patch,
            ...("deployModelSelection" in patch && deployRoot
              ? { expectedWorkspaceRoot: deployRoot }
              : {}),
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: options?.notifyRole
              ? `Could not update ${options.notifyRole} model`
              : "Could not save model changes",
            description: failure instanceof Error ? failure.message : String(failure),
          });
        } else {
          if ("modelSelection" in patch) setDraftBuilder(undefined);
          if ("advisorModelSelection" in patch) setDraftAdvisor(undefined);
          if ("reviewerModelSelection" in patch) setDraftReviewer(undefined);
          if ("releaseModelSelection" in patch) setDraftRelease(undefined);
          if ("deployModelSelection" in patch) {
            if (options?.notifyRole) {
              setDeployDraft((current) =>
                sameVibeWorkspacePath(current?.root, deployRoot) ? undefined : current,
              );
            } else {
              setDeployDraft((current) => (current === deployDraft ? undefined : current));
            }
          }
          if (options?.notifyRole) {
            toastManager.add({
              type: "success",
              title: `Updated ${options.notifyRole} model`,
            });
          }
          if (options?.refreshReleasePreview) {
            refreshReleasePreview();
          }
        }
      } finally {
        applyingModelsCountRef.current = Math.max(0, applyingModelsCountRef.current - 1);
        setApplyingModels(applyingModelsCountRef.current > 0);
      }
    },
    [deployDraft, deployModelRoot, environmentId, projectId, refreshReleasePreview, updateBoard],
  );

  const handleClaudeAccountAddedAndSignedIn = useCallback(
    (
      instanceId: ProviderInstanceId,
      model: string,
      target: VibeClaudeAccountTarget | undefined,
    ) => {
      const nextSelection = createModelSelection(instanceId, model);
      switch (target) {
        case "advisor": {
          const base =
            (draftAdvisor !== undefined ? draftAdvisor : board?.advisorModelSelection) ??
            effectiveBuilderSelection;
          setDraftAdvisor(selectAppModelWithHighEffort(base, nextSelection, envProviders));
          break;
        }
        case "reviewer": {
          setDraftReviewer(
            selectAppModelWithHighEffort(effectiveReviewerSelection, nextSelection, envProviders),
          );
          break;
        }
        case "release": {
          const base =
            (draftRelease !== undefined ? draftRelease : board?.releaseModelSelection) ??
            effectiveReviewerSelection;
          setDraftRelease(selectAppModelWithHighEffort(base, nextSelection, envProviders));
          break;
        }
        case "releaseDialog": {
          const base = board?.releaseModelSelection ?? effectiveReviewerSelection;
          void applyModelChanges(
            {
              releaseModelSelection: selectAppModelWithHighEffort(
                base,
                nextSelection,
                envProviders,
              ),
            },
            { notifyRole: "Merge Agent" },
          );
          break;
        }
        case "deploy": {
          const base =
            (draftDeploy !== undefined ? draftDeploy : board?.deployModelSelection) ??
            board?.releaseModelSelection ??
            effectiveReviewerSelection;
          setDraftDeploy(selectAppModelWithHighEffort(base, nextSelection, envProviders));
          break;
        }
        case "deployDialog": {
          const base =
            board?.deployModelSelection ??
            board?.releaseModelSelection ??
            effectiveReviewerSelection;
          void applyModelChanges(
            {
              deployModelSelection: selectAppModelWithHighEffort(base, nextSelection, envProviders),
            },
            { notifyRole: "Deploy Agent", refreshReleasePreview: true },
          );
          break;
        }
        case "autoIntake": {
          updateAutoIntakeModel(
            selectAppModelWithHighEffort(effectiveAutoIntakeSelection, nextSelection, envProviders),
          );
          break;
        }
        case "builder": {
          setDraftBuilder(
            selectAppModelWithHighEffort(effectiveBuilderSelection, nextSelection, envProviders),
          );
          break;
        }
      }
    },
    [
      applyModelChanges,
      board?.advisorModelSelection,
      board?.deployModelSelection,
      board?.releaseModelSelection,
      draftAdvisor,
      draftDeploy,
      draftRelease,
      effectiveAutoIntakeSelection,
      effectiveBuilderSelection,
      effectiveReviewerSelection,
      envProviders,
      updateAutoIntakeModel,
    ],
  );

  const claudeAccounts = useClaudeAccountManagement({
    environmentId,
    scopeKey: projectId,
    onAccountAddedAndSignedIn: handleClaudeAccountAddedAndSignedIn,
    providerStatuses: envProviders,
    providerAccountSwitch: accountSwitch.providerAccountSwitch,
    newClaudeAccountLoginRef,
    beginProviderAccountSwitch: accountSwitch.beginProviderAccountSwitch,
  });

  const { addClaudeAccount } = claudeAccounts;
  const triggerAddClaudeAccount = useCallback(
    (target: VibeClaudeAccountTarget, preferredModel: string) =>
      addClaudeAccount({ preferredModel, target }),
    [addClaudeAccount],
  );

  const renderClaudeAccountsForTarget = useCallback(
    (target: VibeClaudeAccountTarget) => (provider: ServerProvider, close: () => void) => {
      const selection =
        target === "advisor"
          ? ((draftAdvisor !== undefined ? draftAdvisor : board?.advisorModelSelection) ??
            effectiveBuilderSelection)
          : target === "reviewer"
            ? effectiveReviewerSelection
            : target === "release"
              ? ((draftRelease !== undefined ? draftRelease : board?.releaseModelSelection) ??
                effectiveReviewerSelection)
              : target === "releaseDialog"
                ? (board?.releaseModelSelection ?? effectiveReviewerSelection)
                : target === "deploy"
                  ? ((draftDeploy !== undefined ? draftDeploy : board?.deployModelSelection) ??
                    board?.releaseModelSelection ??
                    effectiveReviewerSelection)
                  : target === "deployDialog"
                    ? (board?.deployModelSelection ??
                      board?.releaseModelSelection ??
                      effectiveReviewerSelection)
                    : target === "autoIntake"
                      ? effectiveAutoIntakeSelection
                      : effectiveBuilderSelection;
      const roleLabel =
        target === "advisor"
          ? "Advisor"
          : target === "reviewer"
            ? "Reviewer"
            : target === "release" || target === "releaseDialog"
              ? "Merge"
              : target === "deploy" || target === "deployDialog"
                ? "Deploy"
                : target === "autoIntake"
                  ? "Auto-route"
                  : "Builder";
      const savesImmediately =
        target === "autoIntake" || target === "releaseDialog" || target === "deployDialog";
      return (
        <ClaudeAccountsPanel
          providers={envProviders}
          activeInstanceId={selection.instanceId}
          activeModel={selection.model}
          reauthInstanceId={provider.instanceId}
          activeSwitch={accountSwitch.providerAccountSwitch}
          environmentId={environmentId}
          onUseAccount={(instanceId, model) =>
            handleClaudeAccountAddedAndSignedIn(instanceId, model, target)
          }
          onSwitchUser={requestRoleProviderAccountSwitch(target)}
          onSignInAccount={(instanceId) =>
            void accountSwitch.beginProviderAccountSwitch(instanceId)
          }
          onAddAccount={() => triggerAddClaudeAccount(target, selection.model)}
          addingAccount={claudeAccounts.addingClaudeAccount}
          selectionContext={
            savesImmediately
              ? `Choose an account for ${roleLabel} on ${boardEnvironmentLabel ? notificationDisplayText(boardEnvironmentLabel) : "this environment"}. Your selection is saved for this project.`
              : roleAccountSelectionContext(roleLabel, boardEnvironmentLabel ?? undefined)
          }
          onRemoveAccount={claudeAccounts.removeClaudeAccount}
          onManageAccounts={manageProviderAccounts}
          onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
          close={close}
        />
      );
    },
    [
      accountSwitch.beginProviderAccountSwitch,
      accountSwitch.providerAccountSwitch,
      accountSwitch.showProviderAccountSwitch,
      board?.advisorModelSelection,
      board?.deployModelSelection,
      board?.releaseModelSelection,
      claudeAccounts.addingClaudeAccount,
      claudeAccounts.removeClaudeAccount,
      boardEnvironmentLabel,
      draftAdvisor,
      draftDeploy,
      draftRelease,
      effectiveAutoIntakeSelection,
      effectiveBuilderSelection,
      effectiveReviewerSelection,
      envProviders,
      environmentId,
      handleClaudeAccountAddedAndSignedIn,
      manageProviderAccounts,
      requestRoleProviderAccountSwitch,
      triggerAddClaudeAccount,
    ],
  );
  const usageRoleSelections = useMemo<
    ReadonlyArray<readonly [VibeClaudeAccountTarget, ModelSelection | null | undefined]>
  >(
    () => [
      ["builder", effectiveBuilderSelection],
      ["advisor", draftAdvisor !== undefined ? draftAdvisor : board?.advisorModelSelection],
      ["reviewer", effectiveReviewerSelection],
      ["release", draftRelease !== undefined ? draftRelease : board?.releaseModelSelection],
      ["deploy", draftDeploy !== undefined ? draftDeploy : board?.deployModelSelection],
    ],
    [
      board?.advisorModelSelection,
      board?.deployModelSelection,
      board?.releaseModelSelection,
      draftAdvisor,
      draftDeploy,
      draftRelease,
      effectiveBuilderSelection,
      effectiveReviewerSelection,
    ],
  );
  const fallbackUsageHeaderTarget = useMemo<{
    readonly target: VibeClaudeAccountTarget;
    readonly selection: ModelSelection;
  }>(() => {
    const claudeRole = usageRoleSelections.find(([, selection]) => {
      if (!selection) return false;
      return (
        envProviders.find((entry) => entry.instanceId === selection.instanceId)?.driver ===
        "claudeAgent"
      );
    });
    if (claudeRole && claudeRole[1]) {
      return { target: claudeRole[0], selection: claudeRole[1] };
    }
    return { target: "builder", selection: effectiveBuilderSelection };
  }, [effectiveBuilderSelection, envProviders, usageRoleSelections]);
  const handleUsageSwitchUser = useCallback<RequestProviderAccountAction>(
    (instanceId, intent) => {
      const matchingRole = usageRoleSelections.find(
        ([, selection]) => selection?.instanceId === instanceId,
      );
      const target = matchingRole ? matchingRole[0] : fallbackUsageHeaderTarget.target;
      requestRoleProviderAccountSwitch(target)(instanceId, intent);
    },
    [fallbackUsageHeaderTarget.target, requestRoleProviderAccountSwitch, usageRoleSelections],
  );
  const renderUsageAccounts = useCallback(
    (provider: ServerProvider, close: () => void) => {
      if (isSingleLoginDriver(provider.driver)) {
        return (
          <ProviderAccountHistoryPanel
            provider={provider}
            environmentId={environmentId}
            activeSwitch={accountSwitch.providerAccountSwitch}
            onSwitchUser={handleUsageSwitchUser}
            onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
            close={close}
          />
        );
      }
      const matchingRole = usageRoleSelections.find(
        ([, selection]) => selection?.instanceId === provider.instanceId,
      );
      const target = matchingRole ? matchingRole[0] : fallbackUsageHeaderTarget.target;
      return renderClaudeAccountsForTarget(target)(provider, close);
    },
    [
      accountSwitch.providerAccountSwitch,
      accountSwitch.showProviderAccountSwitch,
      environmentId,
      fallbackUsageHeaderTarget.target,
      handleUsageSwitchUser,
      renderClaudeAccountsForTarget,
      usageRoleSelections,
    ],
  );
  const renderDialogClaudeAccounts = useMemo(
    () => renderClaudeAccountsForTarget(pendingClaudeTarget),
    [pendingClaudeTarget, renderClaudeAccountsForTarget],
  );

  const handleRefreshProvider = useCallback(
    async (provider: ServerProvider) => {
      const result = await refreshServerProviders({
        environmentId,
        input: { instanceId: provider.instanceId },
      });
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
      for (const report of Object.values(
        deriveProviderUsageReports(result.value.providers, [], environmentId),
      )) {
        recordProviderUsage(report);
      }
    },
    [environmentId, recordProviderUsage, refreshServerProviders],
  );

  const handleUseProviderReset = useCallback(
    async (provider: ServerProvider, creditId: string | undefined, idempotencyKey: string) => {
      const result = await consumeProviderUsageReset({
        environmentId,
        input: {
          instanceId: provider.instanceId,
          idempotencyKey,
          ...(creditId ? { creditId } : {}),
        },
      });
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
      for (const report of Object.values(
        deriveProviderUsageReports(result.value.providers, [], environmentId),
      )) {
        recordProviderUsage(report);
      }
      return result.value.outcome;
    },
    [consumeProviderUsageReset, environmentId, recordProviderUsage],
  );

  const builderDirty =
    board !== undefined &&
    draftBuilder !== undefined &&
    !sameNullableSelection(draftBuilder, board.modelSelection);
  const advisorDirty =
    board !== undefined &&
    draftAdvisor !== undefined &&
    !sameNullableSelection(draftAdvisor, board.advisorModelSelection ?? null);
  const reviewerDirty =
    board !== undefined &&
    draftReviewer !== undefined &&
    !sameNullableSelection(draftReviewer, board.reviewerModelSelection ?? null);
  const releaseDirty =
    board !== undefined &&
    draftRelease !== undefined &&
    !sameNullableSelection(draftRelease, board.releaseModelSelection ?? null);
  const deployDirty =
    board !== undefined &&
    draftDeploy !== undefined &&
    !sameNullableSelection(draftDeploy, board.deployModelSelection ?? null);
  const dirtyRoleCount =
    Number(builderDirty) +
    Number(advisorDirty) +
    Number(reviewerDirty) +
    Number(releaseDirty) +
    Number(deployDirty);

  const effectiveAdvisorSelection =
    draftAdvisor !== undefined ? draftAdvisor : (board?.advisorModelSelection ?? null);
  const effectiveReleaseSelection =
    (draftRelease !== undefined ? draftRelease : board?.releaseModelSelection) ??
    effectiveReviewerSelection;
  const effectiveDeploySelection =
    (draftDeploy !== undefined ? draftDeploy : board?.deployModelSelection) ??
    board?.releaseModelSelection ??
    effectiveReviewerSelection;

  const matchingRolePreset = useMemo(() => {
    if (!board || rolePresets.length === 0) return null;
    const rawBuilder = draftBuilder !== undefined ? draftBuilder : board.modelSelection;
    const rawAdvisor =
      draftAdvisor !== undefined ? draftAdvisor : (board.advisorModelSelection ?? null);
    const rawReviewer =
      draftReviewer !== undefined ? draftReviewer : (board.reviewerModelSelection ?? null);
    const rawRelease =
      draftRelease !== undefined ? draftRelease : (board.releaseModelSelection ?? null);
    const rawDeploy =
      draftDeploy !== undefined ? draftDeploy : (board.deployModelSelection ?? null);
    return (
      rolePresets.find(
        (preset) =>
          sameNullableSelection(rawBuilder, preset.builder) &&
          sameNullableSelection(rawAdvisor, preset.advisor) &&
          sameNullableSelection(rawReviewer, preset.reviewer) &&
          sameNullableSelection(rawRelease, preset.release) &&
          (preset.deploy
            ? sameNullableSelection(rawDeploy, preset.deploy)
            : rawDeploy === null || sameNullableSelection(rawDeploy, preset.release)),
      ) ?? null
    );
  }, [board, draftAdvisor, draftBuilder, draftDeploy, draftRelease, draftReviewer, rolePresets]);

  const builderSummaryLabel = useMemo(
    () => roleLabel(effectiveBuilderSelection),
    [effectiveBuilderSelection, roleLabel],
  );
  const reviewerSummaryLabel = useMemo(
    () => roleLabel(effectiveReviewerSelection),
    [effectiveReviewerSelection, roleLabel],
  );
  const reviewerDiffersFromBuilder = !sameNullableSelection(
    effectiveReviewerSelection,
    effectiveBuilderSelection,
  );
  const builderProviderIcon = useMemo(() => {
    const driver = instanceEntries.find(
      (entry) => entry.instanceId === effectiveBuilderSelection.instanceId,
    )?.driverKind;
    return driver ? PROVIDER_ICON_BY_PROVIDER[driver] : undefined;
  }, [effectiveBuilderSelection.instanceId, instanceEntries]);

  const roleProblemCount = useMemo(() => {
    const checked = new Set<ProviderInstanceId>();
    let count = 0;
    const activeSelections: ReadonlyArray<ModelSelection | null | undefined> = [
      effectiveBuilderSelection,
      effectiveAdvisorSelection,
      effectiveReviewerSelection,
      effectiveReleaseSelection,
      effectiveDeploySelection,
    ];
    for (const selection of activeSelections) {
      if (!selection || checked.has(selection.instanceId)) continue;
      checked.add(selection.instanceId);
      const provider = envProviders.find((entry) => entry.instanceId === selection.instanceId);
      if (!provider) continue;
      if (
        providerNeedsAccountRepair(provider) ||
        provider.auth.status === "unauthenticated" ||
        provider.status === "error"
      ) {
        count += 1;
      }
    }
    return count;
  }, [
    effectiveAdvisorSelection,
    effectiveBuilderSelection,
    effectiveDeploySelection,
    effectiveReleaseSelection,
    effectiveReviewerSelection,
    envProviders,
  ]);

  const revertAllModelDrafts = useCallback(() => {
    setDraftBuilder(undefined);
    setDraftAdvisor(undefined);
    setDraftReviewer(undefined);
    setDraftRelease(undefined);
    setDraftDeploy(undefined);
  }, [setDraftDeploy]);

  const applyAllModelDrafts = useCallback(() => {
    void applyModelChanges({
      ...(builderDirty ? { modelSelection: draftBuilder ?? null } : {}),
      ...(advisorDirty ? { advisorModelSelection: draftAdvisor ?? null } : {}),
      ...(reviewerDirty ? { reviewerModelSelection: draftReviewer ?? null } : {}),
      ...(releaseDirty ? { releaseModelSelection: draftRelease ?? null } : {}),
      ...(deployDirty ? { deployModelSelection: draftDeploy ?? null } : {}),
    });
  }, [
    advisorDirty,
    applyModelChanges,
    builderDirty,
    deployDirty,
    draftAdvisor,
    draftBuilder,
    draftDeploy,
    draftRelease,
    draftReviewer,
    releaseDirty,
    reviewerDirty,
  ]);

  const BuilderSummaryIcon = builderProviderIcon;

  const effectiveAllowedTags = useMemo(
    () => resolveVibeAllowedTags(board?.allowedTags),
    [board?.allowedTags],
  );
  const availableManualCuratedTags = useMemo(() => {
    const selected = new Set(newTags.map((tag) => tag.toLowerCase()));
    return effectiveAllowedTags.filter((tag) => !selected.has(tag.toLowerCase()));
  }, [effectiveAllowedTags, newTags]);

  function addDraftTag(raw: string) {
    const cleaned = raw.trim();
    if (!cleaned || newTags.length >= VIBE_MAX_TAGS_PER_ITEM) return;
    const matchedCanonical = effectiveAllowedTags.find(
      (tag) => tag.toLowerCase() === cleaned.toLowerCase(),
    );
    const nextTag = matchedCanonical ?? (cleaned as VibeTag);
    if (newTags.some((existing) => existing.toLowerCase() === nextTag.toLowerCase())) {
      return;
    }
    setNewTags((prev) => [...prev, nextTag]);
  }

  function announceAttachmentFeedback(
    verb: "Pasted" | "Attached",
    message: string,
    statusMessage: string,
    addedIds: ReadonlyArray<string>,
  ) {
    clearAttachmentFeedbackTimer();
    attachmentFeedbackSeqRef.current += 1;
    const feedbackId = attachmentFeedbackSeqRef.current;
    setAttachmentFeedbackState({ id: feedbackId, verb, message, addedIds });
    setAttachmentStatusMessage(statusMessage);
    attachmentFeedbackTimerRef.current = window.setTimeout(() => {
      attachmentFeedbackTimerRef.current = null;
      if (attachmentFeedbackRef.current?.id === feedbackId) {
        setAttachmentFeedbackState(null);
      }
    }, 3500);
  }

  function clearNewAttachments() {
    draftAttachmentGenerationRef.current += 1;
    newAttachmentsRef.current = [];
    setNewAttachments([]);
    clearAttachmentFeedbackTimer();
    setAttachmentFeedbackState(null);
    setAttachmentStatusMessage("");
  }

  function removeNewAttachment(id: string) {
    const removed = newAttachmentsRef.current.find((entry) => entry.id === id);
    const next = newAttachmentsRef.current.filter((entry) => entry.id !== id);
    newAttachmentsRef.current = next;
    setNewAttachments(next);
    const currentFeedback = attachmentFeedbackRef.current;
    if (currentFeedback && currentFeedback.addedIds.includes(id)) {
      const remainingEntries = currentFeedback.addedIds
        .filter((addedId) => addedId !== id)
        .map((addedId) => next.find((entry) => entry.id === addedId))
        .filter((entry): entry is VibeDraftAttachment => entry !== undefined);
      if (remainingEntries.length === 0) {
        clearAttachmentFeedbackTimer();
        setAttachmentFeedbackState(null);
      } else {
        const updatedMessage =
          remainingEntries.length === 1
            ? `${currentFeedback.verb} ${remainingEntries[0]!.upload.name}`
            : `${currentFeedback.verb} ${remainingEntries.length} images`;
        setAttachmentFeedbackState({
          ...currentFeedback,
          message: updatedMessage,
          addedIds: remainingEntries.map((entry) => entry.id),
        });
      }
    }
    if (removed) {
      setAttachmentStatusMessage(
        `Removed ${removed.upload.name} (${next.length} of ${VIBE_MAX_ITEM_ATTACHMENTS} attached)`,
      );
    }
  }

  async function addNewItemFiles(
    files: ReadonlyArray<File>,
    source: "paste" | "drop" | "pick" = "pick",
  ) {
    if (files.length === 0 || creatingRef.current) return;
    const generation = draftAttachmentGenerationRef.current;
    const initialRemaining = Math.max(
      0,
      VIBE_MAX_ITEM_ATTACHMENTS - newAttachmentsRef.current.length,
    );
    if (initialRemaining === 0) {
      setCreateError(`At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per item.`);
      return;
    }
    let uploads: ReadonlyArray<UploadChatImageAttachment>;
    let rejectedReason: string | null;
    try {
      const result = await readImageFilesToUploads(files, initialRemaining, { environmentId });
      uploads = result.uploads;
      rejectedReason = result.rejectedReason;
    } catch (error) {
      if (draftAttachmentGenerationRef.current === generation) {
        setCreateError(error instanceof Error ? error.message : "Could not read image file.");
      }
      return;
    }
    if (draftAttachmentGenerationRef.current !== generation || creatingRef.current) return;
    const current = newAttachmentsRef.current;
    const available = Math.max(0, VIBE_MAX_ITEM_ATTACHMENTS - current.length);
    const acceptedUploads = uploads.slice(0, available);
    const overflowed = uploads.length > available;
    if (acceptedUploads.length > 0) {
      const staged = acceptedUploads.map((upload) => ({
        id: `draft-attachment-${(nextDraftAttachmentIdRef.current += 1)}`,
        upload,
      }));
      const next = [...current, ...staged];
      newAttachmentsRef.current = next;
      setNewAttachments(next);
      const verb = source === "paste" ? "Pasted" : "Attached";
      const summary =
        acceptedUploads.length === 1
          ? `${verb} ${acceptedUploads[0]!.name}`
          : `${verb} ${acceptedUploads.length} images`;
      announceAttachmentFeedback(
        verb,
        summary,
        `${summary} (${next.length} of ${VIBE_MAX_ITEM_ATTACHMENTS} attached)`,
        staged.map((entry) => entry.id),
      );
    }
    if (rejectedReason) {
      setCreateError(rejectedReason);
    } else if (overflowed) {
      setCreateError(`At most ${VIBE_MAX_ITEM_ATTACHMENTS} attachments per item.`);
    } else if (acceptedUploads.length > 0) {
      setCreateError(null);
    }
  }

  function handleCreateDialogPaste(event: ReactClipboardEvent<HTMLElement>) {
    if (event.defaultPrevented) return;
    const files = extractTransferImages(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    if (creatingRef.current) return;
    void addNewItemFiles(files, "paste");
  }

  function handleCreateDialogDrop(event: ReactDragEvent<HTMLElement>) {
    if (event.defaultPrevented) return;
    const files = readClipboardFiles(event.dataTransfer);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    if (creatingRef.current) return;
    void addNewItemFiles(files, "drop");
  }

  async function changeRetention(itemId: VibeItemId, keep: boolean, deletedCheckoutId?: string) {
    if (savingRetention) return;
    setSavingRetention(true);
    setConfirmDiscardWorktree(null);
    try {
      const result = await saveRetention({
        environmentId,
        input: { projectId, itemId, keep, ...(deletedCheckoutId ? { deletedCheckoutId } : {}) },
      });
      if (result._tag === "Failure") {
        toastManager.add({
          type: "error",
          title: "Could not change worktree retention",
          description: "Refresh the board and try again.",
        });
      }
      if (cleanupDialogOpen) await inspectStorage();
    } finally {
      setSavingRetention(false);
    }
  }

  async function resetRetentionDefault() {
    setSavingRetention(true);
    try {
      const result = await updateBoard({
        environmentId,
        input: { projectId, keepWorktreeDefault: null },
      });
      if (result._tag === "Failure") setCreateError("Could not reset the project default.");
      else setKeepChoice(undefined);
    } finally {
      setSavingRetention(false);
    }
  }

  async function handleAutoIntake() {
    const trimmed = autoPrompt.trim();
    const editingRun = editingFailedIntakeRun;
    if (
      (trimmed.length === 0 &&
        newAttachments.length === 0 &&
        (editingRun === null || keptFailedAttachments.length === 0)) ||
      creatingRef.current
    ) {
      return;
    }
    const route = autoIntakeRoute(environmentSettings, envProviders, effectiveAutoIntakeSelection);
    if (!route) {
      setCreateError(unavailableIntakeMessage);
      return;
    }
    draftAttachmentGenerationRef.current += 1;
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    try {
      if (editingRun !== null) {
        const result = await retryAutoIntake({
          environmentId,
          input: {
            projectId,
            intakeId: editingRun.intakeId,
            ...keepInput,
            prompt: trimmed,
            keepAttachmentIds: keptFailedAttachments.map((attachment) => attachment.id),
            modelSelection: route,
            ...(newAttachments.length > 0
              ? { attachments: newAttachments.map((entry) => entry.upload) }
              : {}),
          },
        });
        if (result._tag === "Failure") {
          const err = squashAtomCommandFailure(result);
          setCreateError(err instanceof Error ? err.message : "Could not retry Auto intake.");
          return;
        }
        setEditingFailedIntakeRun(null);
        setKeptFailedAttachments([]);
        setAutoPrompt("");
        clearNewAttachments();
        setCreateOpen(false);
        const retryValue = result.value;
        if (retryValue.status === "reconciled") {
          const toastId = toastManager.add({
            type: "info",
            title: "Auto-route already finished",
            description: "Your earlier request already routed cleanly — no duplicate was created.",
            ...(retryValue.threadId
              ? {
                  actionProps: {
                    children: "Open chat",
                    onClick: () => {
                      toastManager.close(toastId);
                      void navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(
                          scopeThreadRef(environmentId, retryValue.threadId!),
                        ),
                      });
                    },
                  },
                }
              : {}),
          });
          return;
        }
        const triageThreadId = retryValue.threadId;
        const toastId = toastManager.add({
          type: "info",
          title: "Retrying Auto-route",
          description:
            "Triage agent is matching your request to active work or creating a tagged Vibe item.",
          ...(triageThreadId
            ? {
                actionProps: {
                  children: "Open chat",
                  onClick: () => {
                    toastManager.close(toastId);
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(scopeThreadRef(environmentId, triageThreadId)),
                    });
                  },
                },
              }
            : {}),
        });
        return;
      }

      const result = await autoIntake({
        environmentId,
        input: {
          projectId,
          ...keepInput,
          prompt: trimmed,
          modelSelection: route,
          ...(newAttachments.length > 0
            ? { attachments: newAttachments.map((entry) => entry.upload) }
            : {}),
        },
      });
      if (result._tag === "Failure") {
        const err = squashAtomCommandFailure(result);
        setCreateError(err instanceof Error ? err.message : "Could not start Auto intake.");
        return;
      }
      const triageThreadId = result.value.threadId;
      setAutoPrompt("");
      clearNewAttachments();
      setCreateOpen(false);
      const toastId = toastManager.add({
        type: "info",
        title: "Auto-routing request",
        description:
          "Triage agent is matching your request to active work or creating a tagged Vibe item.",
        actionProps: {
          children: "Open chat",
          onClick: () => {
            toastManager.close(toastId);
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(scopeThreadRef(environmentId, triageThreadId)),
            });
          },
        },
      });
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  const hasLiveBoardClock = useMemo(
    () => (snapshot?.items ?? []).some((item) => vibeCardShowsMovingTime(item)),
    [snapshot?.items],
  );
  useEffect(() => {
    if (!hasLiveBoardClock) return;
    setScheduleClockMs(Date.now());
    const timer = window.setInterval(
      () => startTransition(() => setScheduleClockMs(Date.now())),
      30_000,
    );
    return () => window.clearInterval(timer);
  }, [hasLiveBoardClock]);

  const scheduledQueuedCount = useMemo(
    () => columns.queued.filter((entry) => isVibeItemHeldBySchedule(entry, scheduleClockMs)).length,
    [columns.queued, scheduleClockMs],
  );

  async function handleCreateItem() {
    const trimmed = newTitle.trim();
    if (!trimmed || creatingRef.current) return;
    let resolvedSchedule: VibeItem["schedule"] | undefined;
    if (newScheduleDraft.mode !== "none") {
      const converted = draftToVibeSchedule(newScheduleDraft, new Date().toISOString());
      if (!converted.ok) {
        setCreateError(converted.error);
        return;
      }
      resolvedSchedule = converted.schedule;
    }
    draftAttachmentGenerationRef.current += 1;
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);
    try {
      const result = await createItem({
        environmentId,
        input: {
          projectId,
          ...keepInput,
          title: trimmed,
          description: newDescription,
          ...(newItemType !== null ? { itemType: newItemType } : {}),
          ...(newPriority !== null ? { priority: newPriority } : {}),
          ...(newFastMode !== "inherit" ? { fastMode: vibeFastModeOverrideOf(newFastMode) } : {}),
          ...(newPriorityAllocation ? { priorityResourceAllocation: true } : {}),
          ...(newSkipReview ? { skipReview: true } : {}),
          ...(newTags.length > 0 ? { tags: [...newTags] } : {}),
          ...(newRequiredResources.length > 0
            ? { requiredResources: [...newRequiredResources] }
            : {}),
          ...(newAttachments.length > 0
            ? { attachments: newAttachments.map((entry) => entry.upload) }
            : {}),
          ...(resolvedSchedule != null ? { schedule: resolvedSchedule } : {}),
        },
      });
      if (result._tag === "Failure") {
        setCreateError("Could not create item.");
        return;
      }
      setNewTitle("");
      setNewDescription("");
      setNewItemType(null);
      setNewPriority(null);
      setNewFastMode("inherit");
      setNewPriorityAllocation(false);
      setNewSkipReview(false);
      setNewTags([]);
      setNewRequiredResources([]);
      setNewScheduleOpen(false);
      setNewScheduleDraft(createDefaultVibeScheduleDraft(Date.now()));
      clearNewAttachments();
      setCreateOpen(false);
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  // Merges parked behind the hold run no agent and give their slots back,
  // matching the server's pickup and its board summary counts.
  const activeAgents = useMemo(
    () => countActiveVibeAgentsFromItems(snapshot?.items ?? [], blocker?.itemId ?? null),
    [blocker?.itemId, snapshot?.items],
  );
  const effectiveCapacity = useMemo(
    () => (snapshot?.usesWorktrees ? Math.max(1, board?.maxConcurrentAgents ?? 1) : 1),
    [board?.maxConcurrentAgents, snapshot?.usesWorktrees],
  );
  const slotsFull = activeAgents >= effectiveCapacity;
  // Slots cover the whole board, while the lane's own counts follow its filters.
  const inProgressDescription = describeVibeWorkingCount({
    ...inProgressCounts,
    slotsInUse: activeAgents,
    slotLimit: effectiveCapacity,
  });
  // A stopped item counts its own slot. Starting it again reuses that slot, so the server
  // leaves it out of the count, and so must anything that offers to start that item.
  const slotsFullFor = (item: VibeItem) =>
    slotsFull &&
    countActiveVibeAgentsFromItems(
      (snapshot?.items ?? []).filter((entry) => entry.itemId !== item.itemId),
      blocker?.itemId ?? null,
    ) >= effectiveCapacity;
  const capacityLabel = `${activeAgents}/${effectiveCapacity}`;
  const addSlotOffer = useSameWhileEqual(
    useMemo(
      () =>
        vibeAddSlotOffer({
          usesWorktrees: snapshot?.usesWorktrees === true,
          maxConcurrentAgents: effectiveCapacity,
          activeAgents,
        }),
      [activeAgents, effectiveCapacity, snapshot?.usesWorktrees],
    ),
  );
  const swappableActiveItems = useSameWhileEqual(
    useMemo<ReadonlyArray<SwappableActiveOption>>(
      () =>
        (snapshot?.items ?? [])
          .filter(isVibeItemSwappable)
          .map((item) => ({ itemId: item.itemId, title: item.title, status: item.status })),
      [snapshot?.items],
    ),
  );
  useEffect(() => {
    if (!pendingSwapItem) return;
    const latest = snapshot?.items.find((item) => item.itemId === pendingSwapItem.itemId);
    if (!latest || latest.status !== "queued" || !slotsFull || swappableActiveItems.length === 0) {
      setPendingSwapItem(null);
    }
  }, [pendingSwapItem, slotsFull, snapshot?.items, swappableActiveItems.length]);
  const activeDeployCount = useMemo(
    () =>
      snapshot?.activeDeployCount ?? snapshot?.recentReleases.filter(isActiveDeploy).length ?? 0,
    [snapshot?.activeDeployCount, snapshot?.recentReleases],
  );
  const pausedDeployCount = useMemo(
    () =>
      snapshot?.recentReleases.filter(
        (entry) => entry.deployStatus === "running" && entry.deployPaused != null,
      ).length ?? 0,
    [snapshot?.recentReleases],
  );
  const primaryActiveDeployRelease = useMemo(
    () =>
      snapshot?.recentReleases.find(
        (entry) =>
          entry.deployStatus === "running" &&
          entry.deployPaused == null &&
          Boolean(entry.deployEstimatedCompletionAt),
      ) ??
      snapshot?.recentReleases.find(
        (entry) => entry.deployStatus === "running" && entry.deployPaused == null,
      ) ??
      null,
    [snapshot?.recentReleases],
  );
  const manualDeployBanner = useMemo(
    () =>
      snapshot
        ? resolveVibeManualDeployBannerState({
            board: snapshot.board,
            recentReleases: snapshot.recentReleases ?? [],
            usesWorktrees: snapshot.usesWorktrees,
            deployWorkspaceRoot: snapshot.deployWorkspaceRoot,
            workspaceRoot: snapshot.workspaceRoot,
            repositoryRoot: snapshot.repositoryRoot,
            baseBranch: snapshot.baseBranch,
          })
        : null,
    [snapshot],
  );
  const manualDeployLabel = manualDeployBanner
    ? formatVibeReleaseDeployLabel(manualDeployBanner.latestRelease)
    : null;
  const repairedDeployBanner = useMemo(
    () =>
      snapshot
        ? resolveVibeRepairedDeployBannerState({
            board: snapshot.board,
            recentReleases: snapshot.recentReleases ?? [],
            usesWorktrees: snapshot.usesWorktrees,
            deployWorkspaceRoot: snapshot.deployWorkspaceRoot,
            workspaceRoot: snapshot.workspaceRoot,
            repositoryRoot: snapshot.repositoryRoot,
            baseBranch: snapshot.baseBranch,
          })
        : null,
    [snapshot],
  );
  const repairedDeployLabel = repairedDeployBanner
    ? formatVibeReleaseDeployLabel(repairedDeployBanner.targetRelease)
    : null;
  const clearOptimisticQueuedDeploy = useCallback((releaseId: VibeReleaseId) => {
    const timer = optimisticQueuedTimersRef.current.get(releaseId);
    if (timer !== undefined) {
      clearTimeout(timer);
      optimisticQueuedTimersRef.current.delete(releaseId);
    }
    if (optimisticQueuedDeployIdsRef.current.delete(releaseId)) {
      setOptimisticQueuedDeployIds(new Set(optimisticQueuedDeployIdsRef.current));
    }
  }, []);
  const latchOptimisticQueuedDeploy = useCallback(
    (releaseId: VibeReleaseId) => {
      const existingTimer = optimisticQueuedTimersRef.current.get(releaseId);
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
      }
      optimisticQueuedDeployIdsRef.current.add(releaseId);
      setOptimisticQueuedDeployIds(new Set(optimisticQueuedDeployIdsRef.current));
      const timer = setTimeout(() => {
        clearOptimisticQueuedDeploy(releaseId);
      }, 20_000);
      optimisticQueuedTimersRef.current.set(releaseId, timer);
    },
    [clearOptimisticQueuedDeploy],
  );
  useEffect(() => {
    return () => {
      for (const timer of optimisticQueuedTimersRef.current.values()) {
        clearTimeout(timer);
      }
      optimisticQueuedTimersRef.current.clear();
    };
  }, []);
  useEffect(() => {
    for (const timer of optimisticQueuedTimersRef.current.values()) {
      clearTimeout(timer);
    }
    optimisticQueuedTimersRef.current.clear();
    if (optimisticQueuedDeployIdsRef.current.size > 0) {
      optimisticQueuedDeployIdsRef.current.clear();
      setOptimisticQueuedDeployIds(new Set());
    }
  }, [projectId]);
  useEffect(() => {
    if (optimisticQueuedDeployIdsRef.current.size === 0) return;
    const releasesById = new Map(
      (snapshot?.recentReleases ?? []).map((entry) => [entry.releaseId, entry] as const),
    );
    let changed = false;
    for (const releaseId of Array.from(optimisticQueuedDeployIdsRef.current)) {
      const entry = releasesById.get(releaseId);
      if (
        !entry ||
        isActiveDeploy(entry) ||
        entry.deployStatus === "succeeded" ||
        entry.supersededByDeploy ||
        entry.blockedByNewerDeploy
      ) {
        const timer = optimisticQueuedTimersRef.current.get(releaseId);
        if (timer !== undefined) {
          clearTimeout(timer);
          optimisticQueuedTimersRef.current.delete(releaseId);
        }
        optimisticQueuedDeployIdsRef.current.delete(releaseId);
        changed = true;
      }
    }
    if (changed) {
      setOptimisticQueuedDeployIds(new Set(optimisticQueuedDeployIdsRef.current));
    }
  }, [snapshot?.recentReleases]);
  const manualDeployBannerStatus = useMemo(() => {
    if (manualDeployBanner === null) return null;
    if (manualDeployBanner.status === "running") {
      return manualDeployBanner.latestRelease.deployPaused != null
        ? ("paused" as const)
        : ("running" as const);
    }
    if (manualDeployBanner.status === "queued") return "queued" as const;
    if (manualDeployingReleaseId === manualDeployBanner.latestRelease.releaseId) {
      return "pending" as const;
    }
    if (optimisticQueuedDeployIds.has(manualDeployBanner.latestRelease.releaseId)) {
      return "queued" as const;
    }
    return "ready" as const;
  }, [manualDeployBanner, manualDeployingReleaseId, optimisticQueuedDeployIds]);
  const manualDeployBusy =
    manualDeployBannerStatus === "pending" ||
    manualDeployBannerStatus === "queued" ||
    manualDeployBannerStatus === "running";
  const recentReleases = snapshot?.recentReleases ?? NO_RELEASES;
  const releasesByItem = useReleasesByItem(recentReleases, snapshot?.items ?? NO_ITEMS);
  const failedDeployCount =
    snapshot?.failedDeployCount ?? recentReleases.filter(hasUnacknowledgedDeployFailure).length;
  const deployMode: VibeDeployMode = board?.deployMode ?? "manual";
  const uncertifiedCount = useMemo(
    () =>
      recentReleases.filter(
        (entry) =>
          entry.status === "shipped" &&
          entry.deployStatus !== "succeeded" &&
          !entry.deployAbandonedAt,
      ).length,
    [recentReleases],
  );
  const displayStatus = useMemo(
    () =>
      resolveVibeBoardDisplayStatus({
        boardStatus: board?.status ?? null,
        activeAgents,
        counts: countVibeWorkingItems(snapshot?.items ?? []),
        activeDeployCount,
        pausedDeployCount,
        isHeld: Boolean(blocker?.deployRecovery) || failedDeployCount > 0,
        deployMode,
        failedDeployCount,
        uncertifiedCount,
      }),
    [
      activeAgents,
      snapshot?.items,
      activeDeployCount,
      pausedDeployCount,
      blocker?.deployRecovery,
      board?.status,
      deployMode,
      failedDeployCount,
      uncertifiedCount,
    ],
  );
  const isSchedulerEnabled = displayStatus.isSchedulerEnabled;
  const autoDequeue = board?.autoDequeue !== false;
  const autoDequeueResumeLabel = useAutoDequeueResumeLabel(
    autoDequeue ? null : board?.autoDequeueResumesAt,
  );
  const deployConfigured = hasVibeDeployConfig({
    deployWorkflowFiles: board?.deployWorkflowFiles,
    deployPrompt: board?.deployPrompt,
  });
  const deployWorkspaceMismatch = Boolean(
    deployModelRoot &&
    snapshot?.repositoryRoot &&
    !sameVibeWorkspacePath(deployModelRoot, snapshot.repositoryRoot),
  );
  const canAutoDeploy = snapshot?.usesWorktrees === true && !deployWorkspaceMismatch;
  const autoDeployInactive = deployMode === "auto" && !canAutoDeploy;
  const deployToggleDisabled = updatingDeployMode || (deployMode === "manual" && !canAutoDeploy);
  const deployModeTooltip = autoDeployInactive
    ? "Auto-deploy is inactive because the deployment directory differs from the Merge repository. Click to switch to Manual deploy."
    : !canAutoDeploy
      ? "Auto-deploy takes effect when the deployment directory matches the Merge repository."
      : deployMode === "auto"
        ? deployConfigured
          ? "Auto-deploy is on: completed merges automatically launch the Deploy Agent. Click for manual deploy."
          : "Auto-deploy is on: completed merges automatically launch the Deploy Agent once deploy instructions are configured in Merge → Deploy. Click for manual deploy."
        : deployConfigured
          ? "Manual deploy: completed merges wait until you click Deploy. Click to enable auto-deploy."
          : "Manual deploy: completed merges wait until you deploy them on demand. Configure deploy instructions in Merge → Deploy or click to enable auto-deploy.";
  const blockerKind = blocker ? vibeBlockerKind(blocker) : null;
  const isPriorityMergeBlocker = blockerKind === "merge";
  const canDropDraggedQueuedToInProgress =
    Boolean(
      draggingQueuedItem &&
      draggingItem &&
      !heldByBlocker(draggingItem) &&
      !vibeItemHoldVetoed(draggingItem) &&
      !isVibeItemWaiting(draggingItem),
    ) &&
    (!slotsFull || swappableActiveItems.length > 0);
  const inProgressDropHint = !slotsFull
    ? "Drop here to start now"
    : swappableActiveItems.length === 1
      ? `Drop here to swap with "${swappableActiveItems[0]!.title}"`
      : "Drop here to swap with an active item";

  const collisionDetection = useCallback<CollisionDetection>(
    (args) =>
      resolveVibeBoardCollision(args, {
        queuedItemIds: queuedItemIdSet,
        canDropToInProgress: canDropDraggedQueuedToInProgress,
        fallbackKind: draggingQueuedItem
          ? "queued"
          : draggingActiveItem
            ? "active"
            : draggingAcceptableItem
              ? "needs-you"
              : null,
      }),
    [
      canDropDraggedQueuedToInProgress,
      draggingAcceptableItem,
      draggingActiveItem,
      draggingQueuedItem,
      queuedItemIdSet,
    ],
  );

  const markItemPending = useCallback((itemId: VibeItemId, pending: boolean) => {
    if (pending) pendingItemIdsRef.current.add(itemId);
    else pendingItemIdsRef.current.delete(itemId);
    setPendingItemIds((current) => {
      if (pending ? current.has(itemId) : !current.has(itemId)) return current;
      const next = new Set(current);
      if (pending) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }, []);

  const handleEnableAutoDequeue = useCallback(() => {
    void updateBoard({
      environmentId,
      input: { projectId, autoDequeue: true },
    });
  }, [environmentId, projectId, updateBoard]);

  const handleToggleDeployMode = useCallback(async () => {
    if (updatingDeployMode) return;
    const nextMode: VibeDeployMode = deployMode === "auto" ? "manual" : "auto";
    if (nextMode === "auto" && !canAutoDeploy) return;
    await boardActionGuard.run("toggle-deploy-mode", async () => {
      setUpdatingDeployMode(true);
      try {
        const result = await updateBoard({
          environmentId,
          input: {
            projectId,
            deployMode: nextMode,
            ...(deployModelRoot ? { expectedWorkspaceRoot: deployModelRoot } : {}),
          },
        });
        if (result?._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not update deploy mode",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
        }
      } finally {
        setUpdatingDeployMode(false);
      }
    });
  }, [
    boardActionGuard,
    canAutoDeploy,
    deployMode,
    deployModelRoot,
    environmentId,
    projectId,
    updateBoard,
    updatingDeployMode,
  ]);

  async function handleReorderQueuedItem(activeId: VibeItemId, beforeItemId: VibeItemId | null) {
    const currentDisplayedIds = columns.queued.map((item) => item.itemId);
    const nextIds = reorderQueuedIds(currentDisplayedIds, activeId, beforeItemId);
    if (nextIds === null) return;

    const generation = ++optimisticQueueGenRef.current;
    setOptimisticQueueOrder((current) => ({
      orderedIds: nextIds,
      generation,
      inFlight: (current?.inFlight ?? 0) + 1,
      settledItem: null,
    }));

    const result = await moveItem({
      environmentId,
      input: {
        itemId: activeId,
        beforeItemId,
      },
    });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      setOptimisticQueueOrder((current) => {
        if (!current) return null;
        if (current.generation === generation) return null;
        return { ...current, inFlight: Math.max(0, current.inFlight - 1) };
      });
      toastManager.add({
        type: "error",
        title: "Could not reorder queue item",
        description: failure instanceof Error ? failure.message : String(failure),
      });
      return;
    }

    const updatedItem = result.value;
    setOptimisticQueueOrder((current) => {
      if (!current) return null;
      const nextInFlight = Math.max(0, current.inFlight - 1);
      if (current.generation !== generation) {
        return { ...current, inFlight: nextInFlight };
      }
      return {
        ...current,
        inFlight: nextInFlight,
        settledItem: { itemId: updatedItem.itemId, updatedAt: updatedItem.updatedAt },
      };
    });
  }

  async function handleRetryItem(item: VibeItem) {
    if (pendingItemIds.has(item.itemId) || pendingItemIdsRef.current.has(item.itemId)) return;
    markItemPending(item.itemId, true);
    try {
      const result = await retryItem({
        environmentId,
        input: { itemId: item.itemId },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: `Could not retry "${item.title}"`,
          description: failure instanceof Error ? failure.message : String(failure),
        });
      } else if (item.computerWait) {
        announceVibeComputerCheck(item);
      }
    } finally {
      markItemPending(item.itemId, false);
    }
  }

  async function handleClearMergeWait(item: VibeItem) {
    if (pendingItemIds.has(item.itemId) || pendingItemIdsRef.current.has(item.itemId)) return;
    markItemPending(item.itemId, true);
    try {
      const result = await clearMergeWait({
        environmentId,
        input: { itemId: item.itemId },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: `Could not end the wait of "${item.title}"`,
          description: failure instanceof Error ? failure.message : String(failure),
        });
        return;
      }
      toastManager.add({
        type: "success",
        title: `Ended the wait of "${item.title}"`,
        description: describeVibeEndedWait(item),
      });
    } finally {
      markItemPending(item.itemId, false);
    }
  }

  async function handleLiftMergeAfter(item: VibeItem) {
    if (pendingItemIdsRef.current.has(item.itemId)) return;
    markItemPending(item.itemId, true);
    try {
      const result = await liftMergeAfter({ environmentId, input: { itemId: item.itemId } });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: `Could not lift the hold on "${item.title}"`,
          description: failure instanceof Error ? failure.message : String(failure),
        });
      }
    } finally {
      markItemPending(item.itemId, false);
    }
  }

  async function handleUndoContainedIn(item: VibeItem) {
    if (pendingItemIdsRef.current.has(item.itemId)) return;
    markItemPending(item.itemId, true);
    try {
      const result = await setContainedIn({
        environmentId,
        input: { itemId: item.itemId, containedInItemId: null },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: `Could not undo the mark on "${item.title}"`,
          description: failure instanceof Error ? failure.message : String(failure),
        });
      }
    } finally {
      markItemPending(item.itemId, false);
    }
  }

  async function handleClearMergeGroup(item: VibeItem) {
    if (pendingItemIdsRef.current.has(item.itemId)) return;
    markItemPending(item.itemId, true);
    try {
      const result = await clearMergeGroup({ environmentId, input: { itemId: item.itemId } });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: `Could not undo the merge group of "${item.title}"`,
          description: failure instanceof Error ? failure.message : String(failure),
        });
      }
    } finally {
      markItemPending(item.itemId, false);
    }
  }

  function openMergeDialog(
    kind: "merge-after" | "contained-in" | "merge-group",
    itemId: VibeItemId,
    trigger: HTMLElement | null = null,
  ) {
    ticketDialogTriggerRef.current = trigger;
    setMergeDialog({ kind, itemId });
  }

  function openMergeAnyway(held: VibeMergeHeldItem, trigger: HTMLElement | null = null) {
    ticketDialogTriggerRef.current = trigger;
    setMergeAnywayHeld(held);
  }

  function openSwitchModel(item: VibeItem, trigger: HTMLElement) {
    if (!isVibeUsagePaused(item)) return;
    ticketDialogTriggerRef.current = trigger;
    setSwitchModelItem(item);
  }

  /** Where the focus goes after a dialog about one ticket: what opened it, or the ticket's card. */
  const ticketDialogFocus = (itemId: VibeItemId) => () =>
    ticketDialogTriggerRef.current?.isConnected
      ? ticketDialogTriggerRef.current
      : document.getElementById(vibeItemCardFocusId(itemId));

  async function handleStopActiveItem(item: VibeItem, beforeItemId: VibeItemId | null = null) {
    if (pendingItemIds.has(item.itemId) || pendingItemIdsRef.current.has(item.itemId)) return;
    const shouldPauseAuto = autoDequeue;
    markItemPending(item.itemId, true);
    try {
      const result = await moveItem({
        environmentId,
        input: {
          itemId: item.itemId,
          beforeItemId,
          ...(shouldPauseAuto ? { pauseAutoDequeue: true } : {}),
        },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: `Could not stop "${item.title}"`,
          description: failure instanceof Error ? failure.message : String(failure),
        });
        return;
      }
      if (shouldPauseAuto) {
        const toastId = toastManager.add({
          type: "info",
          title: `Stopped "${item.title}"`,
          description:
            "Returned to queue. Switched dequeue to Manual so Auto won't start another item.",
          actionProps: {
            children: "Re-enable Auto",
            onClick: () => {
              toastManager.close(toastId);
              handleEnableAutoDequeue();
            },
          },
        });
      } else {
        toastManager.add({
          type: "success",
          title: `Stopped "${item.title}"`,
          description: "Returned to queue.",
        });
      }
    } finally {
      markItemPending(item.itemId, false);
    }
  }

  function handleDragStart(event: DragStartEvent) {
    setDraggingItemId(event.active.id as VibeItemId);
  }

  function handleBoardDragEnd(event: DragEndEvent) {
    setDraggingItemId(null);
    const { active, over } = event;
    if (!over) return;
    const activeId = active.id as VibeItemId;
    const overId = String(over.id);

    const activeItem = snapshot?.items.find((item) => item.itemId === activeId);
    if (!activeItem || vibeItemAwaitsReviewerEditDecision(activeItem)) return;

    // Dropping an eligible in-progress, in-review, or needs-you card onto Done prompts confirmation.
    if (overId === DONE_DROPPABLE_ID && canAcceptBoardItem(activeItem)) {
      setPendingDoneDropItem(activeItem);
      return;
    }

    // Moving an active item (in-progress, waiting-resource, waiting-merge, or in-review) back to the Queue
    if (
      activeItem.status === "working" ||
      activeItem.status === "reviewing" ||
      activeItem.status === "waiting-resource" ||
      activeItem.status === "waiting-merge"
    ) {
      if (overId === QUEUE_DROPPABLE_ID) {
        void handleStopActiveItem(activeItem, null);
        return;
      }
      const targetQueued = columns.queued.find((item) => item.itemId === overId);
      if (targetQueued) {
        void handleStopActiveItem(activeItem, targetQueued.itemId);
      }
      return;
    }

    // Dragging a queued item directly into In progress starts or swaps it immediately
    if (activeItem.status === "queued" && overId === IN_PROGRESS_DROPPABLE_ID) {
      if (heldByBlocker(activeItem) || isVibeContained(activeItem)) return;
      if (slotsFull) {
        if (swappableActiveItems.length === 1) {
          void handleStartQueuedItem(activeItem, swappableActiveItems[0]);
        } else if (swappableActiveItems.length > 1) {
          setPendingSwapItem(activeItem);
        }
        return;
      }
      void handleStartQueuedItem(activeItem);
      return;
    }

    // Reordering inside the Queue
    if (activeItem.status !== "queued" || activeId === overId) return;
    // A search can start while a card is held. The order on screen is then not the queue's.
    if (isQueueReorderLocked(active.data.current) || isQueueReorderLocked(over.data.current)) {
      return;
    }
    const oldIndex = columns.queued.findIndex((item) => item.itemId === activeId);
    if (oldIndex === -1) return;
    if (overId === QUEUE_DROPPABLE_ID) {
      if (oldIndex === columns.queued.length - 1) return;
      void handleReorderQueuedItem(activeId, null);
      return;
    }
    const newIndex = columns.queued.findIndex((item) => item.itemId === overId);
    if (newIndex === -1 || newIndex === oldIndex) return;
    const remaining = columns.queued.filter((item) => item.itemId !== activeId);
    const beforeItem = remaining[newIndex] ?? null;
    void handleReorderQueuedItem(activeId, beforeItem ? beforeItem.itemId : null);
  }
  const unconfirmedInterruptThreads = useMemo(() => {
    const threadIds = snapshot?.unconfirmedInterruptThreadIds ?? [];
    if (threadIds.length === 0) return [];
    const items = snapshot?.items ?? [];
    const reviews = snapshot?.reviews ?? [];
    return threadIds.map((threadId) => {
      const workerItem = items.find((item) => item.workerThreadId === threadId);
      if (workerItem) return { threadId, title: workerItem.title, roleSuffix: "(Builder)" };
      const advisorItem = items.find((item) => item.advisorThreadId === threadId);
      if (advisorItem) return { threadId, title: advisorItem.title, roleSuffix: "(Advisor)" };
      const review = reviews.find((entry) => entry.reviewerThreadId === threadId);
      if (review) {
        const reviewItem = items.find((item) => item.itemId === review.itemId);
        return reviewItem
          ? { threadId, title: reviewItem.title, roleSuffix: "(Reviewer)" }
          : { threadId, title: "Reviewer chat", roleSuffix: null };
      }
      return { threadId, title: `Chat ${threadId.slice(0, 12)}`, roleSuffix: null };
    });
  }, [snapshot?.items, snapshot?.reviews, snapshot?.unconfirmedInterruptThreadIds]);
  const handleClearInterruptHold = async () => {
    if (clearingInterruptHold) return;
    setClearingInterruptHold(true);
    try {
      const result = await clearInterruptHold({
        environmentId,
        input: { projectId },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not release interrupt hold",
          description: failure instanceof Error ? failure.message : String(failure),
        });
      } else {
        toastManager.add({
          type: "success",
          title: "Interrupt hold released",
          description: "The queue can now continue with prioritized work.",
        });
      }
    } finally {
      setClearingInterruptHold(false);
    }
  };
  const queueHoldTitle =
    blocker && blockerKind
      ? `Priority ${VIBE_BLOCKER_LABEL[blockerKind].toLowerCase()} · ${blocker.title}`
      : "Queue held while chats stop";
  // The blocker goes on beside chats that are still stopping, so with a blocker they are only
  // mentioned when the owner has to confirm that they stopped, or when the server is an older one
  // that holds the blocker for all of them.
  const queueHoldMessage = [
    blocker
      ? describeVibeBoardHold({
          blocker,
          boardStatus: board?.status,
          blockerWait: snapshot?.blockerWait,
          blockerInterrupts,
          items: snapshot?.items ?? [],
        })
      : null,
    blocker && !interruptStopUnconfirmed && blockerInterrupts !== undefined
      ? null
      : acceptHoldMessage,
  ]
    .filter((sentence) => sentence !== null)
    .join(" ");
  const namedHoldMessage =
    acceptHoldMessage ??
    (blocker
      ? formatVibePriorityBlockerRefusal({
          itemId: blocker.itemId,
          title: blocker.title,
          isDeployRecovery: blocker.deployRecovery != null,
          isCapacityHold: blocker.deployRecovery?.capacityHold === true,
          isActive: vibeItemHoldsAgentSlot(blocker.status),
        })
      : queueHoldMessage);
  const handleStartQueuedItem = async (
    item: VibeItem,
    replaceItem?: Pick<SwappableActiveOption, "itemId" | "title">,
    addSlotFrom?: number,
  ) => {
    if (
      heldByBlocker(item) ||
      pendingItemIds.has(item.itemId) ||
      pendingItemIdsRef.current.has(item.itemId)
    ) {
      return;
    }
    markItemPending(item.itemId, true);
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
        toastManager.add({
          type: "error",
          title: `Could not start "${item.title}"`,
          description: failure instanceof Error ? failure.message : String(failure),
        });
      } else {
        setPendingSwapItem((current) => (current?.itemId === item.itemId ? null : current));
        toastManager.add({
          type: "success",
          title: `Starting "${item.title}"`,
          description: describeVibeStart(item, replaceItem, addSlotFrom),
        });
      }
    } finally {
      markItemPending(item.itemId, false);
    }
  };
  const foundStuckWaits = useMemo(
    () =>
      findVibeStuckWaits({
        items: snapshot?.items ?? [],
        boardStatus: board?.status,
        autoDequeue,
        blockerWait: snapshot?.blockerWait,
        nowMs: scheduleClockMs,
      }),
    [autoDequeue, board?.status, scheduleClockMs, snapshot?.blockerWait, snapshot?.items],
  );
  const stuckWaits = useSameEntriesWhileEqual<VibeItemId, VibeStuckCardWait>(
    new Map(
      [...foundStuckWaits].map(([itemId, stuck]) => {
        const target = snapshot?.items.find((item) => item.itemId === stuck.itemId);
        const startable =
          stuck.action === "start" &&
          target !== undefined &&
          !heldByBlocker(target) &&
          !slotsFullFor(target);
        return [itemId, { ...stuck, startable, pending: pendingItemIds.has(stuck.itemId) }];
      }),
    ),
  );
  /** Starts the ticket others are stuck on, or opens it when it cannot simply be started. */
  const handleUnblock: VibeUnblockHandler = (stuck, trigger) => {
    const target = snapshot?.items.find((item) => item.itemId === stuck.itemId);
    if (!target) return;
    if (stuck.startable) void handleStartQueuedItem(target);
    else openItem(target.itemId, trigger);
  };
  const handleSaveAutoDequeueTime = async (
    autoDequeueResumesAt: string | null,
  ): Promise<string | null> => {
    const result = await updateBoard({ environmentId, input: { projectId, autoDequeueResumesAt } });
    if (result._tag !== "Failure") return null;
    const failure = squashAtomCommandFailure(result);
    return failure instanceof Error && failure.message.trim().length > 0
      ? failure.message
      : "Could not save the time.";
  };
  const handleSteerItem = useCallback(
    async (
      item: VibeItem,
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
    [environmentId, steerItem],
  );
  const handleUpdateItemRoleModels = useCallback(
    async (
      itemId: VibeItemId,
      patch: Partial<VibeTicketRoleModelOverrides>,
    ): Promise<VibeItemRoleModelUpdateOutcome> => {
      const result = await updateItem({
        environmentId,
        input: { itemId, ...patch },
      });
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        return {
          ok: false,
          error:
            failure instanceof Error && failure.message.trim().length > 0
              ? failure.message
              : "Could not save role model overrides.",
        };
      }
      return { ok: true };
    },
    [environmentId, updateItem],
  );
  const boardRoleDefaults = useSameWhileEqual(
    board
      ? {
          builderModelSelection: board.modelSelection,
          reviewerModelSelection: board.reviewerModelSelection ?? null,
          advisorModelSelection: board.advisorModelSelection ?? null,
          releaseModelSelection: board.releaseModelSelection ?? null,
        }
      : null,
  );
  const cardTagStyles = useSameWhileEqual(board?.tagStyles);
  const itemRoleModelConfig = useMemo<VibeItemRoleModelConfig | undefined>(() => {
    if (!boardRoleDefaults) return undefined;
    return {
      environmentId,
      boardDefaults: boardRoleDefaults,
      projectDefaultSelection,
      instanceEntries,
      envProviders,
      environmentSettings,
      onUpdateRoleModels: handleUpdateItemRoleModels,
    };
  }, [
    boardRoleDefaults,
    envProviders,
    environmentId,
    environmentSettings,
    handleUpdateItemRoleModels,
    instanceEntries,
    projectDefaultSelection,
  ]);
  const latestCardActions = useLatestRef<VibeCardActions>({
    open: openItem,
    start: (item, replaceItem) => void handleStartQueuedItem(item, replaceItem),
    addSlotAndStart: (item, offer) => void handleStartQueuedItem(item, undefined, offer.from),
    chooseSwap: setPendingSwapItem,
    move: (itemId, to) => {
      const ids = columns.queued.map((item) => item.itemId);
      const index = ids.indexOf(itemId);
      if (index === -1) return;
      const before = { top: ids[0], up: ids[index - 1], down: ids[index + 2], bottom: null }[to];
      if (before === itemId || (to === "up" && index === 0)) return;
      void handleReorderQueuedItem(itemId, before ?? null);
    },
    steer: handleSteerItem,
    retry: (item) => void handleRetryItem(item),
    accept: setPendingDoneDropItem,
    bulkToggle: bulk.toggle,
    unblock: handleUnblock,
    endWait: (item) => void handleClearMergeWait(item),
    mergeHold: {
      edit: (itemId) => openMergeDialog("merge-after", itemId),
      lift: (item) => void handleLiftMergeAfter(item),
      editContainedIn: (itemId) => openMergeDialog("contained-in", itemId),
      undoContainedIn: (item) => void handleUndoContainedIn(item),
      mergeAnyway: (held) => openMergeAnyway(held),
    },
    mergeGroup: {
      edit: (itemId) => openMergeDialog("merge-group", itemId),
      undo: (item) => void handleClearMergeGroup(item),
    },
  });
  // One object until the computer's features change, so passing it to a card never makes the card redraw.
  const cardActions = useMemo<VibeCardActions>(
    () => ({
      open: (...args) => latestCardActions.current.open(...args),
      start: (...args) => latestCardActions.current.start(...args),
      addSlotAndStart: (...args) => latestCardActions.current.addSlotAndStart(...args),
      chooseSwap: (...args) => latestCardActions.current.chooseSwap(...args),
      move: (...args) => latestCardActions.current.move(...args),
      steer: (...args) => latestCardActions.current.steer(...args),
      retry: (...args) => latestCardActions.current.retry(...args),
      accept: (...args) => latestCardActions.current.accept(...args),
      bulkToggle: (...args) => latestCardActions.current.bulkToggle(...args),
      unblock: (...args) => latestCardActions.current.unblock(...args),
      endWait: (...args) => latestCardActions.current.endWait(...args),
      mergeHold: {
        edit: (...args) => latestCardActions.current.mergeHold.edit(...args),
        lift: (...args) => latestCardActions.current.mergeHold.lift(...args),
        editContainedIn: canMarkContained
          ? (...args) => latestCardActions.current.mergeHold.editContainedIn?.(...args)
          : undefined,
        undoContainedIn: (...args) => latestCardActions.current.mergeHold.undoContainedIn(...args),
        mergeAnyway: canMergeAnyway
          ? (...args) => latestCardActions.current.mergeHold.mergeAnyway?.(...args)
          : undefined,
      },
      mergeGroup: {
        edit: (...args) => latestCardActions.current.mergeGroup.edit(...args),
        undo: (...args) => latestCardActions.current.mergeGroup.undo(...args),
      },
    }),
    [canMarkContained, canMergeAnyway, latestCardActions],
  );
  // A provider or settings change reaches every card at once, so the long lists follow in the background.
  const listRoleModelConfig = useDeferredValue(itemRoleModelConfig);
  const queuedItemIds = useMemo(() => columns.queued.map((item) => item.itemId), [columns.queued]);
  const cardClock = (item: VibeItem) =>
    vibeCardShowsMovingTime(item) ? scheduleClockMs : undefined;
  /** What every card in a long list needs. Each value keeps its identity until it really changes. */
  const cardData = (item: VibeItem) => ({
    environmentId,
    item,
    reviews: reviewsByItem.get(item.itemId),
    latestNote: selectVibeCardNote(notesByItem.get(item.itemId)),
    recentReleases: releasesByItem.get(item.itemId) ?? NO_RELEASES,
    scheduleNowMs: cardClock(item),
    tagStyles: cardTagStyles,
    selected: selectedItemId === item.itemId,
    roleModelConfig: listRoleModelConfig,
    canHoldMerges,
    canGroupMerges,
  });
  // With worktrees nearly all finished tickets are in the archive, so a search has to look there too.
  const stagedAndShipped = useMemo(
    () => [...columns.done, ...columns.shippedArchive],
    [columns.done, columns.shippedArchive],
  );
  const laneSearch = (lane: string, searchItems: ReadonlyArray<VibeItem>): LaneSearchProps => ({
    boardKey: `${environmentId}:${projectId}`,
    lane,
    searchItems,
    tagStyles: cardTagStyles,
  });
  const snapshotSteering = snapshot?.steering ?? null;
  const boardSteeringActive = useBoardSteeringActive(environmentId, snapshotSteering);
  const boardSteering = useMemo(
    () => (snapshotSteering ? { ...snapshotSteering, active: boardSteeringActive } : null),
    [boardSteeringActive, snapshotSteering],
  );
  useEffect(() => {
    if (!boardSteeringActive) {
      setStoppingBoardSteer(false);
    }
  }, [boardSteeringActive]);
  const handleSteerBoard = useCallback(
    async (
      prompt: string,
      attachments?: ReadonlyArray<UploadChatImageAttachment>,
    ): Promise<VibeBoardSteerOutcome> => {
      const result = await steerBoard({
        environmentId,
        input: {
          projectId,
          prompt,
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
              : "Could not start board steering.",
        };
      }
      return { ok: true, steering: result.value.steering };
    },
    [environmentId, projectId, steerBoard],
  );
  const handleStopBoardSteer = useCallback(async () => {
    if (!boardSteering?.active || stoppingBoardSteer) return;
    setStoppingBoardSteer(true);
    const steeringThread = readThreadShell(scopeThreadRef(environmentId, boardSteering.threadId));
    const result = await interruptThreadTurn({
      environmentId,
      input: steeringThread
        ? buildThreadTurnInterruptInput(steeringThread)
        : { threadId: boardSteering.threadId },
    });
    if (result._tag === "Failure") {
      setStoppingBoardSteer(false);
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Could not stop board steering",
          description: failure instanceof Error ? failure.message : String(failure),
        });
      }
    }
  }, [boardSteering, environmentId, interruptThreadTurn, stoppingBoardSteer]);
  const activeAutoIntakes = useActiveAutoIntakes(environmentId, projectId);
  const [cancellingIntakeKeys, setCancellingIntakeKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const cancellingIntakeRef = useRef<Set<string>>(new Set());

  const failedAutoIntakeRuns = useMemo(
    () => selectFailedAutoIntakeRuns(snapshot?.autoIntakeRuns),
    [snapshot?.autoIntakeRuns],
  );
  const runningAutoIntakeRunsByThreadId = useMemo(() => {
    const map = new Map<ThreadId, VibeAutoIntakeRun>();
    for (const run of snapshot?.activeAutoIntakeRuns ?? []) {
      if (run.status === "running" && run.threadId !== null && !map.has(run.threadId)) {
        map.set(run.threadId, run);
      }
    }
    for (const run of snapshot?.activeAutoIntakeRuns ?? []) {
      if (run.status === "succeeded" && run.threadId !== null && !map.has(run.threadId)) {
        map.set(run.threadId, run);
      }
    }
    for (const run of snapshot?.cancelledAutoIntakeRuns ?? []) {
      if (run.threadId !== null && !map.has(run.threadId)) {
        map.set(run.threadId, run);
      }
    }
    return map;
  }, [snapshot?.activeAutoIntakeRuns, snapshot?.cancelledAutoIntakeRuns]);
  const queuedAutoIntakeRuns = useMemo(
    () => selectQueuedAutoIntakeRuns(snapshot?.activeAutoIntakeRuns),
    [snapshot?.activeAutoIntakeRuns],
  );
  const activeAutoIntakeCancelKey = (
    intake: ActiveAutoIntake,
    run: VibeAutoIntakeRun | null | undefined,
  ): string =>
    run ? `run:${run.intakeId}` : `thread:${intake.threadId}:${intake.activeTurnId ?? ""}`;
  const hasPendingAutoIntake = useMemo(() => {
    if (queuedAutoIntakeRuns.length > 0) return true;
    return activeAutoIntakes.some((intake) => {
      const matchingRun = runningAutoIntakeRunsByThreadId.get(intake.threadId) ?? null;
      if (matchingRun?.status === "cancelled") return false;
      const cancelKey = activeAutoIntakeCancelKey(intake, matchingRun);
      return !cancellingIntakeKeys.has(cancelKey);
    });
  }, [
    activeAutoIntakes,
    cancellingIntakeKeys,
    queuedAutoIntakeRuns.length,
    runningAutoIntakeRunsByThreadId,
  ]);
  const activeAutoIntakeCancelKeySetKey = useMemo(
    () =>
      activeAutoIntakes
        .map((intake) =>
          activeAutoIntakeCancelKey(
            intake,
            runningAutoIntakeRunsByThreadId.get(intake.threadId) ?? null,
          ),
        )
        .join("\0"),
    [activeAutoIntakes, runningAutoIntakeRunsByThreadId],
  );
  const [retryingIntakeIds, setRetryingIntakeIds] = useState<ReadonlySet<string>>(() => new Set());
  const retryingIntakeRef = useRef<Set<string>>(new Set());
  const [dismissingIntakeIds, setDismissingIntakeIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const dismissingIntakeRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    cancellingIntakeRef.current.clear();
    setCancellingIntakeKeys(new Set());
    retryingIntakeRef.current.clear();
    setRetryingIntakeIds(new Set());
    dismissingIntakeRef.current.clear();
    setDismissingIntakeIds(new Set());
    setEditingFailedIntakeRun(null);
    setKeptFailedAttachments([]);
  }, [environmentId, projectId]);

  useEffect(() => {
    const activeKeys =
      activeAutoIntakeCancelKeySetKey.length > 0
        ? new Set(activeAutoIntakeCancelKeySetKey.split("\0"))
        : new Set<string>();
    let changed = false;
    for (const key of cancellingIntakeRef.current) {
      if (!activeKeys.has(key)) {
        cancellingIntakeRef.current.delete(key);
        changed = true;
      }
    }
    if (changed) {
      setCancellingIntakeKeys(new Set(cancellingIntakeRef.current));
    }
  }, [activeAutoIntakeCancelKeySetKey]);

  const handleCancelAutoIntake = useCallback(
    async (intake: ActiveAutoIntake, run: VibeAutoIntakeRun | null | undefined) => {
      const cancelKey = activeAutoIntakeCancelKey(intake, run);
      if (cancellingIntakeRef.current.has(cancelKey)) return;
      cancellingIntakeRef.current.add(cancelKey);
      setCancellingIntakeKeys(new Set(cancellingIntakeRef.current));
      const thread = readThreadShell(scopeThreadRef(environmentId, intake.threadId));
      const result = await interruptThreadTurn({
        environmentId,
        input: thread ? buildThreadTurnInterruptInput(thread) : { threadId: intake.threadId },
      });
      if (result._tag === "Failure") {
        cancellingIntakeRef.current.delete(cancelKey);
        setCancellingIntakeKeys(new Set(cancellingIntakeRef.current));
        if (!isAtomCommandInterrupted(result)) {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not cancel Auto-route",
            description: failure instanceof Error ? failure.message : String(failure),
          });
        }
      }
    },
    [environmentId, interruptThreadTurn],
  );

  const handleRetryFailedAutoIntake = useCallback(
    async (run: VibeAutoIntakeRun) => {
      if (retryingIntakeRef.current.has(run.intakeId)) return;
      const original = run.modelSelection ?? effectiveAutoIntakeSelection;
      const route = autoIntakeRoute(
        environmentSettings,
        envProviders,
        original,
        rememberedAutoModel,
      );
      if (!route) {
        toastManager.add({
          type: "error",
          title: "Auto-route unavailable",
          description: unavailableIntakeMessage,
        });
        return;
      }
      retryingIntakeRef.current.add(run.intakeId);
      setRetryingIntakeIds(new Set(retryingIntakeRef.current));
      try {
        const result = await retryAutoIntake({
          environmentId,
          input: { projectId, intakeId: run.intakeId, modelSelection: route },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const failure = squashAtomCommandFailure(result);
            toastManager.add({
              type: "error",
              title: "Could not retry Auto-route",
              description: failure instanceof Error ? failure.message : String(failure),
            });
          }
          return;
        }
        const retryValue = result.value;
        if (retryValue.status === "reconciled") {
          const toastId = toastManager.add({
            type: "info",
            title: "Auto-route already finished",
            description: "Your earlier request already routed cleanly — no duplicate was created.",
            ...(retryValue.threadId
              ? {
                  actionProps: {
                    children: "Open chat",
                    onClick: () => {
                      toastManager.close(toastId);
                      void navigate({
                        to: "/$environmentId/$threadId",
                        params: buildThreadRouteParams(
                          scopeThreadRef(environmentId, retryValue.threadId!),
                        ),
                      });
                    },
                  },
                }
              : {}),
          });
          return;
        }
        const triageThreadId = retryValue.threadId;
        const toastId = toastManager.add({
          type: "info",
          title: "Retrying Auto-route",
          description:
            "Triage agent is matching your request to active work or creating a tagged Vibe item.",
          ...(triageThreadId
            ? {
                actionProps: {
                  children: "Open chat",
                  onClick: () => {
                    toastManager.close(toastId);
                    void navigate({
                      to: "/$environmentId/$threadId",
                      params: buildThreadRouteParams(scopeThreadRef(environmentId, triageThreadId)),
                    });
                  },
                },
              }
            : {}),
        });
      } finally {
        retryingIntakeRef.current.delete(run.intakeId);
        setRetryingIntakeIds(new Set(retryingIntakeRef.current));
      }
    },
    [
      environmentId,
      navigate,
      projectId,
      retryAutoIntake,
      environmentSettings,
      envProviders,
      effectiveAutoIntakeSelection,
      rememberedAutoModel,
    ],
  );

  const handleDismissFailedAutoIntake = useCallback(
    async (run: VibeAutoIntakeRun) => {
      if (dismissingIntakeRef.current.has(run.intakeId)) return;
      dismissingIntakeRef.current.add(run.intakeId);
      setDismissingIntakeIds(new Set(dismissingIntakeRef.current));
      try {
        const result = await dismissAutoIntake({
          environmentId,
          input: { projectId, intakeId: run.intakeId },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title:
              run.status === "queued"
                ? "Could not cancel queued Auto-route"
                : "Could not dismiss Auto-route error",
            description: failure instanceof Error ? failure.message : String(failure),
          });
        }
      } finally {
        dismissingIntakeRef.current.delete(run.intakeId);
        setDismissingIntakeIds(new Set(dismissingIntakeRef.current));
      }
    },
    [dismissAutoIntake, environmentId, projectId],
  );

  const handleEditFailedAutoIntake = useCallback(
    (run: VibeAutoIntakeRun) => {
      setEditingFailedIntakeRun(run);
      setKeptFailedAttachments(run.attachments);
      setAutoPrompt(run.prompt);
      clearNewAttachments();
      setCreateMode("auto");
      setCreateError(null);
      if (run.keepWorktree !== null) {
        setKeepChoice(run.keepWorktree);
      }
      if (run.modelSelection !== null) {
        updateAutoIntakeModel(run.modelSelection);
      }
      setCreateOpen(true);
    },
    [clearNewAttachments, updateAutoIntakeModel],
  );

  const selectMobileColumn = (next: MobileColumnKey) => {
    setMobileColumn(next);
    writeRememberedMobileColumn(environmentId, projectId, next);
  };
  const mobileTabStripRef = useRef<HTMLDivElement>(null);
  const hasNeedsYouTab = columns.needsYou.length > 0;
  // A remembered lane can sit past the edge of a narrow phone. Only the strip scrolls:
  // scrollIntoView could move the board as well. The strip mounting, showing or gaining the
  // Needs you tab moves the selected tab, so those measure again.
  useLayoutEffect(() => {
    const strip = mobileTabStripRef.current;
    const tab = document.getElementById(`${columnId}-tab-${effectiveMobileColumn}`);
    if (!strip || !tab) return;
    const padding = 12;
    const stripBox = strip.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    const before = tabBox.left - padding - stripBox.left;
    const after = tabBox.right + padding - stripBox.right;
    if (before < 0) strip.scrollLeft += before;
    else if (after > 0) strip.scrollLeft += after;
  }, [
    boardLoaded,
    columnId,
    effectiveMobileColumn,
    hasNeedsYouTab,
    mobileLayout,
    settingsExpanded,
  ]);
  /** A phone shows one lane at a time, and the others mount no cards. */
  const laneShown = (key: MobileColumnKey) => !mobileLayout || effectiveMobileColumn === key;
  /** Dragging needs the card it started on, and closing the details returns the focus to theirs. */
  const pinnedCards = [draggingItemId, selectedItemId];
  const activeColumnFocus = useRef<HTMLButtonElement | null>(null);
  const mobileColumnTabs: ReadonlyArray<{
    readonly key: MobileColumnKey;
    readonly label: string;
    readonly count: number;
    readonly warn?: boolean;
    readonly routing?: boolean;
  }> = [
    {
      key: "queue",
      label: "Queue",
      count: columns.queued.length,
      routing: hasPendingAutoIntake,
    },
    ...(hasNeedsYouTab
      ? [
          {
            key: "needs-you" as const,
            label: attentionItems.length > 0 ? "Needs you" : "Cancelled",
            count: attentionItems.length > 0 ? attentionItems.length : cancelledItems.length,
            warn: attentionItems.length > 0,
          },
        ]
      : []),
    { key: "in-progress", label: "In progress", count: columns.inProgress.length },
    { key: "in-review", label: "In review", count: columns.inReview.length },
    { key: "done", label: "Staged", count: columns.done.length },
  ];

  const columnPanelProps = (key: MobileColumnKey) =>
    mobileLayout
      ? {
          id: `${columnId}-panel-${key}`,
          role: "tabpanel",
          "aria-labelledby": `${columnId}-tab-${key}`,
          tabIndex: 0,
        }
      : undefined;

  const leadAttention = selectVibeAttentionItem(attentionItems);
  const readyToReleaseItems = useMemo(
    () =>
      (snapshot?.items ?? []).filter(
        (item) =>
          item.status === "ready-to-release" &&
          item.mergeAfter == null &&
          !isVibeWaitingForMergeGroup(item) &&
          sameVibeWorkspacePath(item.repositoryRoot, snapshot?.repositoryRoot),
      ),
    [snapshot?.items, snapshot?.repositoryRoot],
  );
  const shippingItemsCount = useMemo(
    () =>
      (snapshot?.items ?? []).filter(
        (item) =>
          item.status === "merging" ||
          ((item.status === "working" || item.status === "reviewing") &&
            item.releaseApprovedAt != null),
      ).length,
    [snapshot?.items],
  );
  const schedulerStall = snapshot?.schedulerStall;
  // A running deploy is always among the recent releases, so they are enough to
  // tell this board's deploy from another board's.
  const stallBoard = useMemo(
    () => ({
      items: snapshot?.items ?? [],
      releaseIds: new Set((snapshot?.recentReleases ?? []).map((release) => release.releaseId)),
    }),
    [snapshot?.items, snapshot?.recentReleases],
  );
  const showQueueHoldBanner = Boolean(blocker || pendingInterrupts);
  const queueHoldTone = isPriorityMergeBlocker ? "rose" : "amber";
  const showAttentionBanner = Boolean(leadAttention?.attention);
  const attentionDetail =
    attentionItems.length > 1
      ? `${attentionItems.length} items need attention · ${leadAttention?.title}`
      : leadAttention?.title;
  const soleReadyTitle =
    readyToReleaseItems.length === 1 ? readyToReleaseItems[0]?.title : undefined;
  const showReleaseBanner = Boolean(snapshot?.usesWorktrees && readyToReleaseItems.length > 0);
  const repairedDeployTargetId = repairedDeployBanner?.targetRelease.releaseId ?? null;
  const repairedDeployOptimisticallyQueued =
    repairedDeployTargetId !== null && optimisticQueuedDeployIds.has(repairedDeployTargetId);
  const repairedDeployBusy =
    repairedDeployTargetId !== null && manualDeployingReleaseId === repairedDeployTargetId;
  const showRepairedDeployBanner =
    repairedDeployBanner !== null &&
    repairedDeployLabel !== null &&
    !repairedDeployOptimisticallyQueued;
  const repairedDeployCanDeploy =
    repairedDeployBanner !== null &&
    (repairedDeployBanner.targetRelease.deployConfigured ?? deployConfigured);
  const finishedWorktrees = snapshot?.finishedWorktrees;
  const hasBoardAlerts =
    schedulerStall !== undefined ||
    showQueueHoldBanner ||
    showAttentionBanner ||
    finishedWorktrees !== undefined ||
    showReleaseBanner ||
    showRepairedDeployBanner;
  const openReleaseDialog = (
    preferredTab?: "current" | "deploy" | "history",
    resolveDetailFocus?: () => HTMLButtonElement | null,
    historyTarget?: NonNullable<typeof releaseHistoryTarget>,
  ) => {
    const resolvedTab =
      preferredTab ??
      (readyToReleaseItems.length === 0 &&
      shippingItemsCount === 0 &&
      (failedDeployCount > 0 || activeDeployCount > 0)
        ? "deploy"
        : "current");
    releaseFocusCleanupRef.current?.();
    releaseFocusCleanupRef.current = null;
    releaseDetailFocusRef.current = resolveDetailFocus ?? null;
    setReleaseHistoryTarget(historyTarget ?? null);
    setReleaseInitialTab(resolvedTab);
    setDetailMobileLayoutAtReleaseOpen(mobileLayout);
    setReleaseOpen(true);
  };
  const releaseApproval = board?.releaseApproval ?? VIBE_DEFAULT_RELEASE_APPROVAL;
  const activeTagFilterCount = activeVibeTagFilterCount(tagFilter);
  const hasAnyBoardTags = useMemo(
    () =>
      (snapshot?.items ?? []).some(
        (item) => item.priority != null || item.itemType != null || (item.tags?.length ?? 0) > 0,
      ),
    [snapshot?.items],
  );

  const handleQuickShipAll = async () => {
    if (readyToReleaseItems.length === 0) return;
    await boardActionGuard.run("quick-ship", async () => {
      setQuickShipping(true);
      const heldItems = (snapshot?.items ?? []).flatMap(
        ({ title, status, mergeAfter, repositoryRoot }) =>
          status === "ready-to-release" &&
          mergeAfter != null &&
          sameVibeWorkspacePath(repositoryRoot, snapshot?.repositoryRoot)
            ? [{ title, mergeAfter }]
            : [],
      );
      // The release window lists what was left out, with Merge anyway for each.
      const showHeld =
        heldItems.length > 0
          ? {
              actionProps: {
                children: "Show held",
                onClick: () => openReleaseDialog("current"),
              },
            }
          : {};
      try {
        const result = await shipRelease({
          environmentId,
          input: {
            projectId,
            itemIds: readyToReleaseItems.map((item) => item.itemId),
            ...(snapshot?.repositoryRoot ? { repositoryRoot: snapshot.repositoryRoot } : {}),
          },
        });
        if (result._tag === "Failure") {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not start merge",
            description: failure instanceof Error ? failure.message : String(failure),
            ...showHeld,
          });
        } else {
          toastManager.add({
            type: "success",
            title: `Merging ${readyToReleaseItems.length} ${readyToReleaseItems.length === 1 ? "item" : "items"}`,
            description: [
              "Merging sequentially with automatic conflict resolution.",
              describeVibeHeldItems(heldItems, timestampFormat),
              describeVibeGroupedItems(
                (snapshot?.items ?? []).filter(isVibeWaitingForMergeGroup).filter(
                  (item) =>
                    // Its own hold is named above, and a group that is landing is not left out.
                    item.mergeAfter == null &&
                    !item.mergeGroup.merging &&
                    sameVibeWorkspacePath(item.repositoryRoot, snapshot?.repositoryRoot),
                ),
              ),
            ]
              .filter(Boolean)
              .join(" "),
            ...showHeld,
          });
        }
      } finally {
        setQuickShipping(false);
      }
    });
  };

  const handleManualDeployRelease = async (release: VibeReleaseHistoryEntry) => {
    if (
      manualDeployingReleaseIdRef.current !== null ||
      optimisticQueuedDeployIdsRef.current.has(release.releaseId) ||
      isActiveDeploy(release)
    ) {
      return;
    }
    manualDeployingReleaseIdRef.current = release.releaseId;
    setManualDeployingReleaseId(release.releaseId);
    try {
      const result = await deployRelease({
        environmentId,
        input: { releaseId: release.releaseId },
      });
      if (result._tag === "Failure") {
        clearOptimisticQueuedDeploy(release.releaseId);
        if (!isAtomCommandInterrupted(result)) {
          const failure = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: "Could not start deployment",
            description: redactSensitiveTextInline(
              failure instanceof Error ? failure.message : String(failure),
            ),
          });
        }
      } else {
        latchOptimisticQueuedDeploy(release.releaseId);
        toastManager.add({
          type: "success",
          title: "Deploy Agent queued",
        });
      }
    } finally {
      if (manualDeployingReleaseIdRef.current === release.releaseId) {
        manualDeployingReleaseIdRef.current = null;
      }
      setManualDeployingReleaseId((current) => (current === release.releaseId ? null : current));
    }
  };

  const showProjectControls = project !== null && !isBuiltInProject(project);
  const projectControls = showProjectControls ? (
    <VibeBoardProjectControls
      environmentId={environmentId}
      project={project}
      snapshot={snapshot}
      board={board}
      keybindings={boardKeybindings}
      preferredScriptId={lastInvokedScriptByProjectId[project.id] ?? null}
      onRunScript={(script) => {
        setMobileMenuOpen(false);
        void handleRunProjectScript(script);
      }}
      terminalSessionCount={knownBoardTerminals.length}
      terminalWorking={boardTerminalWorking}
      terminalDrawerOpen={terminalDrawerOpen}
      onToggleTerminalDrawer={() => {
        setMobileMenuOpen(false);
        setTerminalDrawerOpen((open) => !open);
      }}
      showGitInfoChip={!mobileLayout}
    />
  ) : null;

  const handleToggleScheduler = () => {
    void boardActionGuard.run("toggle-scheduler", async () => {
      await updateBoard({
        environmentId,
        input: { projectId, status: isSchedulerEnabled ? "paused" : "running" },
      });
    });
  };

  const handleSelectConcurrentAgents = (value: string | null) => {
    if (!board || !value) return;
    if (value === CUSTOM_AGENTS_VALUE) {
      setMobileMenuOpen(false);
      setCustomAgentsInput(String(board.maxConcurrentAgents));
      setCustomAgentsError(null);
      setCustomAgentsOpen(true);
      return;
    }
    const next = Number(value);
    if (Number.isInteger(next) && next >= 1 && next <= VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD) {
      void updateBoard({
        environmentId,
        input: { projectId, maxConcurrentAgents: next },
      });
    }
  };

  const handleSelectTargetGrade = (value: string | null) => {
    if (!value) return;
    void updateBoard({
      environmentId,
      input: { projectId, targetGrade: value as VibeGrade },
    });
  };

  const hasMobileStatusLight = Boolean(board);
  const showOverflowActivityIndicator = hasMobileStatusLight
    ? boardTerminalWorking
    : activeDeployCount > 0 || boardSteeringActive || boardTerminalWorking;
  const mobileMenuIndicatorClass =
    failedDeployCount > 0
      ? "bg-rose-600"
      : pausedDeployCount > 0
        ? "bg-amber-500"
        : readyToReleaseItems.length > 0
          ? "bg-emerald-600"
          : dirtyRoleCount > 0 || activeTagFilterCount > 0
            ? "bg-primary"
            : showOverflowActivityIndicator
              ? "bg-sky-500"
              : null;

  const mobileMenuAttentionNotes = [
    failedDeployCount > 0 ? "deploy failed" : null,
    pausedDeployCount > 0 ? "deploy paused on usage limit" : null,
    readyToReleaseItems.length > 0 ? `${readyToReleaseItems.length} ready to merge` : null,
    dirtyRoleCount > 0
      ? `${dirtyRoleCount} unsaved model ${dirtyRoleCount === 1 ? "change" : "changes"}`
      : null,
    activeTagFilterCount > 0
      ? `${activeTagFilterCount} active ${activeTagFilterCount === 1 ? "filter" : "filters"}`
      : null,
    activeDeployCount > pausedDeployCount ? "deploying" : null,
    boardSteeringActive ? "steering active" : null,
    boardTerminalWorking ? "project terminal running" : null,
  ].filter((note): note is string => note !== null);
  const mobileMenuAriaLabel =
    mobileMenuAttentionNotes.length > 0
      ? `Board menu (${mobileMenuAttentionNotes.join(", ")})`
      : "Board menu";

  const renderConcurrentAgentsSelect = (triggerClassName?: string) =>
    board ? (
      <Select
        value={String(board.maxConcurrentAgents)}
        onValueChange={handleSelectConcurrentAgents}
      >
        <SelectTrigger
          variant="toolbar"
          size="sm"
          aria-label="Concurrent agents"
          className={cn("shrink-0", triggerClassName)}
        >
          {board.maxConcurrentAgents} {board.maxConcurrentAgents === 1 ? "agent" : "agents"}
        </SelectTrigger>
        <SelectPopup>
          {PRESET_AGENT_COUNTS.map((count) => (
            <SelectItem key={count} value={String(count)}>
              {count} {count === 1 ? "agent" : "agents"}
            </SelectItem>
          ))}
          {board.maxConcurrentAgents > 4 ? (
            <SelectItem value={String(board.maxConcurrentAgents)}>
              {board.maxConcurrentAgents} agents
            </SelectItem>
          ) : null}
          <SelectItem value={CUSTOM_AGENTS_VALUE}>Custom…</SelectItem>
        </SelectPopup>
      </Select>
    ) : null;

  const renderTargetGradeSelect = (triggerClassName?: string) =>
    board ? (
      <Select value={board.targetGrade} onValueChange={handleSelectTargetGrade}>
        <SelectTrigger
          variant="toolbar"
          size="sm"
          aria-label="Target grade"
          className={cn("shrink-0", triggerClassName)}
        >
          Target {board.targetGrade}
        </SelectTrigger>
        <SelectPopup>
          {VIBE_GRADES.map((grade) => (
            <SelectItem key={grade} value={grade}>
              Target {grade}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    ) : null;

  const renderBoardLiveDataChip = (iconOnly: boolean) =>
    (boardLiveData.status === "stale" || boardLiveData.status === "updated") &&
    boardConnectionCopy ? (
      <VibeLiveDataChip
        status={boardLiveData.status}
        copy={boardConnectionCopy}
        iconOnly={iconOnly}
        onRetry={retryBoardConnection}
        onConnections={openConnectionSettings}
      />
    ) : null;
  const boardLiveDataChip = renderBoardLiveDataChip(false);
  const boardLiveDataChipIconOnly = renderBoardLiveDataChip(true);

  // Return focus to whichever toggle opened the settings panel. On phones the toggle sits in
  // the header at the top of the scrollport, so focusing it must not undo the scroll restore.
  const collapseModelsSettings = () => {
    setModelsSettingsOpen(false);
    queueMicrotask(() => {
      if (mobileLayout) {
        mobileMenuToggleRef.current?.focus({ preventScroll: true });
      } else {
        desktopSettingsToggleRef.current?.focus();
      }
    });
  };

  const page = (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-background">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden max-md:pb-safe">
        <div
          ref={boardScrollportRef}
          data-slot="vibe-board-scrollport"
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto md:[[data-sidebar-state=collapsed]_&]:mt-[var(--workspace-topbar-height)]",
            NO_SCROLL_ANCHORING,
          )}
        >
          {/* Top bar: single-row on mobile (identity + status light + top-right overflow menu) and clean primary bar on desktop */}
          <header
            data-slot="vibe-project-header"
            ref={boardHeaderRef}
            tabIndex={-1}
            className="@container/header-actions flex flex-nowrap items-center justify-between gap-1.5 border-b border-border/80 bg-card/40 px-2.5 py-1.5 max-md:pt-[max(env(safe-area-inset-top),0.375rem)] sm:px-3 md:flex-row md:flex-wrap md:gap-x-1.5 md:gap-y-2 md:px-3 md:py-2.5 @5xl/header-actions:gap-x-2 @5xl/header-actions:px-4 2xl:px-5"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1 sm:gap-1.5 md:flex-initial">
              <SidebarTrigger
                className="size-7 shrink-0 sm:size-7 md:hidden"
                aria-label="Toggle sidebar"
              />
              <Link
                to={"/vibe" as never}
                aria-label="Projects"
                className="vibe-projects-link relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:size-7 sm:h-7 sm:px-1.5 @5xl/header-actions:px-2 md:h-auto md:rounded-lg md:py-1 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-8 pointer-coarse:after:min-w-8"
              >
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                <span className="max-sm:hidden">Projects</span>
              </Link>
              <div className="h-4 w-px shrink-0 bg-border/80 max-sm:hidden" />
              {project ? (
                <ProjectFavicon
                  environmentId={environmentId}
                  cwd={project.workspaceRoot}
                  projectName={project.title}
                  className="size-4 shrink-0 max-sm:ml-0.5"
                />
              ) : null}
              <h1
                title={project?.title ?? "Vibe board"}
                className="min-w-0 truncate text-sm font-semibold tracking-tight text-foreground md:max-w-[14rem] @4xl/header-actions:max-w-[18rem] @6xl/header-actions:max-w-none"
              >
                {project?.title ?? "Vibe board"}
              </h1>
            </div>

            {!board ? (
              <div className="flex shrink-0 items-center gap-1 md:ml-auto md:gap-1.5">
                {!mobileLayout ? projectControls : null}
                <HostVitalsChip environmentId={environmentId} compact />
              </div>
            ) : (
              <>
                {/* Desktop live status & host vitals beside project identity */}
                <div className="hidden shrink-0 items-center gap-1.5 md:mr-auto md:flex @5xl/header-actions:gap-2">
                  <VibeBoardStatusBadge
                    status={displayStatus}
                    onClick={
                      displayStatus.kind === "deploying" || displayStatus.kind === "deploy-paused"
                        ? () => openReleaseDialog("deploy")
                        : undefined
                    }
                    className="vibe-project-status"
                  />
                  {boardLiveDataChip}
                  <HostVitalsChip
                    environmentId={environmentId}
                    compact
                    popoverAlign="start"
                    className="md:gap-1.5 @5xl/header-actions:gap-2"
                  />
                </div>

                {/* Mobile right cluster: tappable status light + consolidated top-right three-dots menu */}
                <div
                  data-slot="vibe-board-mobile-actions"
                  className="flex shrink-0 items-center gap-1 md:hidden"
                >
                  {boardLiveDataChipIconOnly}
                  <VibeBoardStatusLight
                    status={displayStatus}
                    open={mobileStatusOpen}
                    triggerRef={mobileStatusLightRef}
                    maxConcurrentAgents={board.maxConcurrentAgents}
                    targetGrade={board.targetGrade}
                    autoDequeue={autoDequeue}
                    usesWorktrees={snapshot?.usesWorktrees}
                    boardSteeringActive={boardSteeringActive}
                    failedDeployCount={failedDeployCount}
                    onOpenDeployments={() =>
                      openReleaseDialog("deploy", () => mobileStatusLightRef.current)
                    }
                    onOpenChange={(nextOpen) => {
                      if (nextOpen) setMobileMenuOpen(false);
                      setMobileStatusOpen(nextOpen);
                    }}
                  />

                  <Popover
                    open={mobileMenuOpen}
                    onOpenChange={(nextOpen) => {
                      if (nextOpen) {
                        setMobileStatusOpen(false);
                        setMobileMenuHasOpened(true);
                      }
                      setMobileMenuOpen(nextOpen);
                    }}
                  >
                    <PopoverTrigger
                      render={
                        <Button
                          ref={mobileMenuToggleRef}
                          type="button"
                          size="xs"
                          variant={
                            mobileMenuOpen ||
                            failedDeployCount > 0 ||
                            dirtyRoleCount > 0 ||
                            activeTagFilterCount > 0
                              ? "secondary"
                              : "outline"
                          }
                          data-testid="vibe-board-mobile-menu-toggle"
                          aria-label={mobileMenuAriaLabel}
                          aria-expanded={mobileMenuOpen}
                          aria-controls="vibe-board-mobile-menu"
                          className={cn(
                            "relative size-7 shrink-0 rounded-[10px] px-0 sm:h-7",
                            mobileMenuOpen
                              ? "border-primary/40 bg-primary/12 text-foreground"
                              : failedDeployCount > 0
                                ? "border-rose-500/40 bg-rose-500/12 text-rose-800 dark:text-rose-200"
                                : TOOLBAR_CONTROL_OUTLINE_SURFACE,
                          )}
                        />
                      }
                    >
                      <EllipsisIcon className="size-3.5 shrink-0" aria-hidden="true" />
                      {mobileMenuIndicatorClass ? (
                        <span
                          aria-hidden="true"
                          data-testid="vibe-board-mobile-menu-indicator"
                          className={cn(
                            "pointer-events-none absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 ring-background",
                            mobileMenuIndicatorClass,
                          )}
                        />
                      ) : null}
                    </PopoverTrigger>
                    <PopoverPopup
                      id="vibe-board-mobile-menu"
                      data-slot="vibe-board-mobile-menu"
                      side="bottom"
                      align="end"
                      sideOffset={6}
                      keepMounted={mobileLayout && mobileMenuHasOpened}
                      className="w-[min(20rem,calc(100vw-1rem))] md:hidden"
                      viewportClassName="p-0"
                    >
                      {/* Primary quick actions */}
                      <div className="grid grid-cols-2 gap-1.5 border-b border-border/60 p-2.5">
                        <Button
                          type="button"
                          size="xs"
                          className="h-7 gap-1.5 rounded-[10px]"
                          onClick={() => {
                            setMobileMenuOpen(false);
                            setCreateOpen(true);
                          }}
                        >
                          <PlusIcon className="size-3.5 shrink-0" aria-hidden="true" />
                          <span>New item</span>
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={isSchedulerEnabled ? "outline" : "secondary"}
                          disabled={togglingScheduler}
                          aria-busy={togglingScheduler || undefined}
                          aria-label={isSchedulerEnabled ? "Pause Vibe board" : "Resume Vibe board"}
                          className={cn(
                            "h-7 gap-1.5 rounded-[10px]",
                            isSchedulerEnabled
                              ? TOOLBAR_CONTROL_OUTLINE_SURFACE
                              : "border-emerald-500/40 bg-emerald-500/12 text-emerald-800 hover:bg-emerald-500/20 dark:text-emerald-200",
                          )}
                          onClick={handleToggleScheduler}
                        >
                          {togglingScheduler ? (
                            <LoaderCircleIcon
                              className="size-3 shrink-0 animate-spin"
                              aria-hidden="true"
                            />
                          ) : isSchedulerEnabled ? (
                            <PauseIcon className="size-3 shrink-0" aria-hidden="true" />
                          ) : (
                            <PlayIcon className="size-3 shrink-0" aria-hidden="true" />
                          )}
                          <span>
                            {togglingScheduler
                              ? isSchedulerEnabled
                                ? "Pausing…"
                                : "Resuming…"
                              : isSchedulerEnabled
                                ? "Pause"
                                : "Resume"}
                          </span>
                        </Button>
                      </div>

                      {/* Board workflow actions */}
                      <div className="flex flex-col gap-0.5 p-1.5">
                        <button
                          type="button"
                          data-testid="vibe-board-mobile-release-button"
                          className={MOBILE_MENU_ROW_CLASS}
                          onClick={() => {
                            setMobileMenuOpen(false);
                            openReleaseDialog(undefined, () => mobileMenuToggleRef.current);
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <RocketIcon
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <span>Merge</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            {failedDeployCount > 0 ? (
                              <span className="inline-flex h-4 items-center rounded-full bg-rose-600 px-1.5 text-micro font-semibold leading-none text-white">
                                Deploy failed
                              </span>
                            ) : pausedDeployCount > 0 ? (
                              <span className="inline-flex h-4 items-center rounded-full bg-amber-500/20 px-1.5 text-micro font-semibold leading-none text-amber-800 dark:text-amber-300">
                                Deploy paused
                              </span>
                            ) : readyToReleaseItems.length > 0 ? (
                              <span className="inline-flex h-4 items-center rounded-full bg-emerald-600 px-1.5 text-micro font-semibold leading-none tabular-nums text-white">
                                {readyToReleaseItems.length}
                              </span>
                            ) : activeDeployCount > 0 ? (
                              <span className="inline-flex h-4 items-center rounded-full bg-sky-500/18 px-1.5 text-micro font-semibold leading-none text-sky-700 dark:text-sky-300">
                                Deploying
                              </span>
                            ) : shippingItemsCount > 0 ? (
                              <span className="inline-flex h-4 items-center rounded-full bg-sky-500/18 px-1.5 text-micro font-semibold leading-none tabular-nums text-sky-700 dark:text-sky-300">
                                {shippingItemsCount}
                              </span>
                            ) : snapshot?.usesWorktrees && releaseApproval === "auto" ? (
                              <span className="inline-flex h-4 items-center gap-0.5 rounded-full bg-emerald-500/15 px-1.5 text-micro font-semibold leading-none text-emerald-700 dark:text-emerald-300">
                                Auto-merge
                              </span>
                            ) : null}
                            <ChevronRightIcon
                              className="size-3.5 shrink-0 text-muted-foreground/70"
                              aria-hidden="true"
                            />
                          </span>
                        </button>

                        <button
                          type="button"
                          data-testid="vibe-board-mobile-steer-button"
                          aria-label={
                            boardSteeringActive ? "Board steering is running" : "Steer Vibe board"
                          }
                          className={MOBILE_MENU_ROW_CLASS}
                          onClick={() => {
                            setMobileMenuOpen(false);
                            setBoardSteerOpen(true);
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <VibeActionIcon
                              action="steer"
                              size="toolbar"
                              className={
                                boardSteeringActive
                                  ? "text-sky-600 dark:text-sky-400"
                                  : "text-muted-foreground"
                              }
                            />
                            <span>Steer board</span>
                          </span>
                          {boardSteeringActive ? (
                            <span className="inline-flex h-4 shrink-0 items-center rounded-full bg-sky-500/18 px-1.5 text-micro font-semibold leading-none text-sky-700 dark:text-sky-300">
                              Active
                            </span>
                          ) : (
                            <ChevronRightIcon
                              className="size-3.5 shrink-0 text-muted-foreground/70"
                              aria-hidden="true"
                            />
                          )}
                        </button>

                        {openQuestionItemCount > 0 ? (
                          <button
                            type="button"
                            data-testid="vibe-board-mobile-questions-toggle"
                            aria-pressed={filteringQuestions}
                            className={MOBILE_MENU_ROW_CLASS}
                            onClick={() => {
                              setMobileMenuOpen(false);
                              setQuestionsOnly((prev) => !prev);
                            }}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <MessageCircleQuestionIcon
                                className={cn(
                                  "size-3.5 shrink-0",
                                  filteringQuestions
                                    ? "text-amber-700 dark:text-amber-300"
                                    : "text-muted-foreground",
                                )}
                                aria-hidden="true"
                              />
                              <span>
                                {filteringQuestions ? "Show every item" : "Only open questions"}
                              </span>
                            </span>
                            <span className="inline-flex h-4 shrink-0 items-center rounded-full bg-amber-500/20 px-1.5 text-micro font-semibold leading-none tabular-nums text-amber-900 dark:text-amber-100">
                              {openQuestionItemCount}
                            </span>
                          </button>
                        ) : null}

                        {hasAnyBoardTags || activeTagFilterCount > 0 ? (
                          <button
                            type="button"
                            data-testid="vibe-board-mobile-filter-button"
                            className={MOBILE_MENU_ROW_CLASS}
                            onClick={() => {
                              setMobileMenuOpen(false);
                              setMobileTagFilterOpen(true);
                            }}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <TagIcon
                                className={cn(
                                  "size-3.5 shrink-0",
                                  activeTagFilterCount > 0
                                    ? "text-primary"
                                    : "text-muted-foreground",
                                )}
                                aria-hidden="true"
                              />
                              <span>Filter</span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1">
                              {activeTagFilterCount > 0 ? (
                                <span className="inline-flex h-4 items-center rounded-full bg-primary px-1.5 text-micro font-semibold leading-none tabular-nums text-primary-foreground">
                                  {activeTagFilterCount}
                                </span>
                              ) : null}
                              <ChevronRightIcon
                                className="size-3.5 shrink-0 text-muted-foreground/70"
                                aria-hidden="true"
                              />
                            </span>
                          </button>
                        ) : null}
                      </div>

                      {/* Consolidated board settings (no duplicate controls in the models drawer) */}
                      <div className="flex flex-col gap-2 border-t border-border/60 px-2.5 py-2">
                        <div className={cn(SECTION_LABEL_CLASS, "px-0.5 text-muted-foreground")}>
                          Board settings
                        </div>
                        <div className="grid grid-cols-2 gap-1.5">
                          {renderConcurrentAgentsSelect(
                            "w-full justify-between bg-background/80 dark:bg-background/80",
                          )}
                          {renderTargetGradeSelect(
                            "w-full justify-between bg-background/80 dark:bg-background/80",
                          )}
                        </div>
                        <VibeBackgroundLimitNotice environmentId={environmentId} />
                        <button
                          type="button"
                          role="switch"
                          aria-checked={autoDequeue}
                          aria-label="Toggle automatic dequeue"
                          onClick={() =>
                            void updateBoard({
                              environmentId,
                              input: { projectId, autoDequeue: !autoDequeue },
                            })
                          }
                          className="flex h-7 w-full items-center justify-between rounded-[10px] border border-[var(--line-strong)] bg-background/80 px-2.5 text-xs transition-colors hover:border-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <span className="font-medium text-foreground">Queue dequeue</span>
                          <span
                            className={cn(
                              VIBE_LANE_MODE_PILL_BASE_CLASS,
                              autoDequeue
                                ? VIBE_LANE_MODE_PILL_AUTO_CLASS
                                : VIBE_LANE_MODE_PILL_MANUAL_CLASS,
                            )}
                          >
                            {autoDequeue ? (
                              <SparklesIcon className="size-2.5 shrink-0" aria-hidden="true" />
                            ) : (
                              <PlayIcon className="size-2.5 shrink-0" aria-hidden="true" />
                            )}
                            {autoDequeue ? "Auto-dequeue" : "Manual dequeue"}
                          </span>
                        </button>
                        {autoDequeueResumeLabel ? (
                          <p className="px-0.5 text-caption text-muted-foreground">
                            Auto-dequeue turns back on {autoDequeueResumeLabel}.
                          </p>
                        ) : null}
                        <button
                          type="button"
                          aria-label="Models and board settings"
                          aria-expanded={modelsSettingsOpen}
                          aria-controls="vibe-board-model-settings"
                          className={cn(
                            MOBILE_MENU_ROW_CLASS,
                            "-mx-1 w-[calc(100%+0.5rem)]",
                            (modelsSettingsOpen || dirtyRoleCount > 0) &&
                              "bg-primary/[0.08] text-foreground",
                          )}
                          onClick={() => {
                            setMobileMenuOpen(false);
                            if (!modelsSettingsOpen && boardScrollportRef.current) {
                              savedBoardScrollRef.current = {
                                environmentId,
                                projectId,
                                top: boardScrollportRef.current.scrollTop,
                              };
                            }
                            setModelsSettingsOpen((prev) => !prev);
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <SlidersHorizontalIcon
                              className="size-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 truncate">Models &amp; settings</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            {dirtyRoleCount > 0 ? (
                              <span className="inline-flex h-4 items-center rounded-full bg-primary px-1.5 text-micro font-semibold leading-none tabular-nums text-primary-foreground">
                                {dirtyRoleCount}
                              </span>
                            ) : roleProblemCount > 0 ? (
                              <span className="inline-flex h-4 items-center gap-0.5 rounded-full bg-amber-500/15 px-1.5 text-micro font-semibold leading-none text-amber-800 dark:text-amber-300">
                                <AlertTriangleIcon
                                  className="size-2.5 shrink-0"
                                  aria-hidden="true"
                                />
                                {roleProblemCount}
                              </span>
                            ) : (
                              <span className="max-w-24 truncate text-caption font-normal text-muted-foreground">
                                {builderSummaryLabel}
                              </span>
                            )}
                            <ChevronRightIcon
                              className="size-3.5 shrink-0 text-muted-foreground/70"
                              aria-hidden="true"
                            />
                          </span>
                        </button>
                      </div>

                      {/* Project tools & Host status footer */}
                      <div className="flex flex-col gap-2 border-t border-border/60 bg-muted/20 px-2.5 py-2">
                        {mobileLayout && projectControls ? (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-caption font-medium text-muted-foreground">
                              Project
                            </span>
                            <div className="flex items-center gap-1">{projectControls}</div>
                          </div>
                        ) : null}
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-caption font-medium text-muted-foreground">
                            Host
                          </span>
                          <HostVitalsChip
                            environmentId={environmentId}
                            compact
                            popoverAlign="end"
                          />
                        </div>
                      </div>
                    </PopoverPopup>
                  </Popover>
                </div>

                {/* Desktop primary actions: project tools + Release / Pause / New item */}
                <div className="hidden min-w-0 flex-wrap items-center gap-1 md:flex @5xl/header-actions:gap-1.5">
                  {!mobileLayout && projectControls ? (
                    <>
                      <div className="flex items-center">{projectControls}</div>
                      <div className="h-5 w-px bg-border/80 @5xl/header-actions:mx-0.5" />
                    </>
                  ) : null}

                  <Button
                    type="button"
                    size="sm"
                    data-testid="vibe-board-desktop-release-button"
                    variant={
                      readyToReleaseItems.length > 0 ||
                      failedDeployCount > 0 ||
                      activeDeployCount > 0
                        ? "secondary"
                        : "outline"
                    }
                    className={cn(
                      readyToReleaseItems.length > 0 ||
                        failedDeployCount > 0 ||
                        activeDeployCount > 0
                        ? VIBE_TOPBAR_ACTION_BASE_CLASS
                        : VIBE_TOPBAR_OUTLINE_BUTTON_CLASS,
                      failedDeployCount > 0
                        ? "border-rose-500/40 bg-rose-500/12 text-rose-800 hover:bg-rose-500/20 dark:text-rose-200"
                        : pausedDeployCount > 0
                          ? "border-amber-500/40 bg-amber-500/12 text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
                          : readyToReleaseItems.length > 0
                            ? "border-emerald-500/40 bg-emerald-500/12 text-emerald-800 hover:bg-emerald-500/20 dark:text-emerald-200"
                            : activeDeployCount > 0 &&
                              "border-sky-500/40 bg-sky-500/12 text-sky-800 hover:bg-sky-500/20 dark:text-sky-200",
                    )}
                    ref={desktopReleaseRef}
                    onClick={() => openReleaseDialog()}
                  >
                    <RocketIcon className="size-3.5" />
                    Merge
                    {failedDeployCount > 0 ? (
                      <span className="inline-flex h-4 items-center rounded-full bg-rose-600 px-1.5 text-micro font-semibold leading-none text-white">
                        Deploy failed
                      </span>
                    ) : pausedDeployCount > 0 ? (
                      <span className="inline-flex h-4 items-center rounded-full bg-amber-500/20 px-1.5 text-micro font-semibold leading-none text-amber-800 dark:text-amber-200">
                        Deploy paused
                      </span>
                    ) : readyToReleaseItems.length > 0 ? (
                      <span className="inline-flex h-4 items-center rounded-full bg-emerald-600 px-1.5 text-micro font-semibold leading-none tabular-nums text-white">
                        {readyToReleaseItems.length}
                      </span>
                    ) : shippingItemsCount > 0 ? (
                      <span className="inline-flex h-4 items-center rounded-full bg-sky-500/20 px-1.5 text-micro font-semibold leading-none tabular-nums text-sky-700 dark:text-sky-300">
                        {shippingItemsCount}
                      </span>
                    ) : snapshot?.usesWorktrees && releaseApproval === "auto" ? (
                      <span className="inline-flex h-4 items-center gap-0.5 rounded-full bg-emerald-500/15 px-1.5 text-micro font-semibold leading-none text-emerald-700 dark:text-emerald-300">
                        <SparklesIcon className="size-2.5 shrink-0" aria-hidden="true" />
                        Auto-merge
                      </span>
                    ) : null}
                  </Button>

                  <Button
                    type="button"
                    size="sm"
                    variant={isSchedulerEnabled ? "outline" : "default"}
                    disabled={togglingScheduler}
                    aria-busy={togglingScheduler || undefined}
                    aria-label={isSchedulerEnabled ? "Pause Vibe board" : "Resume Vibe board"}
                    className={
                      isSchedulerEnabled
                        ? VIBE_TOPBAR_OUTLINE_BUTTON_CLASS
                        : VIBE_TOPBAR_ACTION_BASE_CLASS
                    }
                    onClick={handleToggleScheduler}
                  >
                    {togglingScheduler ? (
                      <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : isSchedulerEnabled ? (
                      <PauseIcon className="size-3.5" aria-hidden="true" />
                    ) : (
                      <PlayIcon className="size-3.5" aria-hidden="true" />
                    )}
                    {togglingScheduler
                      ? isSchedulerEnabled
                        ? "Pausing…"
                        : "Resuming…"
                      : isSchedulerEnabled
                        ? "Pause"
                        : "Resume"}
                  </Button>

                  <Button
                    type="button"
                    size="sm"
                    className={VIBE_TOPBAR_ACTION_BASE_CLASS}
                    onClick={() => setCreateOpen(true)}
                  >
                    <PlusIcon className="size-3.5" />
                    New item
                  </Button>
                </div>
              </>
            )}
          </header>

          {/* Compact desktop configuration & utility bar (models, concurrency/grade, usage, and board tools) */}
          {board ? (
            <div
              data-slot="vibe-board-summary-bar"
              className="hidden shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border/70 bg-muted/20 px-4 py-1.5 md:flex 2xl:px-5"
            >
              <div
                data-slot="vibe-board-summary-config"
                className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
              >
                <Tooltip disabled={modelsSettingsOpen}>
                  <TooltipTrigger
                    render={
                      <button
                        ref={desktopSettingsToggleRef}
                        type="button"
                        data-testid="vibe-board-models-toggle"
                        aria-expanded={modelsSettingsOpen}
                        aria-controls="vibe-board-model-settings"
                        onClick={() => setModelsSettingsOpen((prev) => !prev)}
                        className={cn(
                          "inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-[10px] border px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                          modelsSettingsOpen || dirtyRoleCount > 0
                            ? "border-primary/45 bg-primary/[0.08] text-foreground"
                            : "border-[var(--line-strong)] bg-background/80 text-foreground hover:border-foreground/60 hover:bg-background",
                        )}
                      />
                    }
                  >
                    <SlidersHorizontalIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span className="shrink-0 font-medium">Models</span>
                    <span className="shrink-0 text-muted-foreground/50" aria-hidden="true">
                      ·
                    </span>
                    {BuilderSummaryIcon ? (
                      <BuilderSummaryIcon aria-hidden="true" className="size-3 shrink-0" />
                    ) : null}
                    <span className="min-w-0 truncate text-muted-foreground">
                      {matchingRolePreset
                        ? `${matchingRolePreset.label} · ${builderSummaryLabel}`
                        : builderSummaryLabel}
                    </span>
                    {reviewerDiffersFromBuilder ? (
                      <span className="hidden min-w-0 truncate text-muted-foreground xl:inline">
                        · Rev {reviewerSummaryLabel}
                      </span>
                    ) : null}
                    {effectiveAdvisorSelection !== null ? (
                      <span className="hidden shrink-0 rounded-full bg-violet-500/12 px-1.5 py-0.5 text-micro font-medium text-violet-700 dark:text-violet-300 lg:inline-flex">
                        +Advisor
                      </span>
                    ) : null}
                    {!board.reuseChats ? (
                      <span className="shrink-0 rounded-full border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-micro font-medium text-amber-800 dark:text-amber-300">
                        Fresh chats
                      </span>
                    ) : null}
                    {roleProblemCount > 0 ? (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-micro font-medium text-amber-800 dark:text-amber-300">
                        <AlertTriangleIcon className="size-2.5 shrink-0" aria-hidden="true" />
                        <span>
                          {roleProblemCount === 1 ? "1 issue" : `${roleProblemCount} issues`}
                        </span>
                      </span>
                    ) : null}
                    {dirtyRoleCount > 0 ? (
                      <span className="inline-flex h-4 shrink-0 items-center rounded-full bg-primary px-1.5 text-micro font-semibold leading-none tabular-nums text-primary-foreground">
                        {dirtyRoleCount} unsaved
                      </span>
                    ) : null}
                    <ChevronDownIcon
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground transition-transform",
                        modelsSettingsOpen && "rotate-180",
                      )}
                      aria-hidden="true"
                    />
                  </TooltipTrigger>
                  <TooltipPopup
                    align="start"
                    side="bottom"
                    className="max-w-xs space-y-0.5 text-caption leading-snug"
                  >
                    <div>
                      <span className="font-medium">Builder:</span> {builderSummaryLabel}
                    </div>
                    <div>
                      <span className="font-medium">Advisor:</span>{" "}
                      {effectiveAdvisorSelection ? roleLabel(effectiveAdvisorSelection) : "Off"}
                    </div>
                    <div>
                      <span className="font-medium">Reviewer:</span>{" "}
                      {reviewerDiffersFromBuilder ? reviewerSummaryLabel : "Same as Builder"}
                    </div>
                    <div>
                      <span className="font-medium">Merge:</span>{" "}
                      {roleLabel(effectiveReleaseSelection)}
                    </div>
                    <div>
                      <span className="font-medium">Deploy:</span>{" "}
                      {roleLabel(effectiveDeploySelection)}
                    </div>
                    <div>
                      <span className="font-medium">Chat mode:</span>{" "}
                      {board.reuseChats
                        ? "Reuse chats (cache-friendly)"
                        : "Fresh per round (higher usage)"}
                    </div>
                  </TooltipPopup>
                </Tooltip>

                {!modelsSettingsOpen && dirtyRoleCount > 0 ? (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={applyingModels}
                      className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
                      onClick={revertAllModelDrafts}
                    >
                      <Undo2Icon className="size-3" aria-hidden="true" />
                      Revert
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      disabled={applyingModels}
                      className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
                      onClick={applyAllModelDrafts}
                    >
                      <CheckIcon className="size-3" aria-hidden="true" />
                      {dirtyRoleCount > 1 ? "Apply all" : "Apply"}
                    </Button>
                  </div>
                ) : null}

                {renderConcurrentAgentsSelect("bg-background/80 dark:bg-background/80")}
                {renderTargetGradeSelect("bg-background/80 dark:bg-background/80")}

                {!mobileLayout && envProviders.length > 0 ? (
                  <div className="relative ml-0.5 flex min-w-0 max-w-full shrink-0 items-center pl-2.5 before:absolute before:left-0 before:top-1/2 before:h-4 before:w-px before:-translate-y-1/2 before:bg-border/75 empty:hidden">
                    <ProviderUsageBar
                      environmentId={environmentId}
                      providers={envProviders}
                      activities={[]}
                      selectedModelSelection={
                        vibeSharedRoute(
                          environmentSettings,
                          envProviders,
                          fallbackUsageHeaderTarget.selection,
                        )?.selection ?? fallbackUsageHeaderTarget.selection
                      }
                      detailsSide="bottom"
                      onRefreshProvider={handleRefreshProvider}
                      {...(environmentSettings.chatMode !== "shared-backend"
                        ? {
                            onSwitchUser: handleUsageSwitchUser,
                            renderAccounts: renderUsageAccounts,
                          }
                        : {})}
                      onUseReset={handleUseProviderReset}
                      activeSwitch={accountSwitch.providerAccountSwitch}
                      onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
                    />
                  </div>
                ) : null}
              </div>

              <div
                data-slot="vibe-board-summary-tools"
                className="flex shrink-0 flex-wrap items-center gap-1.5"
              >
                {!boardSteeringActive ? (
                  <button
                    type="button"
                    data-testid="vibe-board-steer-button"
                    aria-label="Steer Vibe board"
                    onClick={() => setBoardSteerOpen(true)}
                    className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[10px] border border-[var(--line-strong)] bg-background/80 px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/60 hover:bg-background hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <VibeActionIcon action="steer" size="toolbar" />
                    <span>Steer</span>
                  </button>
                ) : null}
                {openQuestionItemCount > 0 ? (
                  <button
                    type="button"
                    data-testid="vibe-board-questions-toggle"
                    aria-pressed={filteringQuestions}
                    title={
                      filteringQuestions
                        ? "Show every item"
                        : "Show only items with an open question"
                    }
                    onClick={() => setQuestionsOnly((prev) => !prev)}
                    className={cn(
                      "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[10px] border px-2.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                      filteringQuestions
                        ? "border-amber-500/50 bg-amber-500/12 text-foreground"
                        : "border-[var(--line-strong)] bg-background/80 text-muted-foreground hover:border-foreground/60 hover:bg-background hover:text-foreground",
                    )}
                  >
                    <MessageCircleQuestionIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>Questions</span>
                    <span className="inline-flex h-4 items-center rounded-full bg-amber-500/20 px-1.5 text-micro font-semibold leading-none tabular-nums text-amber-900 dark:text-amber-100">
                      {openQuestionItemCount}
                    </span>
                  </button>
                ) : null}
                {hasAnyBoardTags || activeTagFilterCount > 0 ? (
                  <button
                    ref={desktopFilterToggleRef}
                    type="button"
                    data-testid="vibe-board-filter-toggle"
                    aria-expanded={desktopFilterOpen}
                    aria-controls="vibe-board-tag-filters"
                    onClick={() => setDesktopFilterOpen((prev) => !prev)}
                    className={cn(
                      "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[10px] border px-2.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                      desktopFilterOpen || activeTagFilterCount > 0
                        ? "border-primary/45 bg-primary/[0.08] text-foreground"
                        : "border-[var(--line-strong)] bg-background/80 text-muted-foreground hover:border-foreground/60 hover:bg-background hover:text-foreground",
                    )}
                  >
                    <TagIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>Filter</span>
                    {activeTagFilterCount > 0 ? (
                      <span className="inline-flex h-4 items-center rounded-full bg-primary px-1.5 text-micro font-semibold leading-none tabular-nums text-primary-foreground">
                        {activeTagFilterCount}
                      </span>
                    ) : null}
                    <ChevronDownIcon
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground transition-transform",
                        desktopFilterOpen && "rotate-180",
                      )}
                      aria-hidden="true"
                    />
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {board ? (
            <VibeBoardSteeringStrip
              environmentId={environmentId}
              steering={boardSteering}
              stopping={stoppingBoardSteer}
              onStop={() => void handleStopBoardSteer()}
            />
          ) : null}

          {/* Collapsible role model & board settings drawer (collapsed by default on desktop and mobile) */}
          {/* Phones: the open panel fills the space below the header and the lanes below are hidden */}
          {board && settingsExpanded ? (
            <div
              id="vibe-board-model-settings"
              ref={settingsScrollRef}
              role={mobileLayout ? "region" : undefined}
              aria-labelledby={mobileLayout ? settingsHeadingId : undefined}
              className="flex min-w-0 flex-col gap-2 border-b border-border/70 bg-muted/25 px-3 py-2 overflow-y-auto max-md:min-h-0 max-md:flex-1 max-md:overscroll-y-contain max-md:pt-0 max-md:scroll-pt-12 md:max-h-[min(42dvh,max(12rem,calc(100dvh-30rem)))] md:shrink-0 md:px-4 2xl:px-5"
            >
              {mobileLayout ? (
                <div
                  data-slot="vibe-board-settings-bar"
                  className="sticky top-0 z-10 -mx-3 flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-background px-3"
                >
                  <h2 id={settingsHeadingId} className="text-xs font-semibold text-foreground">
                    Models &amp; settings
                  </h2>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    aria-label="Collapse models and board settings"
                    className="shrink-0"
                    onClick={collapseModelsSettings}
                  >
                    <ChevronUpIcon className="size-3.5" aria-hidden="true" />
                    <span>Hide</span>
                  </Button>
                </div>
              ) : null}
              <VibeBackgroundLimitNotice environmentId={environmentId} className="shrink-0" />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  {snapshot ? (
                    <span
                      data-slot="vibe-workspace-mode-badge"
                      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/70 bg-background/70 px-2 py-0.5 text-caption font-medium text-muted-foreground"
                    >
                      {snapshot.usesWorktrees ? (
                        <>
                          <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
                          Worktrees
                        </>
                      ) : (
                        <>
                          <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
                          Shared folder
                        </>
                      )}
                    </span>
                  ) : null}

                  {rolePresets.length > 0 ? (
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      <span className="shrink-0 text-caption font-medium text-muted-foreground">
                        Presets
                      </span>
                      {rolePresets.map((preset) => {
                        const matches = matchingRolePreset?.id === preset.id;
                        const ProviderIcon = PROVIDER_ICON_BY_PROVIDER[preset.driverKind];
                        return (
                          <Tooltip key={preset.id}>
                            <TooltipTrigger
                              render={
                                <button
                                  type="button"
                                  aria-pressed={matches}
                                  onClick={() => {
                                    setDraftBuilder(preset.builder);
                                    setDraftAdvisor(preset.advisor);
                                    setDraftReviewer(preset.reviewer);
                                    setDraftRelease(preset.release);
                                    setDraftDeploy(preset.deploy ?? null);
                                  }}
                                  className={cn(
                                    "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                                    matches
                                      ? "border-primary/60 bg-primary/12 text-foreground"
                                      : "border-border/75 bg-background/75 text-muted-foreground hover:border-border hover:text-foreground",
                                  )}
                                />
                              }
                            >
                              {ProviderIcon ? (
                                <ProviderIcon aria-hidden className="size-3 shrink-0" />
                              ) : null}
                              <span>{preset.label}</span>
                            </TooltipTrigger>
                            <TooltipPopup>{preset.description}</TooltipPopup>
                          </Tooltip>
                        );
                      })}
                    </div>
                  ) : null}

                  {mobileLayout && envProviders.length > 0 ? (
                    <ProviderUsageBar
                      environmentId={environmentId}
                      providers={envProviders}
                      activities={[]}
                      selectedModelSelection={
                        vibeSharedRoute(
                          environmentSettings,
                          envProviders,
                          fallbackUsageHeaderTarget.selection,
                        )?.selection ?? fallbackUsageHeaderTarget.selection
                      }
                      detailsSide="bottom"
                      onRefreshProvider={handleRefreshProvider}
                      {...(environmentSettings.chatMode !== "shared-backend"
                        ? {
                            onSwitchUser: handleUsageSwitchUser,
                            renderAccounts: renderUsageAccounts,
                          }
                        : {})}
                      onUseReset={handleUseProviderReset}
                      activeSwitch={accountSwitch.providerAccountSwitch}
                      onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
                    />
                  ) : null}
                </div>

                {!mobileLayout || dirtyRoleCount > 0 ? (
                  <div className="ml-auto flex max-w-full flex-wrap items-center gap-1.5">
                    {dirtyRoleCount > 0 ? (
                      <div className="flex max-w-full flex-wrap items-center gap-1.5 rounded-xl border border-primary/35 bg-primary/10 px-2.5 py-1 text-xs">
                        <span className="font-medium text-foreground">
                          {dirtyRoleCount === 1
                            ? "1 role modified"
                            : `${dirtyRoleCount} roles modified`}
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={applyingModels}
                          className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
                          onClick={revertAllModelDrafts}
                        >
                          <Undo2Icon className="size-3" />
                          Revert
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          disabled={applyingModels}
                          className={cn(VIBE_CARD_INTERACTIVE_CONTROL_CLASS, "px-2.5")}
                          onClick={applyAllModelDrafts}
                        >
                          <CheckIcon className="size-3" />
                          {dirtyRoleCount > 1 ? "Apply all" : "Apply"}
                        </Button>
                      </div>
                    ) : null}
                    {mobileLayout ? null : (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label="Collapse models and board settings"
                        className={cn(
                          VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                          "inline-flex px-1.5 text-muted-foreground hover:text-foreground",
                        )}
                        onClick={collapseModelsSettings}
                      >
                        <ChevronUpIcon className="size-3.5" aria-hidden="true" />
                        <span>Hide</span>
                      </Button>
                    )}
                  </div>
                ) : null}
              </div>

              <div
                data-slot="vibe-role-model-grid"
                className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-4"
              >
                <RoleModelCard
                  environmentId={environmentId}
                  environmentLabel={boardEnvironmentLabel ?? undefined}
                  role="Builder"
                  subtitle="Writes code and implements each item"
                  icon={<HammerIcon className="size-3.5" />}
                  accentClassName="border-sky-500/25 bg-sky-500/10 text-sky-600 dark:text-sky-400"
                  savedSelection={board.modelSelection}
                  draftSelection={draftBuilder}
                  fallbackSelection={projectDefaultSelection}
                  defaultTag="Project default"
                  resetLabel="Reset Builder to project default model"
                  resetIcon="reset"
                  applying={applyingModels}
                  instanceEntries={instanceEntries}
                  envProviders={envProviders}
                  environmentSettings={environmentSettings}
                  activeAccountSwitch={accountSwitch.providerAccountSwitch}
                  onChangeDraft={setDraftBuilder}
                  onApply={() =>
                    void applyModelChanges({
                      modelSelection:
                        draftBuilder !== undefined ? draftBuilder : board.modelSelection,
                    })
                  }
                  onRevert={() => setDraftBuilder(undefined)}
                  onSwitchProviderAccount={requestRoleProviderAccountSwitch("builder")}
                  onSignInAccount={(instanceId) =>
                    void accountSwitch.beginProviderAccountSwitch(instanceId)
                  }
                  addingAccount={claudeAccounts.addingClaudeAccount}
                  onAddAccount={(model) => triggerAddClaudeAccount("builder", model)}
                  onRemoveAccount={claudeAccounts.removeClaudeAccount}
                  onManageAccounts={manageProviderAccounts}
                  onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
                />

                <RoleModelCard
                  environmentId={environmentId}
                  environmentLabel={boardEnvironmentLabel ?? undefined}
                  role="Advisor"
                  subtitle="Guides Builder on start & when grades stall"
                  icon={<CompassIcon className="size-3.5" />}
                  accentClassName="border-violet-500/25 bg-violet-500/10 text-violet-600 dark:text-violet-400"
                  savedSelection={board.advisorModelSelection ?? null}
                  draftSelection={draftAdvisor}
                  fallbackSelection={effectiveBuilderSelection}
                  placeholderLabel="Off — choose advisor model"
                  defaultTag="Off"
                  resetLabel="Turn Advisor off"
                  resetIcon="off"
                  applying={applyingModels}
                  instanceEntries={instanceEntries}
                  envProviders={envProviders}
                  environmentSettings={environmentSettings}
                  activeAccountSwitch={accountSwitch.providerAccountSwitch}
                  onChangeDraft={setDraftAdvisor}
                  onApply={() =>
                    void applyModelChanges({
                      advisorModelSelection:
                        draftAdvisor !== undefined
                          ? draftAdvisor
                          : (board.advisorModelSelection ?? null),
                    })
                  }
                  onRevert={() => setDraftAdvisor(undefined)}
                  onSwitchProviderAccount={requestRoleProviderAccountSwitch("advisor")}
                  onSignInAccount={(instanceId) =>
                    void accountSwitch.beginProviderAccountSwitch(instanceId)
                  }
                  addingAccount={claudeAccounts.addingClaudeAccount}
                  onAddAccount={(model) => triggerAddClaudeAccount("advisor", model)}
                  onRemoveAccount={claudeAccounts.removeClaudeAccount}
                  onManageAccounts={manageProviderAccounts}
                  onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
                />

                <RoleModelCard
                  environmentId={environmentId}
                  environmentLabel={boardEnvironmentLabel ?? undefined}
                  role="Reviewer"
                  subtitle="Independently grades every submitted round"
                  icon={<ShieldCheckIcon className="size-3.5" />}
                  accentClassName="border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                  savedSelection={board.reviewerModelSelection ?? null}
                  draftSelection={draftReviewer}
                  fallbackSelection={effectiveBuilderSelection}
                  defaultTag="Same as Builder"
                  resetLabel="Reset Reviewer to match Builder model"
                  resetIcon="reset"
                  applying={applyingModels}
                  instanceEntries={instanceEntries}
                  envProviders={envProviders}
                  environmentSettings={environmentSettings}
                  activeAccountSwitch={accountSwitch.providerAccountSwitch}
                  onChangeDraft={setDraftReviewer}
                  onApply={() =>
                    void applyModelChanges({
                      reviewerModelSelection:
                        draftReviewer !== undefined
                          ? draftReviewer
                          : (board.reviewerModelSelection ?? null),
                    })
                  }
                  onRevert={() => setDraftReviewer(undefined)}
                  onSwitchProviderAccount={requestRoleProviderAccountSwitch("reviewer")}
                  onSignInAccount={(instanceId) =>
                    void accountSwitch.beginProviderAccountSwitch(instanceId)
                  }
                  addingAccount={claudeAccounts.addingClaudeAccount}
                  onAddAccount={(model) => triggerAddClaudeAccount("reviewer", model)}
                  onRemoveAccount={claudeAccounts.removeClaudeAccount}
                  onManageAccounts={manageProviderAccounts}
                  onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
                />

                <RoleModelCard
                  environmentId={environmentId}
                  environmentLabel={boardEnvironmentLabel ?? undefined}
                  role="Merge"
                  dataRole="release"
                  subtitle="Audits final merges, conflicts & version tags"
                  icon={<RocketIcon className="size-3.5" />}
                  accentClassName="border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                  savedSelection={board.releaseModelSelection ?? null}
                  draftSelection={draftRelease}
                  fallbackSelection={effectiveReviewerSelection}
                  defaultTag="Same as Reviewer"
                  resetLabel="Reset Merge Agent to match Reviewer model"
                  resetIcon="reset"
                  applying={applyingModels}
                  instanceEntries={instanceEntries}
                  envProviders={envProviders}
                  environmentSettings={environmentSettings}
                  activeAccountSwitch={accountSwitch.providerAccountSwitch}
                  onChangeDraft={setDraftRelease}
                  onApply={() =>
                    void applyModelChanges({
                      releaseModelSelection:
                        draftRelease !== undefined
                          ? draftRelease
                          : (board.releaseModelSelection ?? null),
                    })
                  }
                  onRevert={() => setDraftRelease(undefined)}
                  onSwitchProviderAccount={requestRoleProviderAccountSwitch("release")}
                  onSignInAccount={(instanceId) =>
                    void accountSwitch.beginProviderAccountSwitch(instanceId)
                  }
                  addingAccount={claudeAccounts.addingClaudeAccount}
                  onAddAccount={(model) => triggerAddClaudeAccount("release", model)}
                  onRemoveAccount={claudeAccounts.removeClaudeAccount}
                  onManageAccounts={manageProviderAccounts}
                  onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
                />

                <RoleModelCard
                  environmentId={environmentId}
                  environmentLabel={boardEnvironmentLabel ?? undefined}
                  role="Deploy"
                  subtitle="Runs workspace and merge deployments"
                  icon={<CloudUploadIcon className="size-3.5" />}
                  accentClassName="border-teal-500/25 bg-teal-500/10 text-teal-600 dark:text-teal-400"
                  savedSelection={board.deployModelSelection ?? null}
                  draftSelection={draftDeploy}
                  fallbackSelection={board.releaseModelSelection ?? effectiveReviewerSelection}
                  defaultTag="Same as Merge"
                  resetLabel="Reset Deploy Agent to match Merge model"
                  resetIcon="reset"
                  applying={applyingModels}
                  instanceEntries={instanceEntries}
                  envProviders={envProviders}
                  environmentSettings={environmentSettings}
                  activeAccountSwitch={accountSwitch.providerAccountSwitch}
                  onChangeDraft={setDraftDeploy}
                  onApply={() =>
                    void applyModelChanges({
                      deployModelSelection:
                        draftDeploy !== undefined
                          ? draftDeploy
                          : (board.deployModelSelection ?? null),
                    })
                  }
                  onRevert={() => setDraftDeploy(undefined)}
                  onSwitchProviderAccount={requestRoleProviderAccountSwitch("deploy")}
                  onSignInAccount={(instanceId) =>
                    void accountSwitch.beginProviderAccountSwitch(instanceId)
                  }
                  addingAccount={claudeAccounts.addingClaudeAccount}
                  onAddAccount={(model) => triggerAddClaudeAccount("deploy", model)}
                  onRemoveAccount={claudeAccounts.removeClaudeAccount}
                  onManageAccounts={manageProviderAccounts}
                  onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
                />
              </div>

              <VibeBoardFastModeSetting
                key={`fast:${JSON.stringify([environmentId, projectId])}`}
                board={board}
                environmentId={environmentId}
                projectId={projectId}
              />

              <TicketChatModeSetting
                key={JSON.stringify([environmentId, projectId])}
                board={board}
                environmentId={environmentId}
                projectId={projectId}
                settingsScrollRef={settingsScrollRef}
                trailingSlot={
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-foreground">Curated tags</span>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <span
                            tabIndex={0}
                            className="cursor-default rounded-full border border-border/70 bg-muted/40 px-1.5 py-0.5 text-micro font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
                          />
                        }
                      >
                        {board.allowedTags != null
                          ? `Custom (${effectiveAllowedTags.length})`
                          : `Default (${effectiveAllowedTags.length})`}
                      </TooltipTrigger>
                      <TooltipPopup className="max-w-72 leading-snug">
                        {effectiveAllowedTags.join(", ")}
                      </TooltipPopup>
                    </Tooltip>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      aria-label="Manage curated tags"
                      className="h-6.5 shrink-0"
                      onClick={() => setManageTagsOpen(true)}
                    >
                      <TagIcon className="size-3" aria-hidden="true" />
                      Manage tags
                    </Button>
                  </div>
                }
              />
              {snapshot?.usesWorktrees && board.worktreesDir !== undefined ? (
                <VibeWorktreeSettings
                  key={`worktrees:${JSON.stringify([environmentId, projectId])}`}
                  board={board}
                  environmentId={environmentId}
                  projectId={projectId}
                />
              ) : null}
              <VibeHostResourcesSettingsSection
                environmentId={environmentId}
                projectId={projectId}
                hostResources={board.hostResources ?? []}
                deviceLabel={boardEnvironmentLabel ?? undefined}
              />
            </div>
          ) : null}

          {/* Unified board-level alerts and status banners, ordered by severity */}
          {hasBoardAlerts ? (
            <section
              aria-label="Board alerts"
              data-slot="vibe-board-alerts"
              data-testid="vibe-board-alerts"
              className={cn("flex shrink-0 flex-col", settingsExpanded && "max-md:hidden")}
            >
              {/* Priority 0: the scheduler loop is stuck, so no board on this host advances */}
              {schedulerStall ? (
                <VibeSchedulerStallBanner
                  stall={schedulerStall}
                  board={stallBoard}
                  timestampFormat={timestampFormat}
                />
              ) : null}

              {/* Priority 1: Queue hold / merge blocker banner */}
              {showQueueHoldBanner ? (
                <VibeBoardStrip
                  data-testid="vibe-queue-hold-banner"
                  tone={queueHoldTone}
                  icon={<AlertTriangleIcon aria-hidden="true" className="size-4" />}
                  statusLabel="Queue hold"
                  title={queueHoldTitle}
                  titleProps={{ className: "line-clamp-2", title: queueHoldTitle }}
                  detail={
                    <>
                      <div>{queueHoldMessage}</div>
                      {isPriorityMergeBlocker &&
                      !interruptStopUnconfirmed &&
                      blocker?.status === "needs-you" &&
                      blocker.attention ? (
                        <div data-testid="vibe-queue-hold-reason">
                          <span className="font-medium">Stopped: </span>
                          {describeVibeAttention(blocker.attention, blocker).sentence}
                        </div>
                      ) : null}
                    </>
                  }
                  actions={
                    interruptStopUnconfirmed || blocker ? (
                      <VibeBoardStripActions data-testid="vibe-queue-hold-actions">
                        {interruptStopUnconfirmed ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={clearingInterruptHold}
                            className={vibeBoardStripActionClass(queueHoldTone)}
                            onClick={() => void handleClearInterruptHold()}
                          >
                            Confirm stopped & release hold
                          </Button>
                        ) : null}
                        {blocker ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            className={vibeBoardStripActionClass(queueHoldTone)}
                            onClick={(event) => openItem(blocker.itemId, event.currentTarget)}
                          >
                            Open blocker
                          </Button>
                        ) : null}
                        {blocker?.deployRecovery || blocker?.mergeResolution ? (
                          <VibeHoldDecisionControls
                            environmentId={environmentId}
                            item={blocker}
                            variant="banner"
                            slotsFull={slotsFullFor(blocker)}
                            swappableActiveItems={swappableActiveItems}
                            buttonClassName={vibeBoardStripActionClass(queueHoldTone)}
                          />
                        ) : null}
                      </VibeBoardStripActions>
                    ) : null
                  }
                >
                  {interruptStopUnconfirmed && unconfirmedInterruptThreads.length > 0 ? (
                    <div
                      role="group"
                      aria-label="Interrupted chats"
                      className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 pl-6"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "shrink-0 font-medium",
                          isPriorityMergeBlocker
                            ? "text-rose-900/75 dark:text-rose-200/80"
                            : "text-amber-900/75 dark:text-amber-200/80",
                        )}
                      >
                        Interrupted chats:
                      </span>
                      {unconfirmedInterruptThreads.map(({ threadId, title, roleSuffix }) => (
                        <Link
                          key={threadId}
                          to="/$environmentId/$threadId"
                          params={buildThreadRouteParams(scopeThreadRef(environmentId, threadId))}
                          className={cn(
                            "relative inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border px-2 py-0.5 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9",
                            isPriorityMergeBlocker
                              ? "border-rose-500/35 bg-rose-500/10 text-rose-950 hover:bg-rose-500/20 dark:border-rose-400/35 dark:bg-rose-400/15 dark:text-rose-100 dark:hover:bg-rose-400/25"
                              : "border-amber-500/35 bg-amber-500/10 text-amber-950 hover:bg-amber-500/20 dark:border-amber-400/35 dark:bg-amber-400/15 dark:text-amber-100 dark:hover:bg-amber-400/25",
                          )}
                        >
                          <span className="min-w-0 truncate">{title}</span>
                          {roleSuffix ? (
                            <span className="shrink-0 opacity-80">{roleSuffix}</span>
                          ) : null}
                          <ExternalLinkIcon
                            aria-hidden="true"
                            className="size-3 shrink-0 opacity-75"
                          />
                        </Link>
                      ))}
                    </div>
                  ) : null}
                </VibeBoardStrip>
              ) : null}

              {/* Priority 2: Actionable board alert banner when items need attention */}
              {showAttentionBanner && leadAttention?.attention ? (
                <VibeBoardStrip
                  data-testid="vibe-board-attention-banner"
                  tone="amber"
                  icon={<AlertTriangleIcon aria-hidden="true" className="size-4" />}
                  statusLabel="Board attention"
                  title={describeVibeAttention(leadAttention.attention, leadAttention).sentence}
                  detail={attentionDetail}
                  detailFullText={attentionDetail}
                  actions={
                    <VibeBoardStripActions>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className={vibeBoardStripActionClass("amber")}
                        onClick={(event) => openItem(leadAttention.itemId, event.currentTarget)}
                      >
                        Inspect item
                      </Button>
                    </VibeBoardStripActions>
                  }
                />
              ) : null}

              {finishedWorktrees ? (
                <VibeBoardStrip
                  data-testid="vibe-board-finished-worktrees"
                  tone="amber"
                  icon={<HardDriveIcon aria-hidden="true" className="size-4" />}
                  statusLabel="Finished worktrees"
                  title={describeVibeFinishedWorktrees(finishedWorktrees)}
                  titleProps={{ className: "tabular-nums" }}
                  actions={
                    <VibeBoardStripActions>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className={vibeBoardStripActionClass("amber")}
                        onClick={() => setCleanupDialogOpen(true)}
                      >
                        See why
                      </Button>
                    </VibeBoardStripActions>
                  }
                />
              ) : null}

              {/* Priority 3: Actionable release banner when passed worktree items await approval */}
              {showReleaseBanner ? (
                <VibeBoardStrip
                  data-testid="vibe-board-release-banner"
                  tone="emerald"
                  icon={<RocketIcon aria-hidden="true" className="size-4" />}
                  statusLabel="Ready to merge"
                  title={
                    readyToReleaseItems.length === 1
                      ? readyToReleaseItems[0]?.skipReview
                        ? "Review skipped and ready to merge."
                        : "Passed review and ready to merge."
                      : readyToReleaseItems.every((entry) => entry.skipReview === true)
                        ? `${readyToReleaseItems.length} items skipped review and are ready to merge.`
                        : readyToReleaseItems.some((entry) => entry.skipReview === true)
                          ? `${readyToReleaseItems.length} items are staged and ready to merge.`
                          : `${readyToReleaseItems.length} items passed review and are ready to merge.`
                  }
                  detail={soleReadyTitle}
                  detailFullText={soleReadyTitle}
                  actions={
                    <VibeBoardStripActions>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className={vibeBoardStripActionClass("emerald")}
                        onClick={() => openReleaseDialog("current")}
                      >
                        Review changes
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        disabled={quickShipping}
                        className={VIBE_DETAIL_ACTION_CONTROL_CLASS}
                        onClick={() => void handleQuickShipAll()}
                      >
                        <RocketIcon aria-hidden="true" className="size-3" />
                        {quickShipping ? "Merging…" : "Approve & Merge"}
                      </Button>
                    </VibeBoardStripActions>
                  }
                />
              ) : null}

              {/* Priority 4: Calm post-repair deploy strip when a failed deploy's fix merged without queueing a deploy */}
              {showRepairedDeployBanner && repairedDeployBanner && repairedDeployLabel ? (
                <VibeBoardStrip
                  data-testid="vibe-board-repaired-deploy-banner"
                  tone="emerald"
                  icon={<CloudUploadIcon aria-hidden="true" className="size-4" />}
                  statusLabel="Fix merged"
                  title="Fix merged. Deploy when you're ready."
                  detail={
                    <>
                      <span>{repairedDeployLabel}</span>
                      {repairedDeployBanner.targetRelease.baseBranch ? (
                        <>
                          {" · deploys current "}
                          <RedactedInlineText
                            text={repairedDeployBanner.targetRelease.baseBranch}
                          />
                        </>
                      ) : null}
                      {repairedDeployBanner.pendingTargetCount > 1
                        ? ` · +${repairedDeployBanner.pendingTargetCount - 1} other ${
                            repairedDeployBanner.pendingTargetCount - 1 === 1 ? "target" : "targets"
                          }`
                        : null}
                    </>
                  }
                  actions={
                    <VibeBoardStripActions>
                      {repairedDeployCanDeploy ? (
                        <Button
                          type="button"
                          size="xs"
                          disabled={repairedDeployBusy}
                          aria-busy={repairedDeployBusy || undefined}
                          aria-label={
                            repairedDeployBusy
                              ? `Queueing deploy ${repairedDeployLabel}`
                              : `Deploy ${repairedDeployLabel}`
                          }
                          className={VIBE_DETAIL_ACTION_CONTROL_CLASS}
                          onClick={() =>
                            void handleManualDeployRelease(repairedDeployBanner.targetRelease)
                          }
                        >
                          {repairedDeployBusy ? (
                            <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />
                          ) : (
                            <CloudUploadIcon aria-hidden="true" className="size-3" />
                          )}
                          {repairedDeployBusy ? "Queueing…" : "Deploy"}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className={vibeBoardStripActionClass("emerald")}
                          onClick={() => openReleaseDialog("deploy")}
                        >
                          Open deployments
                        </Button>
                      )}
                    </VibeBoardStripActions>
                  }
                />
              ) : null}
            </section>
          ) : null}

          <div className={cn("contents", settingsExpanded && "max-md:hidden")}>
            {snapshot?.hostResources &&
            snapshot.hostResources.length > 0 &&
            (board?.hostResources?.length ?? 0) > 0 ? (
              <VibeHostResourcesStrip
                environmentId={environmentId}
                projectId={projectId}
                resources={snapshot.hostResources}
                enabledResources={board?.hostResources ?? []}
                deviceLabel={boardEnvironmentLabel ?? undefined}
                onSelectItem={(itemId) => openItem(itemId)}
              />
            ) : null}

            {/* Filterable & editable tag bar (collapsible drawer + active strip on desktop, popup dialog on mobile) */}
            {snapshot ? (
              <VibeTagFilterBar
                environmentId={environmentId}
                projectId={projectId}
                items={snapshot.items}
                filteredCount={filteredItems.length}
                tagStyles={board?.tagStyles}
                allowedTags={board?.allowedTags}
                filter={tagFilter}
                onChangeFilter={setTagFilter}
                onOpenManageTags={() => setManageTagsOpen(true)}
                desktopOpen={desktopFilterOpen}
                onDesktopOpenChange={setDesktopFilterOpen}
                desktopToggleRef={desktopFilterToggleRef}
                mobilePopupOpen={mobileTagFilterOpen}
                onMobilePopupOpenChange={setMobileTagFilterOpen}
              />
            ) : null}
          </div>

          {/* Mobile column switcher */}
          {snapshot ? (
            <div
              ref={mobileTabStripRef}
              role="tablist"
              aria-label="Board columns"
              onKeyDown={(event) => {
                const keys = mobileColumnTabs.map((tab) => tab.key);
                const current = keys.indexOf(effectiveMobileColumn);
                let next: MobileColumnKey | undefined;
                switch (event.key) {
                  case "ArrowRight":
                  case "ArrowLeft": {
                    const direction = event.key === "ArrowRight" ? 1 : -1;
                    next = keys[(current + direction + keys.length) % keys.length];
                    break;
                  }
                  case "Home":
                    next = keys[0];
                    break;
                  case "End":
                    next = keys.at(-1);
                    break;
                }
                if (!next) return;
                event.preventDefault();
                selectMobileColumn(next);
                document.getElementById(`${columnId}-tab-${next}`)?.focus();
              }}
              className={cn(
                "flex shrink-0 flex-nowrap items-center gap-1.5 overflow-x-auto overflow-y-hidden overscroll-x-contain overscroll-y-none touch-pan-x border-b border-border/80 bg-background px-3 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:hidden",
                settingsExpanded && "max-md:hidden",
              )}
            >
              {mobileColumnTabs.map((tab) => {
                const active = effectiveMobileColumn === tab.key;
                const isInProgress = tab.key === "in-progress";
                return (
                  <button
                    key={tab.key}
                    ref={active ? activeColumnFocus : undefined}
                    type="button"
                    role="tab"
                    id={`${columnId}-tab-${tab.key}`}
                    aria-selected={active}
                    aria-label={isInProgress ? `${tab.label}, ${inProgressDescription}` : undefined}
                    title={isInProgress ? inProgressDescription : undefined}
                    aria-controls={`${columnId}-panel-${tab.key}`}
                    tabIndex={active ? 0 : -1}
                    onClick={() => selectMobileColumn(tab.key)}
                    className={cn(
                      "relative inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-xs font-medium transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9",
                      active
                        ? tab.warn
                          ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                          : "bg-primary text-primary-foreground"
                        : tab.warn
                          ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
                          : "bg-muted/60 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {tab.routing ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          active ? "bg-primary-foreground/90" : "bg-sky-500",
                        )}
                      />
                    ) : null}
                    <span>{tab.label}</span>
                    <span
                      className={cn(
                        "tabular-nums text-caption",
                        active ? "text-current/90" : "text-current/70",
                      )}
                    >
                      {isInProgress ? (
                        <VibeWorkingCount
                          {...inProgressCounts}
                          // Yellow can't be read on the selected tab's gold.
                          waitingClassName={active ? "text-inherit" : undefined}
                        />
                      ) : (
                        tab.count
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {/* Board columns wrapped in shared DndContext so in-progress & in-review items can be dragged back to Queue */}
          <DndContext
            sensors={sensors}
            collisionDetection={collisionDetection}
            measuring={DRAG_MEASURING}
            onDragStart={handleDragStart}
            onDragCancel={() => setDraggingItemId(null)}
            onDragEnd={handleBoardDragEnd}
          >
            <div
              className={cn(
                "flex min-h-0 min-w-0 flex-1 gap-3 bg-muted/[0.14] max-md:flex-[1_0_auto] max-md:p-0 md:min-h-64 md:overflow-x-auto dark:bg-background md:gap-4 md:p-5",
                settingsExpanded && "max-md:hidden",
              )}
            >
              {!snapshot ? (
                boardLoadError ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
                    <div className="flex size-10 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400">
                      <AlertTriangleIcon className="size-5" />
                    </div>
                    <div className="w-full min-w-0 max-w-md space-y-1">
                      <p className="text-sm font-semibold text-foreground">
                        Could not load Vibe board
                      </p>
                      <p className="wrap-anywhere text-xs leading-relaxed text-muted-foreground">
                        {boardLoadError}
                        {/[.!?]$/.test(boardLoadError.trim()) ? "" : "."} Either this app or the
                        host running this project may need an update. Make sure both are updated and
                        connected.
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => refreshBoard()}
                    >
                      <RotateCcwIcon className="size-3.5" />
                      Retry
                    </Button>
                  </div>
                ) : (boardLiveData.status === "unreachable" ||
                    boardLiveData.status === "waiting") &&
                  boardConnectionCopy ? (
                  <VibeConnectionState
                    status={boardLiveData.status}
                    copy={boardConnectionCopy}
                    onRetry={retryBoardConnection}
                    onConnections={openConnectionSettings}
                  />
                ) : (
                  <div
                    role="status"
                    className="flex flex-1 items-center justify-center text-sm text-muted-foreground"
                  >
                    Loading Vibe board…
                  </div>
                )
              ) : (
                <>
                  {/* Queue column (sortable + droppable target for active items) */}
                  <QueueDropColumn
                    search={laneSearch("Queue", columns.queued)}
                    hidden={effectiveMobileColumn !== "queue"}
                    panelProps={columnPanelProps("queue")}
                    draggingActiveItem={draggingActiveItem}
                    dropHint={
                      autoDequeue
                        ? "Drop here to stop & return to Queue (switches to Manual)"
                        : "Drop here to move back to Queue"
                    }
                    header={
                      <>
                        <div
                          data-slot="vibe-queue-column-header"
                          className={cn(LANE_HEADER_CLASS, "border-border/70")}
                        >
                          <div className="contents min-w-0 items-center gap-2 md:flex">
                            {bulkToggle("queue")}
                            <span className="hidden size-2 shrink-0 rounded-full bg-muted-foreground/60 md:inline" />
                            <span className="hidden text-xs font-semibold tracking-tight text-foreground md:inline">
                              Queue
                            </span>
                            <span className="hidden rounded-full bg-muted/80 px-2 py-0.5 text-caption font-medium tabular-nums text-muted-foreground md:inline">
                              {columns.queued.length}
                            </span>
                            {scheduledQueuedCount > 0 ? (
                              <span
                                data-slot="vibe-queue-scheduled-count"
                                title="Scheduled tickets are held out of automatic dequeue until their scheduled time arrives"
                                className="hidden items-center gap-1 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 text-micro font-medium tabular-nums text-indigo-700 md:inline-flex dark:text-indigo-300"
                              >
                                <ClockIcon className="size-2.5 shrink-0" aria-hidden="true" />
                                {scheduledQueuedCount}
                              </span>
                            ) : null}
                          </div>
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label="Add item to queue"
                                  className="-my-1 -mr-1 hidden text-muted-foreground hover:text-foreground md:inline-flex"
                                  onClick={() => setCreateOpen(true)}
                                />
                              }
                            >
                              <PlusIcon className="size-3.5" />
                            </TooltipTrigger>
                            <TooltipPopup>Add item to queue</TooltipPopup>
                          </Tooltip>
                          <VibeLaneSearchField />
                          <div className="flex min-w-0 basis-full flex-wrap items-center gap-1.5">
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <button
                                    type="button"
                                    role="switch"
                                    aria-checked={autoDequeue}
                                    aria-label="Toggle automatic dequeue"
                                    onClick={() =>
                                      void updateBoard({
                                        environmentId,
                                        input: { projectId, autoDequeue: !autoDequeue },
                                      })
                                    }
                                    className={cn(
                                      VIBE_LANE_MODE_TOGGLE_BASE_CLASS,
                                      autoDequeue
                                        ? VIBE_LANE_MODE_TOGGLE_AUTO_CLASS
                                        : VIBE_LANE_MODE_TOGGLE_MANUAL_CLASS,
                                    )}
                                  />
                                }
                              >
                                {autoDequeue ? (
                                  <SparklesIcon className="size-2.5 shrink-0" aria-hidden="true" />
                                ) : (
                                  <PlayIcon className="size-2.5 shrink-0" aria-hidden="true" />
                                )}
                                {autoDequeue ? "Auto-dequeue" : "Manual dequeue"}
                              </TooltipTrigger>
                              <TooltipPopup>
                                {autoDequeue
                                  ? "Auto-dequeue is on: queued items start automatically as agent slots open. Click for manual dequeue."
                                  : "Manual dequeue: queued items wait until you click Start or drag them into In progress. Click to re-enable auto-dequeue."}
                              </TooltipPopup>
                            </Tooltip>
                            {/* Older servers never send the field, and could not keep a time. */}
                            {!autoDequeue && board?.autoDequeueResumesAt !== undefined ? (
                              <VibeAutoDequeueTimer
                                resumesAt={board.autoDequeueResumesAt}
                                onSave={handleSaveAutoDequeueTime}
                                className={cn(
                                  VIBE_LANE_MODE_TOGGLE_BASE_CLASS,
                                  VIBE_LANE_MODE_TOGGLE_MANUAL_CLASS,
                                )}
                              />
                            ) : null}
                            <Button
                              type="button"
                              size="xs"
                              data-testid="vibe-queue-mobile-new-item"
                              className={cn(
                                "ml-auto h-6 rounded-full px-2.5 text-caption sm:text-caption md:hidden",
                                VIBE_LANE_HEADER_LABEL_ONLY_CLASS,
                              )}
                              onClick={() => setCreateOpen(true)}
                            >
                              <PlusIcon className="size-3" aria-hidden="true" />
                              New item
                            </Button>
                          </div>
                        </div>
                        {bulkBar("queue")}
                      </>
                    }
                  >
                    {!autoDequeue ? (
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.07] px-2.5 py-1.5 text-caption text-amber-900 dark:text-amber-200 md:hidden">
                        <span>
                          {blocker || pendingInterrupts
                            ? "Manual dequeue is on"
                            : "Manual dequeue — tap Start on an item"}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void updateBoard({
                              environmentId,
                              input: { projectId, autoDequeue: true },
                            })
                          }
                          className="shrink-0 font-semibold text-amber-800 underline underline-offset-2 dark:text-amber-200"
                        >
                          Auto-dequeue
                        </button>
                      </div>
                    ) : null}
                    {failedAutoIntakeRuns.length > 0 ? (
                      <section
                        aria-label="Failed Auto-route requests"
                        data-slot="vibe-failed-auto-intake-list"
                        className="flex flex-col gap-2"
                      >
                        {failedAutoIntakeRuns.map((run) => (
                          <VibeFailedAutoIntakeCard
                            key={run.intakeId}
                            environmentId={environmentId}
                            run={run}
                            retrying={retryingIntakeIds.has(run.intakeId)}
                            dismissing={dismissingIntakeIds.has(run.intakeId)}
                            onRetry={() => void handleRetryFailedAutoIntake(run)}
                            onEditRetry={() => handleEditFailedAutoIntake(run)}
                            onDismiss={() => void handleDismissFailedAutoIntake(run)}
                          />
                        ))}
                      </section>
                    ) : null}
                    {activeAutoIntakes.length > 0 || queuedAutoIntakeRuns.length > 0 ? (
                      <section
                        aria-label="Active Auto-route requests"
                        data-slot="vibe-auto-intake-list"
                        className="flex flex-col gap-2"
                      >
                        {activeAutoIntakes.map((intake) => {
                          const matchingRun =
                            runningAutoIntakeRunsByThreadId.get(intake.threadId) ?? null;
                          const cancelKey = activeAutoIntakeCancelKey(intake, matchingRun);
                          return (
                            <VibeLiveAutoIntakeCard
                              key={`${environmentId}:${intake.threadId}:${matchingRun?.intakeId ?? ""}:${intake.activeTurnId ?? ""}`}
                              onSteer={async (activeTurnId, message) => {
                                const result = await steerAutoIntake({
                                  environmentId,
                                  input: {
                                    projectId,
                                    threadId: intake.threadId,
                                    activeTurnId: TurnId.make(activeTurnId),
                                    message,
                                  },
                                });
                                if (result._tag === "Failure")
                                  throw squashAtomCommandFailure(result);
                              }}
                              environmentId={environmentId}
                              threadId={intake.threadId}
                              run={matchingRun}
                              cancelling={
                                cancellingIntakeKeys.has(cancelKey) ||
                                matchingRun?.status === "cancelled"
                              }
                              onCancel={() => void handleCancelAutoIntake(intake, matchingRun)}
                            />
                          );
                        })}
                        {queuedAutoIntakeRuns.map((run) => (
                          <VibeQueuedAutoIntakeCard
                            key={run.intakeId}
                            environmentId={environmentId}
                            run={run}
                            cancelling={dismissingIntakeIds.has(run.intakeId)}
                            onCancel={() => void handleDismissFailedAutoIntake(run)}
                          />
                        ))}
                      </section>
                    ) : null}
                    <VibeLaneMatches items={columns.queued}>
                      {(shown, query) => (
                        <SortableContext
                          items={queuedItemIds}
                          strategy={verticalListSortingStrategy}
                        >
                          <WindowedCards
                            key={projectId}
                            items={shown}
                            active={laneShown("queue")}
                            pinned={pinnedCards}
                          >
                            {(item) => (
                              <SortableQueuedCard
                                {...cardData(item)}
                                actions={cardActions}
                                isFirst={item === columns.queued[0]}
                                isLast={item === columns.queued.at(-1)}
                                reorderLocked={query !== ""}
                                holdMessage={heldByBlocker(item) ? namedHoldMessage : null}
                                busy={pendingItemIds.has(item.itemId)}
                                capacityLabel={slotsFull ? capacityLabel : null}
                                swapOptions={slotsFull ? swappableActiveItems : NO_SWAP_OPTIONS}
                                addSlotOffer={addSlotOffer}
                                stuckWait={
                                  isVibeItemWaiting(item) ? stuckWaits.get(item.itemId) : undefined
                                }
                                bulkSelected={bulk.selectedIn("queue", item.itemId)}
                              />
                            )}
                          </WindowedCards>
                        </SortableContext>
                      )}
                    </VibeLaneMatches>
                    <VibeLaneNoMatches />
                    {columns.queued.length === 0 &&
                    activeAutoIntakes.length === 0 &&
                    queuedAutoIntakeRuns.length === 0 ? (
                      <ColumnEmptyState
                        icon={<InboxIcon className="size-4" />}
                        title="Queue is empty"
                        description="Add tasks here or drag an active item back to reprioritize."
                        action={
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => setCreateOpen(true)}
                          >
                            <PlusIcon className="size-3" />
                            New item
                          </Button>
                        }
                      />
                    ) : null}
                  </QueueDropColumn>

                  {/* Needs you / Cancelled column (only when non-empty) */}
                  {columns.needsYou.length > 0 ? (
                    <VibeSearchableLane
                      {...laneSearch(
                        attentionItems.length > 0 ? "Needs you" : "Cancelled",
                        columns.needsYou,
                      )}
                      {...columnPanelProps("needs-you")}
                      className={cn(
                        "flex min-w-0 flex-1 flex-col md:min-w-[15rem] md:rounded-2xl md:border md:shadow-2xs",
                        attentionItems.length > 0
                          ? "md:border-amber-500/35 md:bg-amber-500/[0.04]"
                          : "md:border-border/70 md:bg-muted/20",
                        effectiveMobileColumn !== "needs-you" && "max-md:hidden",
                      )}
                    >
                      <div
                        className={cn(
                          LANE_HEADER_CLASS,
                          attentionItems.length > 0 ? "border-amber-500/25" : "border-border/70",
                        )}
                      >
                        <div className="flex items-center gap-2">
                          {bulkToggle("needs-you")}
                          {attentionItems.length > 0 ? (
                            <span className="hidden size-2 rounded-full bg-amber-500 md:inline" />
                          ) : null}
                          <span
                            className={cn(
                              "hidden text-xs font-semibold tracking-tight md:inline",
                              attentionItems.length > 0
                                ? "text-amber-800 dark:text-amber-300"
                                : "text-muted-foreground",
                            )}
                          >
                            {attentionItems.length > 0 ? "Needs you" : "Cancelled"}
                          </span>
                          <span
                            className={cn(
                              "hidden rounded-full px-2 py-0.5 text-caption font-medium tabular-nums md:inline",
                              attentionItems.length > 0
                                ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
                                : "bg-muted text-muted-foreground",
                            )}
                          >
                            {attentionItems.length > 0
                              ? attentionItems.length
                              : cancelledItems.length}
                          </span>
                        </div>
                        <VibeLaneSearchField />
                      </div>
                      {bulkBar("needs-you")}
                      <VibeLaneBody className={COLUMN_BODY_CLASS}>
                        <VibeLaneMatches items={attentionItems}>
                          {(shown) => (
                            <WindowedCards
                              key={projectId}
                              items={shown}
                              active={laneShown("needs-you")}
                              windowed={false}
                            >
                              {(item) => {
                                const acceptEligible = canAcceptBoardItem(item);
                                return (
                                  <DraggableActiveCard
                                    mergeHold={canHoldMerges ? cardActions.mergeHold : undefined}
                                    mergeGroup={canGroupMerges ? cardActions.mergeGroup : undefined}
                                    environmentId={environmentId}
                                    item={item}
                                    latestNote={selectVibeCardNote(notesByItem.get(item.itemId))}
                                    latestReview={reviewsByItem.get(item.itemId)?.at(-1)}
                                    recentReleases={recentReleases}
                                    workflowChats={resolveVibeItemWorkflowChats({
                                      item,
                                      reviews: reviewsByItem.get(item.itemId),
                                      recentReleases,
                                    })}
                                    tagStyles={board?.tagStyles}
                                    selected={selectedItemId === item.itemId}
                                    canAcceptToDone={acceptEligible}
                                    onSelect={(event) => openItem(item.itemId, event.currentTarget)}
                                    onRetry={() => void handleRetryItem(item)}
                                    retryPending={pendingItemIds.has(item.itemId)}
                                    onSwitchModel={
                                      itemRoleModelConfig
                                        ? (trigger) => openSwitchModel(item, trigger)
                                        : undefined
                                    }
                                    onSteer={(message, attachments) =>
                                      handleSteerItem(item, message, attachments)
                                    }
                                    roleModelConfig={itemRoleModelConfig}
                                    scheduleNowMs={cardClock(item)}
                                    bulkSelected={bulk.selectedIn("needs-you", item.itemId)}
                                    onBulkToggle={bulk.toggle}
                                    mobileActions={
                                      acceptEligible
                                        ? [acceptCardAction(() => setPendingDoneDropItem(item))]
                                        : undefined
                                    }
                                  />
                                );
                              }}
                            </WindowedCards>
                          )}
                        </VibeLaneMatches>
                        <VibeLaneMatches items={cancelledItems}>
                          {(shown) =>
                            shown.length > 0 ? (
                              <section
                                aria-label="Cancelled items"
                                className="flex flex-col gap-2.5"
                              >
                                {attentionItems.length > 0 ? (
                                  <h3 className="text-xs font-medium text-muted-foreground">
                                    Cancelled ({shown.length})
                                  </h3>
                                ) : null}
                                <WindowedCards
                                  key={projectId}
                                  items={shown}
                                  active={laneShown("needs-you")}
                                  pinned={pinnedCards}
                                >
                                  {(item) => (
                                    <BoardListCard
                                      {...cardData(item)}
                                      actions={cardActions}
                                      canRetry
                                      retryPending={pendingItemIds.has(item.itemId)}
                                      bulkSelected={bulk.selectedIn("needs-you", item.itemId)}
                                    />
                                  )}
                                </WindowedCards>
                              </section>
                            ) : null
                          }
                        </VibeLaneMatches>
                        <VibeLaneNoMatches />
                      </VibeLaneBody>
                    </VibeSearchableLane>
                  ) : null}

                  {/* In progress (draggable back to Queue; droppable from Queue to start/swap) */}
                  <InProgressDropColumn
                    search={laneSearch("In progress", columns.inProgress)}
                    hidden={effectiveMobileColumn !== "in-progress"}
                    panelProps={columnPanelProps("in-progress")}
                    draggingQueuedItem={canDropDraggedQueuedToInProgress}
                    dropHint={inProgressDropHint}
                    header={
                      <div className={cn(LANE_HEADER_CLASS, "border-border/70")}>
                        <div className="hidden items-center gap-2 md:flex">
                          <span className="size-2 rounded-full bg-sky-500" />
                          <span className="text-xs font-semibold tracking-tight text-foreground">
                            In progress
                          </span>
                          <Tooltip>
                            <TooltipTrigger
                              render={<span />}
                              tabIndex={0}
                              data-slot="vibe-in-progress-count"
                              className="shrink-0 whitespace-nowrap rounded-full bg-muted/80 px-2 py-0.5 text-caption font-medium tabular-nums text-muted-foreground"
                            >
                              <VibeWorkingCount {...inProgressCounts} />
                              <span className="sr-only">{inProgressDescription}</span>
                            </TooltipTrigger>
                            <TooltipPopup>{inProgressDescription}</TooltipPopup>
                          </Tooltip>
                        </div>
                        <VibeLaneSearchField />
                      </div>
                    }
                  >
                    <VibeLaneMatches items={columns.inProgress}>
                      {(shown) => (
                        <WindowedCards
                          key={projectId}
                          items={shown}
                          active={laneShown("in-progress")}
                          windowed={false}
                        >
                          {(item) => {
                            const hasKnownStatus = isKnownVibeItemStatus(item.status);
                            const acceptEligible = canAcceptBoardItem(item);
                            const canClearWait =
                              item.status === "waiting-merge" &&
                              vibeItemWait(item)?.state !== "ready";
                            const stuckWait = stuckWaits.get(item.itemId);
                            const unblockLabel = stuckWait
                              ? vibeUnblockLabel(item, stuckWait)
                              : null;
                            return (
                              <DraggableActiveCard
                                mergeHold={canHoldMerges ? cardActions.mergeHold : undefined}
                                mergeGroup={canGroupMerges ? cardActions.mergeGroup : undefined}
                                environmentId={environmentId}
                                item={item}
                                latestNote={selectVibeCardNote(notesByItem.get(item.itemId))}
                                latestReview={reviewsByItem.get(item.itemId)?.at(-1)}
                                recentReleases={recentReleases}
                                workflowChats={resolveVibeItemWorkflowChats({
                                  item,
                                  reviews: reviewsByItem.get(item.itemId),
                                  recentReleases,
                                })}
                                tagStyles={board?.tagStyles}
                                selected={selectedItemId === item.itemId}
                                canAcceptToDone={acceptEligible}
                                onSelect={(event) => openItem(item.itemId, event.currentTarget)}
                                onRetry={
                                  item.computerWait ? () => void handleRetryItem(item) : undefined
                                }
                                retryPending={pendingItemIds.has(item.itemId)}
                                onClearMergeWait={
                                  canClearWait ? () => void handleClearMergeWait(item) : undefined
                                }
                                clearMergeWaitDisabled={pendingItemIds.has(item.itemId)}
                                stuckWait={stuckWait}
                                onUnblock={cardActions.unblock}
                                onStop={
                                  hasKnownStatus ? () => void handleStopActiveItem(item) : undefined
                                }
                                stopDisabled={pendingItemIds.has(item.itemId)}
                                stopTooltip={
                                  autoDequeue
                                    ? "Stop and return to queue (switches dequeue to Manual so Auto won't start another item)"
                                    : "Stop and return to queue"
                                }
                                onSteer={
                                  hasKnownStatus
                                    ? (message, attachments) =>
                                        handleSteerItem(item, message, attachments)
                                    : undefined
                                }
                                roleModelConfig={itemRoleModelConfig}
                                scheduleNowMs={cardClock(item)}
                                mobileActions={[
                                  ...(stuckWait && unblockLabel
                                    ? [
                                        {
                                          id: "unblock",
                                          label: unblockLabel,
                                          icon: (
                                            <VibeUnblockIcon stuck={stuckWait} className="size-4" />
                                          ),
                                          disabled: stuckWait.pending,
                                          onSelect: () => handleUnblock(stuckWait),
                                        },
                                      ]
                                    : []),
                                  ...(canClearWait
                                    ? [
                                        {
                                          id: "clear-merge-wait",
                                          label: vibeEndWaitLabel(vibeItemWait(item)),
                                          icon: <PlayIcon className="size-4" />,
                                          disabled: pendingItemIds.has(item.itemId),
                                          onSelect: () => void handleClearMergeWait(item),
                                        },
                                      ]
                                    : []),
                                  ...(hasKnownStatus
                                    ? [
                                        {
                                          id: "return-queue",
                                          label: "Stop & return to queue",
                                          icon: <Undo2Icon className="size-4" />,
                                          disabled: pendingItemIds.has(item.itemId),
                                          onSelect: () => void handleStopActiveItem(item),
                                        },
                                      ]
                                    : []),
                                  ...(acceptEligible
                                    ? [
                                        {
                                          ...acceptCardAction(() => setPendingDoneDropItem(item)),
                                          separatorBefore: true,
                                        },
                                      ]
                                    : []),
                                ]}
                              />
                            );
                          }}
                        </WindowedCards>
                      )}
                    </VibeLaneMatches>
                    <VibeLaneNoMatches />
                    {columns.inProgress.length === 0 ? (
                      <ColumnEmptyState
                        icon={<HammerIcon className="size-4" />}
                        title="No active builders"
                        description={
                          blocker || pendingInterrupts
                            ? queueHoldMessage
                            : !isSchedulerEnabled
                              ? "Board is paused. Resume the board to start queued items automatically."
                              : autoDequeue
                                ? "Queued items start automatically while the board is enabled."
                                : "Manual dequeue is on — click Start on a queued item or drag it here."
                        }
                      />
                    ) : null}
                  </InProgressDropColumn>

                  {/* In review (draggable back to Queue) */}
                  <VibeSearchableLane
                    {...laneSearch("In review", columns.inReview)}
                    {...columnPanelProps("in-review")}
                    className={cn(
                      "flex min-w-0 flex-1 flex-col md:min-w-[15rem] md:rounded-2xl md:border md:border-border/75 md:bg-card/60 md:shadow-2xs md:dark:bg-card/45",
                      effectiveMobileColumn !== "in-review" && "max-md:hidden",
                    )}
                  >
                    <div className={cn(LANE_HEADER_CLASS, "border-border/70")}>
                      <div className="hidden items-center gap-2 md:flex">
                        <span className="size-2 rounded-full bg-violet-500" />
                        <span className="text-xs font-semibold tracking-tight text-foreground">
                          In review
                        </span>
                        <span className="rounded-full bg-muted/80 px-2 py-0.5 text-caption font-medium tabular-nums text-muted-foreground">
                          {columns.inReview.length}
                        </span>
                      </div>
                      <VibeLaneSearchField />
                    </div>
                    <VibeLaneBody className={COLUMN_BODY_CLASS}>
                      <VibeLaneMatches items={columns.inReview}>
                        {(shown) => (
                          <WindowedCards
                            key={projectId}
                            items={shown}
                            active={laneShown("in-review")}
                            windowed={false}
                          >
                            {(item) => {
                              const acceptEligible = canAcceptBoardItem(item);
                              const stuckWait = stuckWaits.get(item.itemId);
                              const unblockLabel = stuckWait
                                ? vibeUnblockLabel(item, stuckWait)
                                : null;
                              return (
                                <DraggableActiveCard
                                  mergeHold={canHoldMerges ? cardActions.mergeHold : undefined}
                                  mergeGroup={canGroupMerges ? cardActions.mergeGroup : undefined}
                                  environmentId={environmentId}
                                  item={item}
                                  latestNote={selectVibeCardNote(notesByItem.get(item.itemId))}
                                  latestReview={reviewsByItem.get(item.itemId)?.at(-1)}
                                  recentReleases={recentReleases}
                                  workflowChats={resolveVibeItemWorkflowChats({
                                    item,
                                    reviews: reviewsByItem.get(item.itemId),
                                    recentReleases,
                                  })}
                                  tagStyles={board?.tagStyles}
                                  selected={selectedItemId === item.itemId}
                                  canAcceptToDone={acceptEligible}
                                  onSelect={(event) => openItem(item.itemId, event.currentTarget)}
                                  onRetry={
                                    item.computerWait ? () => void handleRetryItem(item) : undefined
                                  }
                                  retryPending={pendingItemIds.has(item.itemId)}
                                  stuckWait={stuckWait}
                                  onUnblock={cardActions.unblock}
                                  onStop={() => void handleStopActiveItem(item)}
                                  stopDisabled={pendingItemIds.has(item.itemId)}
                                  stopTooltip={
                                    autoDequeue
                                      ? "Stop review and return to queue (switches dequeue to Manual so Auto won't start another item)"
                                      : "Stop review and return to queue"
                                  }
                                  onSteer={(message, attachments) =>
                                    handleSteerItem(item, message, attachments)
                                  }
                                  scheduleNowMs={cardClock(item)}
                                  roleModelConfig={itemRoleModelConfig}
                                  mobileActions={[
                                    ...(stuckWait && unblockLabel
                                      ? [
                                          {
                                            id: "unblock",
                                            label: unblockLabel,
                                            icon: (
                                              <VibeUnblockIcon
                                                stuck={stuckWait}
                                                className="size-4"
                                              />
                                            ),
                                            disabled: stuckWait.pending,
                                            onSelect: () => handleUnblock(stuckWait),
                                          },
                                        ]
                                      : []),
                                    {
                                      id: "return-queue",
                                      label: "Stop & return to queue",
                                      icon: <Undo2Icon className="size-4" />,
                                      disabled: pendingItemIds.has(item.itemId),
                                      onSelect: () => void handleStopActiveItem(item),
                                    },
                                    ...(acceptEligible
                                      ? [
                                          {
                                            ...acceptCardAction(() => setPendingDoneDropItem(item)),
                                            separatorBefore: true,
                                          },
                                        ]
                                      : []),
                                  ]}
                                />
                              );
                            }}
                          </WindowedCards>
                        )}
                      </VibeLaneMatches>
                      <VibeLaneNoMatches />
                      {columns.inReview.length === 0 ? (
                        <ColumnEmptyState
                          icon={<ShieldCheckIcon className="size-4" />}
                          title="Nothing in review"
                          description="Each submitted item gets a fresh independent reviewer."
                        />
                      ) : null}
                    </VibeLaneBody>
                  </VibeSearchableLane>

                  {/* Done (also droppable to accept an in-progress / in-review / needs-you item as-is) */}
                  <DoneDropColumn
                    search={laneSearch("Staged", stagedAndShipped)}
                    hidden={effectiveMobileColumn !== "done"}
                    panelProps={columnPanelProps("done")}
                    draggingAcceptableItem={draggingAcceptableItem}
                    header={
                      <>
                        <div
                          data-slot="vibe-done-column-header"
                          className={cn(LANE_HEADER_CLASS, "border-border/70")}
                        >
                          <div className="contents min-w-0 items-center gap-2 md:flex">
                            {bulkToggle("done")}
                            <span className="hidden size-2 shrink-0 rounded-full bg-emerald-500 md:inline" />
                            <span className="hidden text-xs font-semibold tracking-tight text-foreground md:inline">
                              Staged
                            </span>
                            <span className="hidden rounded-full bg-muted/80 px-2 py-0.5 text-caption font-medium tabular-nums text-muted-foreground md:inline">
                              {columns.done.length}
                            </span>
                          </div>
                          <VibeLaneSearchField />
                          {snapshot?.usesWorktrees && board ? (
                            <div className="flex min-w-0 basis-full flex-wrap items-center gap-1.5">
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <button
                                      type="button"
                                      role="switch"
                                      aria-checked={releaseApproval === "auto"}
                                      aria-label="Toggle automatic merge"
                                      onClick={() =>
                                        void updateBoard({
                                          environmentId,
                                          input: {
                                            projectId,
                                            releaseApproval:
                                              releaseApproval === "auto" ? "manual" : "auto",
                                          },
                                        })
                                      }
                                      className={cn(
                                        VIBE_LANE_MODE_TOGGLE_BASE_CLASS,
                                        releaseApproval === "auto"
                                          ? VIBE_LANE_MODE_TOGGLE_AUTO_CLASS
                                          : VIBE_LANE_MODE_TOGGLE_MANUAL_CLASS,
                                      )}
                                    />
                                  }
                                >
                                  {releaseApproval === "auto" ? (
                                    <SparklesIcon
                                      className="size-2.5 shrink-0"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <PlayIcon className="size-2.5 shrink-0" aria-hidden="true" />
                                  )}
                                  {releaseApproval === "auto" ? "Auto-merge" : "Manual merge"}
                                </TooltipTrigger>
                                <TooltipPopup>
                                  {releaseApproval === "auto"
                                    ? "Auto-merge (default): Staged items enter the Merge workflow automatically. Click to hold Staged items on their worktrees until you merge."
                                    : "Manual merge: Staged items stay on their worktrees until you merge them. Click to auto-merge."}
                                </TooltipPopup>
                              </Tooltip>
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <button
                                      type="button"
                                      role="switch"
                                      aria-checked={deployMode === "auto"}
                                      aria-label="Toggle automatic deploy"
                                      disabled={deployToggleDisabled}
                                      title={deployToggleDisabled ? deployModeTooltip : undefined}
                                      onClick={() => void handleToggleDeployMode()}
                                      className={cn(
                                        VIBE_LANE_MODE_TOGGLE_BASE_CLASS,
                                        autoDeployInactive
                                          ? VIBE_LANE_MODE_TOGGLE_AUTO_INACTIVE_CLASS
                                          : deployMode === "auto"
                                            ? VIBE_LANE_MODE_TOGGLE_AUTO_CLASS
                                            : VIBE_LANE_MODE_TOGGLE_MANUAL_CLASS,
                                      )}
                                    />
                                  }
                                >
                                  {deployMode === "auto" ? (
                                    <SparklesIcon
                                      className="size-2.5 shrink-0"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <PlayIcon className="size-2.5 shrink-0" aria-hidden="true" />
                                  )}
                                  {deployMode === "auto" ? "Auto-deploy" : "Manual deploy"}
                                </TooltipTrigger>
                                <TooltipPopup>{deployModeTooltip}</TooltipPopup>
                              </Tooltip>
                              <button
                                type="button"
                                onClick={() => openReleaseDialog("current")}
                                title="Configure target merge branch and merge"
                                className={cn(
                                  "relative inline-flex h-5 max-w-[7rem] shrink-0 items-center gap-1 rounded-full border border-border/75 bg-background/70 px-2 font-mono text-micro text-muted-foreground hover:border-primary/40 hover:text-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-9 pointer-coarse:after:min-w-9",
                                  VIBE_LANE_HEADER_LABEL_ONLY_CLASS,
                                )}
                              >
                                <GitBranchIcon className="size-2.5 shrink-0" />
                                <span className="truncate">
                                  <RedactedInlineText
                                    text={board.targetBranch ?? snapshot.baseBranch ?? "main"}
                                  />
                                </span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                        {bulkBar("done")}
                      </>
                    }
                  >
                    {activeDeployCount > 0 &&
                    manualDeployBannerStatus !== "running" &&
                    manualDeployBannerStatus !== "paused" ? (
                      <div
                        data-slot="vibe-active-deployments-banner"
                        className={cn(
                          "flex flex-wrap items-center justify-between gap-2 rounded-xl border p-2 text-xs",
                          pausedDeployCount > 0
                            ? "border-amber-500/35 bg-amber-500/12 text-amber-900 dark:text-amber-200"
                            : "border-sky-500/30 bg-sky-500/10 text-sky-900 dark:text-sky-200",
                        )}
                      >
                        <span
                          role="status"
                          className="inline-flex items-center gap-1.5 font-medium"
                        >
                          {pausedDeployCount > 0 ? (
                            <PauseCircleIcon aria-hidden="true" className="size-3.5 shrink-0" />
                          ) : (
                            <RocketIcon aria-hidden="true" className="size-3.5 shrink-0" />
                          )}
                          {pausedDeployCount > 0
                            ? activeDeployCount > pausedDeployCount
                              ? `Deploy paused (usage limit) · ${activeDeployCount - pausedDeployCount} queued`
                              : "Deploy paused (usage limit)"
                            : `${activeDeployCount} active ${activeDeployCount === 1 ? "deployment" : "deployments"}`}
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={(event) => {
                            const trigger = event.currentTarget;
                            openReleaseDialog("deploy", () =>
                              trigger.isConnected && trigger.offsetWidth
                                ? trigger
                                : mobileMenuToggleRef.current?.offsetWidth
                                  ? mobileMenuToggleRef.current
                                  : desktopReleaseRef.current,
                            );
                          }}
                        >
                          Open deployments
                        </Button>
                        {primaryActiveDeployRelease?.deployEstimatedCompletionAt ? (
                          <VibeDeployEtaProgress
                            entry={primaryActiveDeployRelease}
                            variant="banner"
                          />
                        ) : null}
                      </div>
                    ) : (manualDeployBannerStatus === "running" ||
                        manualDeployBannerStatus === "paused") &&
                      activeDeployCount > 1 ? (
                      <div
                        data-slot="vibe-active-deployments-banner"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-500/30 bg-sky-500/10 p-2 text-xs text-sky-900 dark:text-sky-200"
                      >
                        <span
                          role="status"
                          className="inline-flex items-center gap-1.5 font-medium"
                        >
                          <RocketIcon aria-hidden="true" className="size-3.5 shrink-0" />
                          {activeDeployCount - 1} other active{" "}
                          {activeDeployCount - 1 === 1 ? "deployment" : "deployments"}
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={(event) => {
                            const trigger = event.currentTarget;
                            openReleaseDialog("deploy", () =>
                              trigger.isConnected && trigger.offsetWidth
                                ? trigger
                                : mobileMenuToggleRef.current?.offsetWidth
                                  ? mobileMenuToggleRef.current
                                  : desktopReleaseRef.current,
                            );
                          }}
                        >
                          Open deployments
                        </Button>
                      </div>
                    ) : null}
                    {manualDeployBanner && manualDeployLabel && manualDeployBannerStatus ? (
                      <div
                        data-slot="vibe-manual-deploy-banner"
                        data-deploy-status={manualDeployBannerStatus}
                        className={cn(
                          "flex flex-wrap items-center justify-between gap-2 rounded-xl border p-2 text-xs",
                          manualDeployBannerStatus === "paused"
                            ? "border-amber-500/35 bg-amber-500/12 text-amber-950 dark:text-amber-100"
                            : manualDeployBannerStatus === "running"
                              ? "border-sky-500/35 bg-sky-500/10 text-sky-950 dark:text-sky-100"
                              : manualDeployBannerStatus === "pending" ||
                                  manualDeployBannerStatus === "queued"
                                ? "border-slate-500/30 bg-slate-500/10 text-slate-950 dark:text-slate-100"
                                : manualDeployBanner.latestRelease.deployApprovalRequired
                                  ? "border-amber-500/35 bg-amber-500/10 text-amber-950 dark:text-amber-100"
                                  : "border-emerald-500/30 bg-emerald-500/10 text-emerald-950 dark:text-emerald-100",
                        )}
                      >
                        <div
                          role="status"
                          aria-live="polite"
                          className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-1"
                        >
                          {manualDeployBannerStatus === "paused" ? (
                            <PauseCircleIcon
                              aria-hidden="true"
                              className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                            />
                          ) : manualDeployBusy ? (
                            <LoaderCircleIcon
                              aria-hidden="true"
                              className={cn(
                                "size-3.5 shrink-0 animate-spin",
                                manualDeployBannerStatus === "running"
                                  ? "text-sky-600 dark:text-sky-400"
                                  : "text-slate-600 dark:text-slate-300",
                              )}
                            />
                          ) : (
                            <CloudUploadIcon
                              aria-hidden="true"
                              className={cn(
                                "size-3.5 shrink-0",
                                manualDeployBanner.latestRelease.deployApprovalRequired
                                  ? "text-amber-600 dark:text-amber-400"
                                  : "text-emerald-600 dark:text-emerald-400",
                              )}
                            />
                          )}
                          <span className="font-medium">
                            {manualDeployBannerStatus === "paused"
                              ? "Deploy paused"
                              : manualDeployBannerStatus === "running"
                                ? "Deploying"
                                : manualDeployBannerStatus === "pending" ||
                                    manualDeployBannerStatus === "queued"
                                  ? "Deploy queued"
                                  : manualDeployBanner.latestRelease.deployApprovalRequired
                                    ? "Deploy approval"
                                    : "Ready to deploy"}
                          </span>
                          <span
                            className={cn(
                              "inline-flex max-w-full items-center truncate rounded-full border px-1.5 py-0.5 font-mono text-micro font-semibold leading-none",
                              manualDeployBannerStatus === "paused"
                                ? "border-amber-500/35 bg-background/75 text-amber-900 dark:bg-amber-500/15 dark:text-amber-200"
                                : manualDeployBannerStatus === "running"
                                  ? "border-sky-500/35 bg-background/75 text-sky-900 dark:bg-sky-500/15 dark:text-sky-200"
                                  : manualDeployBannerStatus === "pending" ||
                                      manualDeployBannerStatus === "queued"
                                    ? "border-slate-500/35 bg-background/75 text-slate-900 dark:bg-slate-500/15 dark:text-slate-200"
                                    : manualDeployBanner.latestRelease.deployApprovalRequired
                                      ? "border-amber-500/35 bg-background/75 text-amber-900 dark:bg-amber-500/15 dark:text-amber-200"
                                      : "border-emerald-500/35 bg-background/75 text-emerald-900 dark:bg-emerald-500/15 dark:text-emerald-200",
                            )}
                          >
                            {manualDeployLabel}
                          </span>
                          {manualDeployBanner.pendingCount > 1 ? (
                            <span className="text-caption opacity-80">
                              (+{manualDeployBanner.pendingCount - 1} earlier)
                            </span>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {(manualDeployBusy || manualDeployBannerStatus === "paused") &&
                          manualDeployBanner.latestRelease.deployThreadId ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              aria-label={`Open deploy chat for ${manualDeployLabel}`}
                              onClick={() =>
                                void navigate({
                                  to: "/$environmentId/$threadId",
                                  params: buildThreadRouteParams(
                                    scopeThreadRef(
                                      environmentId,
                                      manualDeployBanner.latestRelease.deployThreadId!,
                                    ),
                                  ),
                                })
                              }
                            >
                              <ExternalLinkIcon aria-hidden="true" className="size-3" />
                              Deploy chat
                            </Button>
                          ) : null}
                          {manualDeployBannerStatus === "running" ||
                          manualDeployBannerStatus === "paused" ? (
                            activeDeployCount <= 1 ? (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                aria-label="Open deployments"
                                onClick={(event) => {
                                  const trigger = event.currentTarget;
                                  openReleaseDialog("deploy", () =>
                                    trigger.isConnected && trigger.offsetWidth
                                      ? trigger
                                      : mobileMenuToggleRef.current?.offsetWidth
                                        ? mobileMenuToggleRef.current
                                        : desktopReleaseRef.current,
                                  );
                                }}
                              >
                                <RocketIcon aria-hidden="true" className="size-3" />
                                Deployments
                              </Button>
                            ) : null
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              variant={manualDeployBusy ? "secondary" : "default"}
                              disabled={manualDeployBusy}
                              aria-busy={manualDeployBusy || undefined}
                              aria-label={
                                manualDeployBannerStatus === "pending"
                                  ? `Queueing deploy ${manualDeployLabel}`
                                  : manualDeployBannerStatus === "queued"
                                    ? `Deploy queued for ${manualDeployLabel}`
                                    : manualDeployBanner.latestRelease.deployApprovalRequired
                                      ? `Approve deploy ${manualDeployLabel}`
                                      : `Deploy ${manualDeployLabel}`
                              }
                              onClick={() =>
                                void handleManualDeployRelease(manualDeployBanner.latestRelease)
                              }
                            >
                              {manualDeployBusy ? null : (
                                <CloudUploadIcon aria-hidden="true" className="size-3" />
                              )}
                              {manualDeployBannerStatus === "pending"
                                ? "Queueing…"
                                : manualDeployBannerStatus === "queued"
                                  ? "Queued…"
                                  : manualDeployBanner.latestRelease.deployApprovalRequired
                                    ? "Approve deploy"
                                    : "Deploy"}
                            </Button>
                          )}
                        </div>
                        {manualDeployBannerStatus === "running" &&
                        manualDeployBanner.latestRelease.deployEstimatedCompletionAt ? (
                          <VibeDeployEtaProgress
                            entry={manualDeployBanner.latestRelease}
                            variant="banner"
                          />
                        ) : null}
                      </div>
                    ) : null}
                    <VibeLaneMatches items={columns.done}>
                      {(shown, query) => (
                        <>
                          <WindowedCards
                            key={projectId}
                            items={shown}
                            active={laneShown("done")}
                            pinned={pinnedCards}
                          >
                            {(item) => (
                              <BoardListCard
                                {...cardData(item)}
                                actions={cardActions}
                                canSteer
                                canRetry={item.computerWait !== undefined}
                                canAccept={canAcceptBoardItem(item)}
                                retryPending={pendingItemIds.has(item.itemId)}
                                mergeHoldTooltip={
                                  vibeWaitsToMerge(item) && heldByBlocker(item)
                                    ? namedHoldMessage
                                    : null
                                }
                                stuckWait={stuckWaits.get(item.itemId)}
                                bulkSelected={bulk.selectedIn("done", item.itemId)}
                              />
                            )}
                          </WindowedCards>
                          {/* A search that only finds shipped tickets says so in the archive below. */}
                          {columns.done.length === 0 && query === "" ? (
                            <ColumnEmptyState
                              icon={<LayersIcon className="size-4" />}
                              title={
                                columns.shippedArchive.length > 0
                                  ? "All staged items merged"
                                  : "Nothing staged yet"
                              }
                              description={
                                snapshot?.usesWorktrees
                                  ? "Passed items stay here on their worktrees until Merge lands and archives them."
                                  : "Items land here after meeting your target grade or being accepted."
                              }
                            />
                          ) : null}
                        </>
                      )}
                    </VibeLaneMatches>
                    <VibeLaneNoMatches />
                    {columns.shippedArchive.length > 0 || hasCleanupActions ? (
                      <div className="mt-1 border-t border-border/60 pt-2">
                        <div className="flex items-center gap-1">
                          {columns.shippedArchive.length > 0 ? (
                            <VibeLaneMatches items={columns.shippedArchive}>
                              {(shown, query) => (
                                <button
                                  type="button"
                                  // A search opens the archive by itself, so there is nothing to toggle.
                                  disabled={query !== ""}
                                  onClick={() => setShowShippedArchive((prev) => !prev)}
                                  className="flex min-w-0 flex-1 items-center justify-between rounded-lg px-2 py-1.5 text-caption font-medium text-muted-foreground transition-colors enabled:hover:bg-muted/60 enabled:hover:text-foreground"
                                >
                                  <span className="inline-flex min-w-0 items-center gap-1.5">
                                    <RocketIcon className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
                                    <span className="truncate">
                                      {query
                                        ? `${shown.length} of ${columns.shippedArchive.length} merged`
                                        : `Merged archive (${columns.shippedArchive.length})`}
                                    </span>
                                  </span>
                                  {query ? null : (
                                    <span className="shrink-0 text-micro">
                                      {showShippedArchive ? "Hide" : "View"}
                                    </span>
                                  )}
                                </button>
                              )}
                            </VibeLaneMatches>
                          ) : (
                            <span className="min-w-0 flex-1 truncate px-1 text-caption text-muted-foreground">
                              {keptWorktreeCount > 0
                                ? `${keptWorktreeCount} kept ${keptWorktreeCount === 1 ? "worktree" : "worktrees"}`
                                : `${clearableDoneCount} finished ${clearableDoneCount === 1 ? "item" : "items"}`}
                            </span>
                          )}
                          {hasCleanupActions ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <button
                                    type="button"
                                    onClick={() => setCleanupDialogOpen(true)}
                                    aria-label={
                                      keptWorktreeCount > 0
                                        ? `Clean up Staged archive and ${keptWorktreeCount} kept ${keptWorktreeCount === 1 ? "worktree" : "worktrees"}`
                                        : clearableDoneCount
                                          ? "Clean up Staged archive"
                                          : "Worktree storage"
                                    }
                                    className={cn(
                                      "inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-2 text-micro font-medium transition-colors",
                                      keptWorktreeCount > 0
                                        ? "border-amber-500/40 bg-amber-500/10 text-amber-800 hover:bg-amber-500/15 dark:text-amber-200"
                                        : "border-border/75 bg-background/70 text-muted-foreground hover:border-foreground/30 hover:text-foreground",
                                    )}
                                  />
                                }
                              >
                                {keptWorktreeCount > 0 ? (
                                  <span
                                    className="size-1.5 shrink-0 rounded-full bg-amber-500"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Trash2Icon className="size-2.5 shrink-0" aria-hidden="true" />
                                )}
                                {keptWorktreeCount === 0 && clearableDoneCount === 0
                                  ? "Storage"
                                  : "Clean up"}
                              </TooltipTrigger>
                              <TooltipPopup>
                                {keptWorktreeCount > 0
                                  ? `Inspect ${keptWorktreeCount} kept ${keptWorktreeCount === 1 ? "worktree" : "worktrees"} or clear finished items safely.`
                                  : "Inspect worktree sizes and manage finished items."}
                              </TooltipPopup>
                            </Tooltip>
                          ) : null}
                        </div>
                        {columns.shippedArchive.length > 0 && keptWorktreeCount > 0 ? (
                          <p className="mt-1 px-2 text-micro text-amber-800 dark:text-amber-300">
                            {keptWorktreeCount} kept{" "}
                            {keptWorktreeCount === 1 ? "worktree" : "worktrees"} on disk — inspect
                            or resolve in Clean up
                          </p>
                        ) : null}
                        <VibeLaneMatches items={columns.shippedArchive}>
                          {(shown, query) =>
                            shown.length > 0 && (showShippedArchive || query) ? (
                              <WindowedCards
                                key={projectId}
                                items={shown}
                                active={laneShown("done")}
                                pinned={pinnedCards}
                                className="mt-1.5 gap-2"
                              >
                                {(item) => (
                                  <BoardListCard {...cardData(item)} actions={cardActions} />
                                )}
                              </WindowedCards>
                            ) : null
                          }
                        </VibeLaneMatches>
                      </div>
                    ) : null}
                  </DoneDropColumn>
                </>
              )}
            </div>
            {typeof document !== "undefined"
              ? createPortal(
                  <DragOverlay zIndex={150} dropAnimation={null}>
                    {draggingItem ? (
                      <div
                        data-slot="vibe-drag-overlay"
                        className="pointer-events-none cursor-grabbing rounded-xl shadow-xl ring-2 ring-primary/45"
                      >
                        <VibeItemCard
                          item={draggingItem}
                          latestNote={selectVibeCardNote(notesByItem.get(draggingItem.itemId))}
                          latestReview={reviewsByItem.get(draggingItem.itemId)?.at(-1)}
                          recentReleases={recentReleases}
                          tagStyles={board?.tagStyles}
                          selected={selectedItemId === draggingItem.itemId}
                          scheduleNowMs={cardClock(draggingItem)}
                          isOverlay
                        />
                      </div>
                    ) : null}
                  </DragOverlay>,
                  document.body,
                )
              : null}
          </DndContext>
        </div>
        {terminalDrawerOpen && project ? (
          <VibeBoardTerminalDrawer
            environmentId={environmentId}
            threadId={boardTerminalThreadId}
            cwd={project.workspaceRoot}
            keybindings={boardKeybindings}
            focusRequestId={terminalFocusRequestId}
            onHide={() => setTerminalDrawerOpen(false)}
          />
        ) : null}
      </div>

      {selectedItem ? (
        <VibeItemDetailPanel
          key={selectedItem.itemId}
          environmentId={environmentId}
          workspaceRoot={project?.workspaceRoot}
          item={selectedItem}
          savingRetention={savingRetention}
          onKeepWorktreeChange={
            selectedItem.worktreePath || (snapshot?.usesWorktrees && selectedItem.status !== "done")
              ? (keep) => void changeRetention(selectedItem.itemId, keep)
              : undefined
          }
          nowMs={cardClock(selectedItem)}
          activationHold={heldByBlocker(selectedItem) ? namedHoldMessage : null}
          stuckWait={stuckWaits.get(selectedItem.itemId)}
          onUnblock={handleUnblock}
          onEditMergeAfter={
            canHoldMerges && vibeItemCanHoldMerge(selectedItem)
              ? (trigger) => openMergeDialog("merge-after", selectedItem.itemId, trigger)
              : undefined
          }
          onEditContainedIn={
            canMarkContained && vibeItemCanBeContained(selectedItem)
              ? (trigger) => openMergeDialog("contained-in", selectedItem.itemId, trigger)
              : undefined
          }
          onEditMergeGroup={
            canGroupMerges && vibeItemCanGroupMerge(selectedItem)
              ? (trigger) => openMergeDialog("merge-group", selectedItem.itemId, trigger)
              : undefined
          }
          onMergeAnyway={canMergeAnyway ? openMergeAnyway : undefined}
          canContinueAnyway={config?.vibeContinueAnyway === true}
          acceptHold={acceptHoldFor(selectedItem)}
          releaseApproval={releaseApproval}
          targetBranch={board?.targetBranch ?? snapshot?.baseBranch ?? null}
          activeMergeCount={shippingItemsCount}
          activeDeployCount={activeDeployCount}
          autoDequeue={autoDequeue}
          slotsFull={slotsFullFor(selectedItem)}
          capacityLabel={capacityLabel}
          addSlotOffer={addSlotOffer}
          swappableActiveItems={swappableActiveItems}
          onEnableAutoDequeue={handleEnableAutoDequeue}
          notes={notesByItem.get(selectedItem.itemId) ?? []}
          reviews={reviewsByItem.get(selectedItem.itemId) ?? []}
          recentReleases={recentReleases}
          heldDeployReleaseIds={selectedHeldDeployReleaseIds}
          tagStyles={board?.tagStyles}
          allowedTags={board?.allowedTags}
          roleModelConfig={itemRoleModelConfig}
          onSwitchModel={
            itemRoleModelConfig ? (trigger) => openSwitchModel(selectedItem, trigger) : undefined
          }
          hostResources={board?.hostResources}
          hostResourceStates={
            (board?.hostResources?.length ?? 0) > 0 ? snapshot?.hostResources : undefined
          }
          deviceHardware={snapshot?.deviceHardware}
          deviceLabel={boardEnvironmentLabel ?? undefined}
          mobileLayoutOverride={releaseOpen ? detailMobileLayoutAtReleaseOpen : undefined}
          onOpenRelease={(resolveTarget) => openReleaseDialog("current", resolveTarget)}
          onOpenDeployHistory={(resolveTarget) => {
            const recovery = selectedItem.deployRecovery;
            if (!recovery) return;
            openReleaseDialog(
              "history",
              resolveTarget,
              recovery.capacityHold &&
                snapshot?.deployHolds?.some((hold) => hold.itemId === selectedItem.itemId)
                ? { holdItemId: selectedItem.itemId }
                : { releaseId: recovery.releaseId },
            );
          }}
          fallbackFocus={activeColumnFocus}
          returnFocus={() => {
            const candidates = [
              detailTriggerRef.current,
              document.getElementById(vibeItemCardFocusId(selectedItem.itemId)),
              activeColumnFocus.current,
              boardHeaderRef.current,
            ];
            return (
              candidates.find(
                (element): element is HTMLElement =>
                  element instanceof HTMLElement &&
                  element.isConnected &&
                  !element.closest("[hidden]") &&
                  element.getClientRects().length > 0,
              ) ?? null
            );
          }}
          onClose={() => setSelectedItemId(null)}
        />
      ) : null}

      {snapshot ? (
        <VibeManageTagsDialog
          open={manageTagsOpen}
          onOpenChange={setManageTagsOpen}
          environmentId={environmentId}
          projectId={projectId}
          allowedTags={board?.allowedTags}
          tagStyles={board?.tagStyles}
          items={snapshot.items}
        />
      ) : null}

      <Dialog
        open={pendingSwapItem !== null}
        onOpenChange={(open) => {
          if (!open) setPendingSwapItem(null);
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Choose an active item to swap</DialogTitle>
            <DialogDescription>
              All {capacityLabel} agent slots are busy. Pick an active item to pause and return to
              the front of the queue so{" "}
              <span className="font-medium text-foreground">"{pendingSwapItem?.title}"</span> can
              start now{addSlotOffer?.blockedReason === null ? ", or add a slot instead" : ""}.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-2 pt-1 pb-3">
            {swappableActiveItems.map((active) => (
              <Button
                key={active.itemId}
                type="button"
                variant="outline"
                size="sm"
                disabled={
                  !pendingSwapItem ||
                  pendingItemIds.has(pendingSwapItem.itemId) ||
                  pendingItemIds.has(active.itemId)
                }
                className="h-auto justify-between gap-2 px-3 py-2 text-left"
                onClick={() => {
                  if (!pendingSwapItem) return;
                  void handleStartQueuedItem(pendingSwapItem, active);
                }}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <PlayIcon className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                  <span className="truncate text-xs font-medium">{active.title}</span>
                </span>
                <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-micro font-medium text-muted-foreground">
                  {active.status === "reviewing" ? "In review" : "In progress"}
                </span>
              </Button>
            ))}
            {addSlotOffer ? (
              <div className="flex flex-col gap-1 border-t border-border/60 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={
                    addSlotOffer.blockedReason !== null ||
                    !pendingSwapItem ||
                    pendingItemIds.has(pendingSwapItem.itemId)
                  }
                  className="justify-start gap-2 px-3"
                  onClick={() => {
                    if (!pendingSwapItem) return;
                    void handleStartQueuedItem(pendingSwapItem, undefined, addSlotOffer.from);
                  }}
                >
                  <PlusIcon
                    className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400"
                    aria-hidden="true"
                  />
                  {addSlotOffer.label}
                </Button>
                {addSlotOffer.blockedReason ? (
                  <p className="text-xs text-muted-foreground">{addSlotOffer.blockedReason}</p>
                ) : null}
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setPendingSwapItem(null)}
            >
              Cancel
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={cleanupDialogOpen} onOpenChange={setCleanupDialogOpen}>
        <DialogContent ref={storageDialogRef} className="sm:max-w-2xl">
          {(() => {
            const inspectedDetails = storageInspection?.keptDetails ?? [];
            const isInitialInspecting = inspectingStorage && storageInspection === null;

            const protectedBoardItems = (snapshot?.items ?? []).filter(
              (item) => item.status !== "done" || deployHoldItemIds.has(item.itemId),
            );
            const isOwnedByProtectedBoardItem = (entry: VibeKeptWorktreeDetail): boolean => {
              // Its folder is named after a live item that no longer uses it.
              if (entry.leftByReset) return false;
              if (entry.itemId !== null) {
                return protectedBoardItems.some((item) => item.itemId === entry.itemId);
              }
              const dirNameLower = (
                entry.worktreePath.split(/[\\/]/u).at(-1) ?? entry.worktreePath
              ).toLowerCase();
              return protectedBoardItems.some((item) => {
                if (
                  item.worktreePath !== null &&
                  sameVibeWorkspacePath(item.worktreePath, entry.worktreePath)
                ) {
                  return true;
                }
                if (item.branch !== null && entry.branch !== null && item.branch === entry.branch) {
                  return true;
                }
                if (item.worktreePath === null) {
                  const suffix = item.itemId
                    .toLowerCase()
                    .replace(/[^a-z0-9]/gu, "")
                    .slice(0, 8);
                  if (suffix.length === 8 && dirNameLower.endsWith(`-${suffix}`)) {
                    return true;
                  }
                }
                return false;
              });
            };
            const protectedPaths = new Set(
              inspectedDetails
                .filter(isOwnedByProtectedBoardItem)
                .map((entry) => entry.worktreePath),
            );
            for (const item of protectedBoardItems)
              if (item.worktreePath) protectedPaths.add(item.worktreePath);
            const rows = storageRows(storageInspection?.usage, inspectedDetails, protectedPaths);
            const cleanRemovableCount = storageInspection?.usage
              ? rows.filter((row) => row.state === "clean").length
              : (storageInspection?.cleanRemovableCount ?? 0);
            const dirtyKeptDetails = rows.flatMap((row) =>
              row.detail && !row.detail.removableCleanly ? [row.detail] : [],
            );
            const busy =
              savingRetention ||
              inspectingStorage ||
              cleaningStorage ||
              discardingWorktree ||
              clearingDone;
            const canDiscardEntry = (entry: VibeKeptWorktreeDetail) =>
              entry.discardable === true &&
              !!entry.discardToken &&
              (entry.itemId !== null
                ? !deployHoldItemIds.has(entry.itemId)
                : !!entry.deletedItemId);
            const shippedEntries = dirtyKeptDetails.filter(
              (entry) =>
                canDiscardEntry(entry) && entry.itemId !== null && entry.mergedCommit !== null,
            );
            const orphanedEntries = dirtyKeptDetails.filter(
              (entry) => canDiscardEntry(entry) && entry.itemId === null && !entry.leftByReset,
            );
            // An inspection refresh must close any prompt whose targets changed.
            const shippedKey =
              "shipped:" + shippedEntries.map((entry) => entry.discardToken).join(",");
            const orphanedKey =
              "orphaned:" + orphanedEntries.map((entry) => entry.discardToken).join(",");
            const discardPromptText = (entry: VibeKeptWorktreeDetail) => {
              const files = entry.ignoredFileCount
                ? "local files, including ignored files and directories"
                : "local files";
              if (entry.reason === "remove-failed") {
                return "Discard this worktree? Git index flags, submodules, or unfinished Git metadata may hide local changes that will be lost. This cannot be undone.";
              }
              if (entry.reason === "unmerged-commits") {
                return entry.dirtyFileCount
                  ? `Discard this worktree? You will lose its unmerged commits and ${files}. This cannot be undone.`
                  : "Discard this worktree and its unmerged commits? Those unmerged commits will be lost.";
              }
              return `Discard this worktree and its ${files}? This cannot be undone.`;
            };
            const protectedSignals = [
              shippingItemsCount > 0
                ? `${shippingItemsCount} active ${shippingItemsCount === 1 ? "merge" : "merges"}`
                : null,
              activeDeployCount > 0
                ? `${activeDeployCount} active ${activeDeployCount === 1 ? "deploy" : "deploys"}`
                : null,
              failedDeployCount > 0
                ? `${failedDeployCount} failed ${failedDeployCount === 1 ? "deploy" : "deploys"}`
                : null,
              heldDoneCount > 0
                ? `${heldDoneCount} deploy-held ${heldDoneCount === 1 ? "item" : "items"}`
                : null,
              attentionItems.length > 0
                ? `${attentionItems.length} ${attentionItems.length === 1 ? "item" : "items"} needing attention`
                : null,
            ].filter((entry): entry is string => entry !== null);
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="pr-8 text-base">Storage &amp; archive</DialogTitle>
                  <DialogDescription className="flex items-start gap-1.5 text-xs leading-relaxed">
                    <ShieldCheckIcon
                      className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                      aria-hidden="true"
                    />
                    Active work, deployments and Merge History stay protected.
                  </DialogDescription>
                </DialogHeader>
                <DialogPanel className="space-y-4">
                  {protectedSignals.length ? (
                    <p className="text-xs text-muted-foreground">{protectedSignals.join(" · ")}</p>
                  ) : null}
                  {storageInspection?.usage && rows.length ? (
                    <StorageSummary
                      rows={rows}
                      freeBytes={storageInspection.freeBytes}
                      truncated={!!storageInspection.usageTruncated}
                    />
                  ) : null}
                  {snapshot?.usesWorktrees || keptWorktreeCount > 0 || rows.length ? (
                    <section aria-label="Kept worktrees on disk" className="min-w-0 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-36 flex-1">
                          <h3 className="text-sm font-semibold">
                            Worktrees{" "}
                            {rows.length ? (
                              <span className="ml-1 text-xs font-normal text-muted-foreground">
                                {rows.length}
                              </span>
                            ) : null}
                          </h3>
                          <p role="status" className="text-xs text-muted-foreground">
                            {inspectingStorage ? (
                              "Checking worktrees…"
                            ) : storageInspectionError ? (
                              <RedactedInlineText text={storageInspectionError} />
                            ) : cleanRemovableCount > 0 ? (
                              "Shared files can reduce the space recovered."
                            ) : rows.length ? (
                              rows.some((row) => row.state === "review") ? (
                                "Expand a row to see why it’s kept. Amber ones need you."
                              ) : (
                                "Expand a row to see why it’s kept."
                              )
                            ) : keptWorktreeCount > 0 ? (
                              "Remaining worktrees are protected."
                            ) : (
                              "No managed worktrees found."
                            )}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            size="xs"
                            variant="ghost"
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setConfirmDiscardWorktree(null);
                              void inspectStorage();
                            }}
                          >
                            <RotateCcwIcon className="size-3" aria-hidden="true" />
                            {storageInspectionError ? "Retry check" : "Refresh"}
                          </Button>
                          {!storageInspectionError && cleanRemovableCount > 0 ? (
                            <Button
                              type="button"
                              size="xs"
                              disabled={busy}
                              onClick={() => void handleCleanupStorage()}
                            >
                              {cleaningStorage
                                ? "Removing…"
                                : `Remove ${cleanRemovableCount} clean ${cleanRemovableCount === 1 ? "worktree" : "worktrees"}`}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      {!isInitialInspecting && rows.length > 0 ? (
                        <div className="space-y-2">
                          <div
                            aria-label="Worktree disk usage"
                            role="region"
                            className="divide-y divide-foreground/10 border-y border-foreground/10"
                          >
                            {rows.map((row) => {
                              const entry = row.detail;
                              const entryItemId = entry?.itemId;
                              const ownerId =
                                entryItemId ??
                                (entry?.deletedCheckoutId ? entry.deletedItemId : undefined);
                              const canDiscard = entry && canDiscardEntry(entry);
                              // A finished ticket something still holds has no entry to act on.
                              const ticketId = entryItemId ?? (row.cause ? row.itemId : undefined);
                              const openTicket = ticketId ? (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
                                  onClick={() => {
                                    setCleanupDialogOpen(false);
                                    openItem(ticketId);
                                  }}
                                >
                                  Open item
                                </Button>
                              ) : null;
                              const checkedOutItem = row.itemId
                                ? snapshot?.items.find((item) => item.itemId === row.itemId)
                                : undefined;
                              const confirmingThis =
                                canDiscard && confirmDiscardWorktree === entry.discardToken;
                              return (
                                <WorktreeRow
                                  key={row.worktreePath}
                                  row={row}
                                  busy={busy}
                                  canDiscard={!!canDiscard}
                                  onCopy={(path) => void handleCopyWorktreePath(path)}
                                  onRemove={
                                    storageInspection?.usage
                                      ? (path) => void handleCleanupStorage(path)
                                      : undefined
                                  }
                                  onCollapse={() => {
                                    if (confirmingThis) setConfirmDiscardWorktree(null);
                                  }}
                                >
                                  {checkedOutItem ? (
                                    <VibeItemReset
                                      environmentId={environmentId}
                                      item={checkedOutItem}
                                      disabled={busy}
                                      className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS}
                                      returnFocusRef={storageDialogRef}
                                      onReset={() => void inspectStorage()}
                                    />
                                  ) : null}
                                  {ownerId && entry?.keepWorktree !== undefined ? (
                                    <KeepWorktreeSwitch
                                      checked={entry.keepWorktree}
                                      disabled={busy}
                                      onChange={(keep) =>
                                        void changeRetention(ownerId, keep, entry.deletedCheckoutId)
                                      }
                                    >
                                      {entry.keepWorktree
                                        ? "Turning this off cleans up the checkout immediately if safe."
                                        : "Exclude this checkout from cleanup."}
                                    </KeepWorktreeSwitch>
                                  ) : null}
                                  {entry ? null : openTicket}
                                  {entry && !entry.removableCleanly ? (
                                    <>
                                      {confirmingThis ? (
                                        <div className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/[0.06] px-2 py-1.5 text-caption">
                                          <span role="alert" className="min-w-0 text-destructive">
                                            {discardPromptText(entry)}
                                          </span>
                                          <div className="flex shrink-0 items-center gap-1.5">
                                            <Button
                                              type="button"
                                              size="xs"
                                              variant="ghost"
                                              disabled={busy}
                                              onClick={() => setConfirmDiscardWorktree(null)}
                                            >
                                              Cancel
                                            </Button>
                                            <Button
                                              type="button"
                                              size="xs"
                                              variant="destructive"
                                              disabled={busy}
                                              onClick={() =>
                                                void handleDiscardKeptWorktrees([entry])
                                              }
                                            >
                                              {discardingWorktree
                                                ? "Discarding…"
                                                : "Confirm discard"}
                                            </Button>
                                          </div>
                                        </div>
                                      ) : (
                                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                                          {openTicket}
                                          {canDiscard ? (
                                            <Button
                                              type="button"
                                              size="xs"
                                              variant="ghost"
                                              className={cn(
                                                VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                                                "text-destructive hover:bg-destructive/10 hover:text-destructive",
                                              )}
                                              disabled={busy}
                                              onClick={() =>
                                                setConfirmDiscardWorktree(
                                                  entry.discardToken ?? null,
                                                )
                                              }
                                            >
                                              Discard worktree
                                            </Button>
                                          ) : null}
                                        </div>
                                      )}
                                    </>
                                  ) : null}
                                </WorktreeRow>
                              );
                            })}
                          </div>
                          {shippedEntries.length > 1 ? (
                            confirmDiscardWorktree === shippedKey ? (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-2.5 py-2 text-caption">
                                <span className="min-w-0 text-destructive">
                                  Discard local files, including ignored files, and unmerged commits
                                  in all {shippedEntries.length} merged worktrees? Merged commits in
                                  Git remain intact.
                                </span>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    disabled={discardingWorktree}
                                    onClick={() => setConfirmDiscardWorktree(null)}
                                  >
                                    Cancel
                                  </Button>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="destructive"
                                    disabled={discardingWorktree}
                                    onClick={() => void handleDiscardKeptWorktrees(shippedEntries)}
                                  >
                                    {discardingWorktree
                                      ? "Discarding…"
                                      : `Discard ${shippedEntries.length} merged`}
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex justify-end">
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  className={cn(
                                    VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                                    "border-destructive/35 text-destructive hover:bg-destructive/10",
                                  )}
                                  disabled={busy}
                                  onClick={() => setConfirmDiscardWorktree(shippedKey)}
                                >
                                  Discard all {shippedEntries.length} merged worktrees…
                                </Button>
                              </div>
                            )
                          ) : null}

                          {orphanedEntries.length > 1 ? (
                            confirmDiscardWorktree === orphanedKey ? (
                              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-2.5 py-2 text-caption">
                                <span className="min-w-0 text-destructive">
                                  Discard all {orphanedEntries.length} orphaned worktrees on disk?
                                  Local files, including ignored files, and unmerged commits will be
                                  lost.
                                </span>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    disabled={discardingWorktree}
                                    onClick={() => setConfirmDiscardWorktree(null)}
                                  >
                                    Cancel
                                  </Button>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="destructive"
                                    disabled={discardingWorktree}
                                    onClick={() => void handleDiscardKeptWorktrees(orphanedEntries)}
                                  >
                                    {discardingWorktree
                                      ? "Discarding…"
                                      : `Discard ${orphanedEntries.length} orphaned`}
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex justify-end">
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  className={cn(
                                    VIBE_CARD_INTERACTIVE_CONTROL_CLASS,
                                    "border-destructive/35 text-destructive hover:bg-destructive/10",
                                  )}
                                  disabled={busy}
                                  onClick={() => setConfirmDiscardWorktree(orphanedKey)}
                                >
                                  Discard all {orphanedEntries.length} orphaned worktrees…
                                </Button>
                              </div>
                            )
                          ) : null}
                        </div>
                      ) : null}
                    </section>
                  ) : null}

                  {clearableDoneCount > 0 || heldDoneCount > 0 ? (
                    <section
                      aria-label="Finished Staged archive"
                      className="rounded-xl bg-muted/30 p-3 ring-1 ring-inset ring-foreground/10"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <h3 className="text-xs font-semibold text-foreground">
                            Finished cards ({clearableDoneCount})
                          </h3>
                          <p className="text-caption leading-relaxed text-muted-foreground">
                            {clearableDoneCount > 0
                              ? "Clearing cards archives idle chats and removes unused attachments and clean worktrees."
                              : "No finished items are currently clearable."}
                          </p>
                          {heldDoneCount > 0 ? (
                            <p className="text-caption text-amber-800 dark:text-amber-300">
                              {heldDoneCount} finished {heldDoneCount === 1 ? "item" : "items"}{" "}
                              linked to an active deploy hold will be kept.
                            </p>
                          ) : null}
                          {dirtyKeptDetails.length > 0 ? (
                            <p className="text-caption text-muted-foreground">
                              Local changes and unmerged commits stay on disk.
                            </p>
                          ) : null}
                        </div>
                        {clearableDoneCount > 0 ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={busy}
                            onClick={() => void handleClearDone()}
                          >
                            {clearingDone ? "Clearing…" : `Clear ${clearableDoneCount} finished`}
                          </Button>
                        ) : null}
                      </div>
                    </section>
                  ) : null}
                </DialogPanel>

                <DialogFooter>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={clearingDone || cleaningStorage || discardingWorktree}
                    onClick={() => setCleanupDialogOpen(false)}
                  >
                    Close
                  </Button>
                </DialogFooter>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>

      {mergeDialog && mergeDialogItem ? (
        mergeDialog.kind === "contained-in" ? (
          <VibeContainedInDialog
            key={mergeDialogItem.itemId}
            environmentId={environmentId}
            item={mergeDialogItem}
            items={snapshot?.items ?? []}
            finalFocus={ticketDialogFocus(mergeDialogItem.itemId)}
            onClose={() => setMergeDialog(null)}
          />
        ) : mergeDialog.kind === "merge-group" ? (
          <VibeMergeGroupDialog
            key={mergeDialogItem.itemId}
            environmentId={environmentId}
            item={mergeDialogItem}
            items={snapshot?.items ?? []}
            releaseApproval={releaseApproval}
            finalFocus={ticketDialogFocus(mergeDialogItem.itemId)}
            onClose={() => setMergeDialog(null)}
          />
        ) : (
          <VibeMergeAfterDialog
            key={mergeDialogItem.itemId}
            environmentId={environmentId}
            item={mergeDialogItem}
            items={snapshot?.items ?? []}
            releaseApproval={releaseApproval}
            finalFocus={ticketDialogFocus(mergeDialogItem.itemId)}
            onClose={() => setMergeDialog(null)}
          />
        )
      ) : null}

      {switchModelItem && itemRoleModelConfig ? (
        <VibeSwitchModelDialog
          key={switchModelItem.itemId}
          item={switchModelItem}
          items={snapshot?.items ?? []}
          config={itemRoleModelConfig}
          finalFocus={ticketDialogFocus(switchModelItem.itemId)}
          onClose={() => setSwitchModelItem(null)}
        />
      ) : null}

      {mergeAnywayHeld ? (
        <VibeMergeAnywayDialog
          key={mergeAnywayHeld.itemId}
          environmentId={environmentId}
          held={mergeAnywayHeld}
          live={snapshot?.items.find((item) => item.itemId === mergeAnywayHeld.itemId)}
          boardPaused={board?.status === "paused"}
          blockerTitle={blocker?.title}
          finalFocus={ticketDialogFocus(mergeAnywayHeld.itemId)}
          onClose={() => setMergeAnywayHeld(null)}
        />
      ) : null}

      {snapshot ? (
        <VibeReleaseDialog
          open={releaseOpen}
          initialTab={releaseInitialTab}
          initialHistoryReleaseId={releaseHistoryTarget?.releaseId}
          heldReleaseIds={
            releaseHistoryTarget?.holdItemId
              ? snapshot.deployHolds
                  ?.filter((hold) => hold.itemId === releaseHistoryTarget.holdItemId)
                  .map((hold) => hold.releaseId)
              : undefined
          }
          onOpenChange={setReleaseOpen}
          canMergeAnyway={canMergeAnyway}
          onCloseComplete={handleReleaseCloseComplete}
          environmentId={environmentId}
          projectId={projectId}
          projectTitle={project?.title ?? "Vibe board"}
          workspaceRoot={project?.workspaceRoot}
          repositorySnapshot={snapshot}
          releaseApproval={releaseApproval}
          releaseModelSelection={board?.releaseModelSelection ?? null}
          fallbackReleaseSelection={effectiveReviewerSelection}
          deployQueuePolicy={board?.deployQueuePolicy}
          autoDeploySettleMinutes={board?.autoDeploySettleMinutes}
          preInstallDrainMinutes={board?.preInstallDrainMinutes}
          deployMode={board?.deployMode ?? "manual"}
          deployWorkflowFiles={board?.deployWorkflowFiles ?? []}
          deployPrompt={board?.deployPrompt ?? null}
          deployModelSelection={board?.deployModelSelection ?? null}
          activeAccountSwitch={accountSwitch.providerAccountSwitch}
          addingAccount={claudeAccounts.addingClaudeAccount}
          environmentLabel={boardEnvironmentLabel}
          onSwitchReleaseProviderAccount={requestRoleProviderAccountSwitch("releaseDialog")}
          onSwitchDeployProviderAccount={requestRoleProviderAccountSwitch("deployDialog")}
          onSignInAccount={(instanceId) =>
            void accountSwitch.beginProviderAccountSwitch(instanceId)
          }
          onAddReleaseAccount={(model) => triggerAddClaudeAccount("releaseDialog", model)}
          onAddDeployAccount={(model) => triggerAddClaudeAccount("deployDialog", model)}
          onRemoveAccount={claudeAccounts.removeClaudeAccount}
          onManageAccounts={manageProviderAccounts}
          onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
          recentReleases={snapshot.recentReleases ?? []}
          failedDeployTotal={snapshot.failedDeployCount}
          activeDeployTotal={snapshot.activeDeployCount}
          instanceEntries={instanceEntries}
          envProviders={envProviders}
          environmentSettings={environmentSettings}
          tagStyles={board?.tagStyles}
          onInspectItem={openItem}
          onOpenThread={(threadId, parent) =>
            void navigate({
              to: "/$environmentId/$threadId",
              ...(parent ? { search: { vibeParent: parent } } : {}),
              params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
            })
          }
        />
      ) : null}

      <Dialog
        open={pendingDoneDropTarget !== null}
        onOpenChange={(open) => !open && setPendingDoneDropItem(null)}
      >
        <DialogContent className="sm:max-w-md">
          {(() => {
            const targetItem = pendingDoneDropTarget;
            if (!targetItem) return null;
            const graded = latestAcceptableVibeReview(
              targetItem,
              reviewsByItem.get(targetItem.itemId) ?? [],
            );
            const lowest = graded ? lowestVibeGrade(graded.grades) : null;
            const outcome = describeVibeAcceptOutcome({
              item: targetItem,
              targetReview: graded,
              releaseApproval,
              targetBranch: board?.targetBranch ?? snapshot?.baseBranch ?? null,
              activeMergeCount: shippingItemsCount,
              activeDeployCount,
            });
            const needsCaution = outcome.willStopActiveTurn || outcome.willResetWorktree;
            const dropAcceptHeld = isVibeItemAcceptHeld(targetItem, acceptHoldFor(targetItem));
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="flex items-start gap-2 pr-8 text-base">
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
                    <span className="min-w-0 wrap-anywhere">
                      {graded
                        ? `Accept Round ${graded.round}${lowest ? ` (min ${lowest})` : ""} for “${targetItem.title}”?`
                        : `Accept “${targetItem.title}” as Staged?`}
                    </span>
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
                  {dropAcceptHeld ? (
                    <p className="text-xs leading-relaxed text-amber-800 dark:text-amber-300">
                      {acceptHoldMessage}
                    </p>
                  ) : null}
                </DialogPanel>
                <DialogFooter>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={acceptingDoneDrop}
                    onClick={() => setPendingDoneDropItem(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={acceptingDoneDrop || dropAcceptHeld || !canAcceptVibeItem(targetItem)}
                    onClick={async () => {
                      const ineligibilityReason = getVibeItemAcceptIneligibilityReason(targetItem);
                      if (ineligibilityReason !== null) {
                        setPendingDoneDropItem(null);
                        toastManager.add({
                          type: "error",
                          title: "Could not accept item",
                          description: ineligibilityReason,
                        });
                        return;
                      }
                      setAcceptingDoneDrop(true);
                      try {
                        const result = await acceptItem({
                          environmentId,
                          input: {
                            itemId: targetItem.itemId,
                            ...(graded ? { reviewId: graded.reviewId } : {}),
                          },
                        });
                        if (result._tag === "Failure") {
                          const failure = squashAtomCommandFailure(result);
                          toastManager.add({
                            type: "error",
                            title: "Could not accept item",
                            description:
                              failure instanceof Error ? failure.message : String(failure),
                          });
                        } else {
                          setPendingDoneDropItem(null);
                          toastManager.add({
                            type: "success",
                            title: graded ? `Accepted Round ${graded.round}` : "Accepted as Staged",
                            description:
                              result.value.status === "merging"
                                ? "Queued for Auto-merge into the target branch."
                                : result.value.status === "ready-to-release"
                                  ? result.value.mergeAfter
                                    ? `${describeVibeMergeHold({ ...result.value, mergeAfter: result.value.mergeAfter }, timestampFormat)}.`
                                    : isVibeWaitingForMergeGroup(result.value)
                                      ? `${describeVibeMergeGroup(result.value)}.`
                                      : "Staged in Merge until approved."
                                  : "Moved to Staged.",
                          });
                        }
                      } finally {
                        setAcceptingDoneDrop(false);
                      }
                    }}
                  >
                    <CheckCircle2Icon className="size-3.5" aria-hidden="true" />
                    {acceptingDoneDrop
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

      <Dialog open={customAgentsOpen} onOpenChange={setCustomAgentsOpen}>
        <DialogContent className="sm:max-w-xs">
          <DialogHeader>
            <DialogTitle className="text-base">Custom concurrent agents</DialogTitle>
            <DialogDescription className="text-xs">
              Choose how many agents can run simultaneously on this board (1–
              {VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD}).
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-2">
            <Input
              type="number"
              size="sm"
              className={cn(VIBE_NUMERIC_INPUT_CLASS, "w-full sm:max-md:[&_input]:text-base")}
              inputClassName={VIBE_NUMERIC_INPUT_INNER_CLASS}
              inputMode="numeric"
              min={1}
              max={VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD}
              autoFocus={!isCoarsePointerDevice()}
              value={customAgentsInput}
              onChange={(event) => {
                setCustomAgentsInput(event.target.value);
                setCustomAgentsError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  const parsed = Number.parseInt(customAgentsInput.trim(), 10);
                  if (
                    !Number.isInteger(parsed) ||
                    parsed < 1 ||
                    parsed > VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD
                  ) {
                    setCustomAgentsError(
                      `Enter a whole number between 1 and ${VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD}.`,
                    );
                    return;
                  }
                  void updateBoard({
                    environmentId,
                    input: { projectId, maxConcurrentAgents: parsed },
                  });
                  setCustomAgentsOpen(false);
                }
              }}
            />
            {customAgentsError ? (
              <p className="text-xs text-destructive">{customAgentsError}</p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setCustomAgentsOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => {
                const parsed = Number.parseInt(customAgentsInput.trim(), 10);
                if (
                  !Number.isInteger(parsed) ||
                  parsed < 1 ||
                  parsed > VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD
                ) {
                  setCustomAgentsError(
                    `Enter a whole number between 1 and ${VIBE_MAX_CONCURRENT_AGENTS_PER_BOARD}.`,
                  );
                  return;
                }
                void updateBoard({
                  environmentId,
                  input: { projectId, maxConcurrentAgents: parsed },
                });
                setCustomAgentsOpen(false);
              }}
            >
              Apply
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ProviderAccountActionDialog
        environmentId={environmentId}
        environmentLabel={boardEnvironmentLabel}
        providers={envProviders}
        pending={accountSwitch.pendingProviderAccountAction}
        onClose={accountSwitch.clearPendingProviderAccountSwitch}
        onConfirm={accountSwitch.confirmProviderAccountSwitch}
        renderClaudeAccounts={renderDialogClaudeAccounts}
      />
      {accountSwitch.providerAccountSwitch && !accountSwitch.providerAccountSwitchHidden ? (
        <ProviderAccountSwitchOverlay
          environmentLabel={boardEnvironmentLabel ?? undefined}
          state={accountSwitch.providerAccountSwitch}
          provider={
            envProviders.find(
              (provider) => provider.instanceId === accountSwitch.providerAccountSwitch?.instanceId,
            ) ?? null
          }
          cancelling={accountSwitch.providerAccountSwitchCancelling}
          submittingCode={accountSwitch.providerAccountSwitchSubmittingCode}
          onCancel={() => void accountSwitch.cancelActiveProviderAccountSwitch()}
          onDismiss={accountSwitch.dismissProviderAccountSwitch}
          onOpenAuthLink={accountSwitch.openProviderAuthenticationLink}
          onOpenAuthLinkHere={
            accountSwitch.providerAuthOpensHere
              ? accountSwitch.openProviderAuthenticationLinkHere
              : undefined
          }
          onRetry={accountSwitch.retryProviderAccountSwitch}
          onSubmitAuthCode={accountSwitch.submitActiveProviderAuthenticationCode}
        />
      ) : null}

      {/* New Vibe item dialog with Auto triage + Manual tabs, tags, and media paste */}
      <Dialog
        open={createOpen}
        onOpenChange={(nextOpen) => {
          setCreateOpen(nextOpen);
          if (!nextOpen) {
            setEditingFailedIntakeRun(null);
            setKeptFailedAttachments([]);
            setCreateError(null);
          }
        }}
      >
        <DialogContent
          ref={createDialogPopupRef}
          initialFocus={() => {
            if (isCoarsePointerDevice()) {
              return createDialogPopupRef.current;
            }
            return createMode === "auto"
              ? (createAutoPromptRef.current ?? createDialogPopupRef.current)
              : (createManualTitleRef.current ?? createDialogPopupRef.current);
          }}
          className="max-w-lg"
          onPaste={handleCreateDialogPaste}
          onDragEnter={(event) => {
            if (!Array.from(event.dataTransfer.types).includes("Files")) return;
            createDragDepthRef.current += 1;
            setCreateDragOver(true);
          }}
          onDragOver={(event) => {
            if (Array.from(event.dataTransfer.types).includes("Files")) {
              event.preventDefault();
            }
          }}
          onDragLeave={(event) => {
            if (!Array.from(event.dataTransfer.types).includes("Files")) return;
            createDragDepthRef.current = Math.max(0, createDragDepthRef.current - 1);
            if (createDragDepthRef.current === 0) {
              setCreateDragOver(false);
            }
          }}
          onDrop={(event) => {
            createDragDepthRef.current = 0;
            setCreateDragOver(false);
            handleCreateDialogDrop(event);
          }}
        >
          <DialogHeader className="shrink-0 max-sm:px-4 max-sm:pt-4 max-sm:pb-2.5 max-md:[[data-keyboard-open=true]_&]:gap-1 max-md:[[data-keyboard-open=true]_&]:px-4 max-md:[[data-keyboard-open=true]_&]:py-2">
            <div className="flex flex-wrap items-center justify-between gap-2 pr-8 max-md:[[data-keyboard-open=true]_&]:flex-nowrap max-md:[[data-keyboard-open=true]_&]:gap-1.5">
              <div className="flex min-w-0 items-center gap-2 max-md:[[data-keyboard-open=true]_&]:gap-1.5">
                <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-primary/10 text-primary max-sm:[[data-keyboard-open=true]_&]:hidden">
                  <SparklesIcon className="size-3.5" />
                </span>
                <DialogTitle className="max-md:[[data-keyboard-open=true]_&]:truncate max-md:[[data-keyboard-open=true]_&]:text-sm">
                  {editingFailedIntakeRun !== null && createMode === "auto"
                    ? "Edit & retry Auto-route"
                    : "New Vibe request"}
                </DialogTitle>
              </div>
              <div
                role="tablist"
                aria-label="New request mode"
                className="inline-flex max-w-full shrink-0 flex-wrap rounded-lg border border-border/80 bg-muted/50 p-0.5 text-xs"
                onKeyDown={(event) => {
                  let nextMode: "auto" | "manual" | null = null;
                  if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
                    nextMode = createMode === "auto" ? "manual" : "auto";
                  } else if (event.key === "Home") {
                    nextMode = "auto";
                  } else if (event.key === "End") {
                    nextMode = "manual";
                  }
                  if (!nextMode) return;
                  event.preventDefault();
                  setCreateMode(nextMode);
                  setCreateError(null);
                  const nextTab =
                    nextMode === "auto" ? createAutoTabRef.current : createManualTabRef.current;
                  nextTab?.focus();
                }}
              >
                <button
                  ref={createAutoTabRef}
                  id="vibe-create-tab-auto"
                  type="button"
                  role="tab"
                  aria-selected={createMode === "auto"}
                  aria-controls="vibe-create-tabpanel-auto"
                  tabIndex={createMode === "auto" ? 0 : -1}
                  onClick={() => {
                    setCreateMode("auto");
                    setCreateError(null);
                  }}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors max-md:[[data-keyboard-open=true]_&]:px-2 max-md:[[data-keyboard-open=true]_&]:py-0.5",
                    createMode === "auto"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <SparklesIcon className="size-3" />
                  Auto
                </button>
                <button
                  ref={createManualTabRef}
                  id="vibe-create-tab-manual"
                  type="button"
                  role="tab"
                  aria-selected={createMode === "manual"}
                  aria-controls="vibe-create-tabpanel-manual"
                  tabIndex={createMode === "manual" ? 0 : -1}
                  onClick={() => {
                    setCreateMode("manual");
                    setCreateError(null);
                  }}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors max-md:[[data-keyboard-open=true]_&]:px-2 max-md:[[data-keyboard-open=true]_&]:py-0.5",
                    createMode === "manual"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <PlusIcon className="size-3" />
                  Manual
                </button>
              </div>
            </div>
            <DialogDescription className="max-md:[[data-keyboard-open=true]_&]:hidden">
              {createMode === "auto"
                ? "Drop a quick bug report, tweak, or screenshots. An agent routes it to the right active thread/item or creates a new card with the right tags."
                : "Add a structured task to the queue. The Builder implements it in its own chat, then an independent Reviewer grades the work before landing."}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-3.5 max-sm:px-4 max-sm:pb-3 max-md:[[data-keyboard-open=true]_&]:gap-2 max-md:[[data-keyboard-open=true]_&]:px-4 max-md:[[data-keyboard-open=true]_&]:pb-2">
            <input
              ref={createAttachmentInputRef}
              type="file"
              accept="image/*,.heic,.heif"
              multiple
              className="hidden"
              disabled={creating || newAttachments.length >= VIBE_MAX_ITEM_ATTACHMENTS}
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = "";
                if (creatingRef.current) return;
                void addNewItemFiles(files, "pick");
              }}
            />
            {canChooseRetention ? (
              <div className="max-md:[[data-keyboard-open=true]_&]:hidden">
                <KeepWorktreeSwitch
                  checked={
                    keepChoice ?? projectKeep ?? environmentSettings.keepVibeWorktrees ?? false
                  }
                  disabled={creating || savingRetention}
                  onChange={setKeepChoice}
                >
                  Keep after completion or deletion.{" "}
                  {keepChoice !== undefined
                    ? "This project will remember your choice."
                    : projectKeep != null
                      ? "Using this project’s last choice."
                      : "Following Settings."}
                  {projectKeep != null ? (
                    <button
                      type="button"
                      disabled={creating || savingRetention}
                      onClick={() => void resetRetentionDefault()}
                      className="ml-1 font-medium text-foreground underline underline-offset-2"
                    >
                      Use Settings default
                    </button>
                  ) : null}
                </KeepWorktreeSwitch>
              </div>
            ) : null}
            {createError ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/35 bg-destructive/10 px-3 py-1.5 text-xs leading-snug text-destructive"
              >
                <VibeCollapsibleText text={createError} expandLabel="Show full error" />
              </div>
            ) : null}

            {createMode === "auto" ? (
              <div
                id="vibe-create-tabpanel-auto"
                role="tabpanel"
                aria-labelledby="vibe-create-tab-auto"
                className="flex flex-col gap-3 max-md:[[data-keyboard-open=true]_&]:gap-2"
              >
                {envProviders.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <button
                      type="button"
                      data-slot="vibe-auto-model-compact-toggle"
                      aria-expanded={mobileModelControlsExpanded}
                      aria-controls="vibe-auto-model-controls"
                      onClick={() => setMobileModelControlsExpanded((prev) => !prev)}
                      className="hidden h-7 w-full items-center justify-between gap-2 rounded-md border border-border/75 bg-muted/40 px-2.5 text-left text-xs text-foreground transition-colors hover:bg-muted/70 max-md:[[data-keyboard-open=true]_&]:inline-flex"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="shrink-0 text-caption text-muted-foreground">Model</span>
                        <span className="min-w-0 truncate font-medium">
                          {autoIntakeCompactModelLabel}
                        </span>
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-caption text-muted-foreground">
                        <span>{mobileModelControlsExpanded ? "Hide" : "Change"}</span>
                        {mobileModelControlsExpanded ? (
                          <ChevronUpIcon className="size-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                        )}
                      </span>
                    </button>
                    <div
                      id="vibe-auto-model-controls"
                      className={cn(
                        "flex flex-col gap-1.5",
                        !mobileModelControlsExpanded &&
                          "max-md:[[data-keyboard-open=true]_&]:hidden",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2 max-md:[[data-keyboard-open=true]_&]:hidden">
                        <span className="text-xs font-medium text-foreground">
                          {environmentSettings.chatMode === "shared-backend"
                            ? "Auto-route provider"
                            : "Auto-route model & account"}
                        </span>
                        <span className="text-caption text-muted-foreground">
                          Remembered for this project
                        </span>
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {environmentSettings.chatMode === "shared-backend" ? (
                          <VibeSharedProvider
                            settings={environmentSettings}
                            providers={envProviders}
                            assigned={effectiveAutoIntakeSelection}
                            label="Auto-route"
                            disabled={creating}
                            onSelect={updateAutoIntakeModel}
                          />
                        ) : (
                          <>
                            <ProviderModelPicker
                              environmentId={environmentId}
                              activeInstanceId={effectiveAutoIntakeSelection.instanceId}
                              model={effectiveAutoIntakeSelection.model}
                              lockedProvider={null}
                              instanceEntries={instanceEntries}
                              modelOptionsByInstance={autoIntakeModelOptionsByInstance}
                              triggerVariant="outline"
                              triggerClassName="h-9 min-w-0 flex-[1_1_8rem] max-w-none bg-background/80 text-xs text-foreground/90 hover:text-foreground"
                              triggerAriaLabel="Auto-route model"
                              onSwitchProviderAccount={requestRoleProviderAccountSwitch(
                                "autoIntake",
                              )}
                              onInstanceModelChange={(
                                instanceId: ProviderInstanceId,
                                model: string,
                              ) => {
                                const nextSelection = selectAppModelWithHighEffort(
                                  effectiveAutoIntakeSelection,
                                  createModelSelection(instanceId, model),
                                  envProviders,
                                );
                                updateAutoIntakeModel(nextSelection);
                              }}
                            />
                            <TraitsPicker
                              provider={activeAutoIntakeEntry?.driverKind ?? DEFAULT_DRIVER_KIND}
                              models={activeAutoIntakeEntry?.models ?? []}
                              model={effectiveAutoIntakeSelection.model}
                              prompt=""
                              onPromptChange={() => {}}
                              modelOptions={effectiveAutoIntakeSelection.options}
                              allowPromptInjectedEffort={false}
                              triggerVariant="outline"
                              triggerClassName="h-9 max-w-full shrink-0 bg-background/80 text-xs text-foreground/90 hover:text-foreground"
                              onModelOptionsChange={(nextOptions) => {
                                updateAutoIntakeModel(
                                  createModelSelection(
                                    effectiveAutoIntakeSelection.instanceId,
                                    effectiveAutoIntakeSelection.model,
                                    nextOptions,
                                  ),
                                );
                              }}
                            />
                            <ProviderAccountSwitcher
                              providers={envProviders}
                              activeInstanceId={effectiveAutoIntakeSelection.instanceId}
                              activeSwitch={accountSwitch.providerAccountSwitch}
                              activeModel={effectiveAutoIntakeSelection.model}
                              environmentId={environmentId}
                              triggerLabel="Auto-route provider account"
                              onSwitchUser={requestRoleProviderAccountSwitch("autoIntake")}
                              onUseAccount={(instanceId, model) => {
                                const nextSelection = selectAppModelWithHighEffort(
                                  effectiveAutoIntakeSelection,
                                  createModelSelection(instanceId, model),
                                  envProviders,
                                );
                                updateAutoIntakeModel(nextSelection);
                              }}
                              onSignInAccount={(instanceId) =>
                                void accountSwitch.beginProviderAccountSwitch(instanceId)
                              }
                              addingAccount={claudeAccounts.addingClaudeAccount}
                              onAddAccount={() =>
                                triggerAddClaudeAccount(
                                  "autoIntake",
                                  effectiveAutoIntakeSelection.model,
                                )
                              }
                              selectionContext={`Choose an account for Auto-route on ${boardEnvironmentLabel ? notificationDisplayText(boardEnvironmentLabel) : "this environment"}. Your selection is saved for this project.`}
                              onRemoveAccount={claudeAccounts.removeClaudeAccount}
                              onManageAccounts={manageProviderAccounts}
                              onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
                            />{" "}
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-col gap-1.5 max-md:[[data-keyboard-open=true]_&]:gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="vibe-auto-prompt"
                      className="text-xs font-medium text-foreground"
                    >
                      Request
                    </label>
                    {editingFailedIntakeRun !== null ? (
                      <span className="text-caption text-muted-foreground">
                        Retrying failed request
                      </span>
                    ) : null}
                  </div>
                  {editingFailedIntakeRun !== null && keptFailedAttachments.length > 0 ? (
                    <div
                      data-slot="vibe-retry-kept-attachments"
                      aria-label={`Preserved attachments (${keptFailedAttachments.length})`}
                      className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border/70 bg-muted/35 px-2.5 py-1.5"
                    >
                      <span className="text-caption font-medium text-muted-foreground">
                        Kept from failed request:
                      </span>
                      {keptFailedAttachments.map((attachment) => (
                        <span
                          key={attachment.id}
                          className="inline-flex max-w-48 items-center gap-1 rounded-md border border-border/80 bg-background/90 px-2 py-0.5 text-caption text-foreground"
                        >
                          <span className="min-w-0 truncate" title={attachment.name}>
                            {attachment.name}
                          </span>
                          <button
                            type="button"
                            aria-label={`Remove preserved attachment ${attachment.name}`}
                            disabled={creating}
                            onClick={() =>
                              setKeptFailedAttachments((prev) =>
                                prev.filter((entry) => entry.id !== attachment.id),
                              )
                            }
                            className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                          >
                            <XIcon className="size-2.5" aria-hidden="true" />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <VibeRequestComposer
                    id="vibe-auto-prompt"
                    textareaRef={createAutoPromptRef}
                    value={autoPrompt}
                    onChange={setAutoPrompt}
                    onSubmitShortcut={() => void handleAutoIntake()}
                    rows={4}
                    disabled={creating}
                    textareaClassName="min-h-28 max-sm:min-h-24 max-h-72 max-md:[[data-keyboard-open=true]_&]:min-h-20 max-md:[[data-keyboard-open=true]_&]:max-h-36"
                    placeholder="e.g. Shadows flicker on the bridge at sunset — see screenshot. Check if an active task already owns lighting or queue a high-priority bug."
                    ariaLabel="Auto request"
                    attachments={newAttachments}
                    maxAttachments={VIBE_MAX_ITEM_ATTACHMENTS}
                    onPickFiles={() => createAttachmentInputRef.current?.click()}
                    onRemoveAttachment={removeNewAttachment}
                    attachmentFeedback={attachmentFeedback}
                    statusAnnouncement={attachmentStatusMessage}
                    isDragOver={createDragOver}
                  />
                </div>
              </div>
            ) : (
              <div
                id="vibe-create-tabpanel-manual"
                role="tabpanel"
                aria-labelledby="vibe-create-tab-manual"
                className="flex flex-col gap-3.5 max-md:[[data-keyboard-open=true]_&]:gap-2"
              >
                <div className="flex flex-col gap-1.5 max-md:[[data-keyboard-open=true]_&]:gap-1">
                  <label
                    htmlFor="vibe-new-title"
                    className={cn(VIBE_FIELD_LABEL_CLASS, "text-xs text-foreground")}
                  >
                    Title
                  </label>
                  <Input
                    ref={createManualTitleRef}
                    id="vibe-new-title"
                    size="sm"
                    className={cn(VIBE_COMPACT_INPUT_CLASS, "w-full")}
                    inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
                    value={newTitle}
                    onChange={(event) => setNewTitle(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                        event.preventDefault();
                        void handleCreateItem();
                        return;
                      }
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.altKey &&
                        !event.metaKey &&
                        !event.ctrlKey
                      ) {
                        event.preventDefault();
                        createManualDescriptionRef.current?.focus();
                      }
                    }}
                    enterKeyHint="next"
                    placeholder="e.g. Add keyboard navigation to the Kanban board"
                    aria-label="New item title"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <button
                    type="button"
                    data-slot="vibe-manual-meta-compact-toggle"
                    aria-expanded={mobileManualMetaExpanded}
                    aria-controls="vibe-manual-meta-controls"
                    onClick={() => setMobileManualMetaExpanded((prev) => !prev)}
                    className="hidden h-7 w-full items-center justify-between gap-2 rounded-md border border-border/75 bg-muted/40 px-2.5 text-left text-xs text-foreground transition-colors hover:bg-muted/70 max-md:[[data-keyboard-open=true]_&]:inline-flex"
                  >
                    <span className="min-w-0 truncate font-medium">{manualMetaCompactLabel}</span>
                    <span className="inline-flex shrink-0 items-center gap-1 text-caption text-muted-foreground">
                      <span>{mobileManualMetaExpanded ? "Hide" : "Options"}</span>
                      {mobileManualMetaExpanded ? (
                        <ChevronUpIcon className="size-3.5" aria-hidden="true" />
                      ) : (
                        <ChevronDownIcon className="size-3.5" aria-hidden="true" />
                      )}
                    </span>
                  </button>
                  <div
                    id="vibe-manual-meta-controls"
                    className={cn(
                      "grid grid-cols-2 gap-2.5",
                      !mobileManualMetaExpanded && "max-md:[[data-keyboard-open=true]_&]:hidden",
                    )}
                  >
                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium text-foreground">Type</span>
                      <Select
                        value={newItemType ?? "__none__"}
                        onValueChange={(value) =>
                          setNewItemType(
                            value && value !== "__none__" ? (value as VibeItemType) : null,
                          )
                        }
                      >
                        <SelectTrigger
                          size="sm"
                          aria-label="New item type"
                          className="w-full min-w-0"
                        >
                          {newItemType ? VIBE_ITEM_TYPE_META[newItemType].label : "None"}
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="__none__">None</SelectItem>
                          {VIBE_ITEM_TYPES.map((type) => (
                            <SelectItem key={type} value={type}>
                              {VIBE_ITEM_TYPE_META[type].label}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium text-foreground">Priority</span>
                      <Select
                        value={newPriority ?? "__none__"}
                        onValueChange={(value) =>
                          setNewPriority(
                            value && value !== "__none__" ? (value as VibeItemPriority) : null,
                          )
                        }
                      >
                        <SelectTrigger
                          size="sm"
                          aria-label="New item priority"
                          className="w-full min-w-0"
                        >
                          {newPriority ? VIBE_PRIORITY_META[newPriority].label : "None"}
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value="__none__">None</SelectItem>
                          {VIBE_ITEM_PRIORITIES.map((priority) => (
                            <SelectItem key={priority} value={priority}>
                              {VIBE_PRIORITY_META[priority].label}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5 max-md:[[data-keyboard-open=true]_&]:gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="vibe-new-description"
                      className="text-xs font-medium text-foreground"
                    >
                      Brief &amp; acceptance criteria
                    </label>
                    <span className="text-caption text-muted-foreground max-md:[[data-keyboard-open=true]_&]:hidden">
                      Markdown supported
                    </span>
                  </div>
                  <VibeRequestComposer
                    id="vibe-new-description"
                    textareaRef={createManualDescriptionRef}
                    value={newDescription}
                    onChange={setNewDescription}
                    onSubmitShortcut={() => void handleCreateItem()}
                    rows={4}
                    disabled={creating}
                    textareaClassName="min-h-26 max-sm:min-h-22 max-h-72 max-md:[[data-keyboard-open=true]_&]:min-h-18 max-md:[[data-keyboard-open=true]_&]:max-h-32"
                    placeholder="Describe the goal, edge cases, constraints, and how it should be verified…"
                    ariaLabel="New item description"
                    attachments={newAttachments}
                    maxAttachments={VIBE_MAX_ITEM_ATTACHMENTS}
                    onPickFiles={() => createAttachmentInputRef.current?.click()}
                    onRemoveAttachment={removeNewAttachment}
                    attachmentFeedback={attachmentFeedback}
                    statusAnnouncement={attachmentStatusMessage}
                    isDragOver={createDragOver}
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <span id={newFastModeLabelId} className="text-xs font-medium text-foreground">
                    Build &amp; review mode
                  </span>
                  <VibeFastModePicker
                    value={newFastMode}
                    onChange={setNewFastMode}
                    board={board}
                    disabled={creating}
                    labelId={newFastModeLabelId}
                  />
                </div>

                <VibeSkipReviewField
                  checked={newSkipReview}
                  onChange={setNewSkipReview}
                  disabled={creating}
                />

                <VibePriorityAllocationField
                  checked={newPriorityAllocation}
                  onChange={setNewPriorityAllocation}
                  scheduled={newScheduleDraft.mode !== "none" && newScheduleDraft.priority}
                  disabled={creating}
                />

                {(board?.hostResources?.length ?? 0) > 0 ? (
                  <VibeRequiredResourcesSelector
                    availableResources={board?.hostResources ?? []}
                    selected={newRequiredResources}
                    onChange={setNewRequiredResources}
                    disabled={creating}
                    deviceHardware={snapshot?.deviceHardware}
                    deviceLabel={boardEnvironmentLabel ?? undefined}
                    idPrefix="vibe-create-required-resources"
                  />
                ) : null}

                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-foreground">Tags</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {newTags.map((tag) => (
                      <span
                        key={tag}
                        className={cn(
                          "inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-caption font-medium",
                          vibeCustomTagClassName(tag, board?.tagStyles),
                        )}
                      >
                        <span className="min-w-0 truncate">{tag}</span>
                        <button
                          type="button"
                          aria-label={`Remove tag ${tag}`}
                          onClick={() =>
                            setNewTags((prev) => prev.filter((entry) => entry !== tag))
                          }
                          className="grid size-4 shrink-0 place-items-center rounded-full opacity-70 hover:opacity-100"
                        >
                          <XIcon className="size-2.5" />
                        </button>
                      </span>
                    ))}
                    {newTags.length < VIBE_MAX_TAGS_PER_ITEM ? (
                      <VibeInlineTagAdder
                        onAddTag={addDraftTag}
                        pillSize="sm"
                        inputAriaLabel="Add tag"
                        placeholder="Add tag…"
                        resetKey={`${createOpen ? "open" : "closed"}:${createMode}`}
                      />
                    ) : null}
                  </div>
                  {availableManualCuratedTags.length > 0 &&
                  newTags.length < VIBE_MAX_TAGS_PER_ITEM ? (
                    <div
                      role="group"
                      aria-label="Curated tags"
                      className="flex flex-wrap items-center gap-1"
                    >
                      {availableManualCuratedTags.map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          aria-label={`Add tag ${tag}`}
                          onClick={() => addDraftTag(tag)}
                          className="inline-flex items-center gap-0.5 rounded-full border border-border/70 bg-background/60 px-2 py-0.5 text-micro font-medium text-muted-foreground transition-colors hover:border-primary/45 hover:bg-accent hover:text-foreground"
                        >
                          <PlusIcon className="size-2.5 opacity-70" aria-hidden="true" />
                          <span>{tag}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                {/* Optional schedule / recurrence */}
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <ClockIcon className="size-3 text-muted-foreground" aria-hidden="true" />
                      Schedule
                    </span>
                    <button
                      type="button"
                      data-slot="vibe-create-schedule-toggle"
                      aria-expanded={newScheduleOpen}
                      onClick={() => {
                        const nextOpen = !newScheduleOpen;
                        setNewScheduleOpen(nextOpen);
                        if (nextOpen && newScheduleDraft.mode === "none") {
                          setNewScheduleDraft({
                            ...createDefaultVibeScheduleDraft(Date.now()),
                            mode: "once",
                          });
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                    >
                      {newScheduleOpen
                        ? "Hide"
                        : newScheduleDraft.mode === "none"
                          ? "Schedule or repeat…"
                          : "Edit schedule"}
                    </button>
                  </div>
                  {newScheduleOpen ? (
                    <VibeScheduleEditor
                      draft={newScheduleDraft}
                      onChange={setNewScheduleDraft}
                      disabled={creating}
                      compact
                    />
                  ) : newScheduleDraft.mode !== "none" ? (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-indigo-500/30 bg-indigo-500/[0.06] px-2.5 py-1.5 text-caption text-indigo-800 dark:text-indigo-200">
                      <span className="truncate">
                        {(() => {
                          const res = draftToVibeSchedule(
                            newScheduleDraft,
                            new Date().toISOString(),
                          );
                          if (!res.ok) return res.error;
                          const info = getVibeItemSchedulePresentation(
                            {
                              status: "queued",
                              startedAt: null,
                              workerThreadId: null,
                              schedule: res.schedule,
                              nextRunAt: res.nextRunAt,
                              lastTriggeredAt: null,
                            },
                            Date.now(),
                          );
                          return info.fullTooltip ?? "Scheduled";
                        })()}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setNewScheduleDraft(createDefaultVibeScheduleDraft(Date.now()))
                        }
                        className="shrink-0 font-medium underline underline-offset-2"
                      >
                        Clear
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            )}
          </DialogPanel>
          <DialogFooter className="shrink-0 max-sm:px-4 max-sm:py-3 sm:items-center sm:justify-between max-md:[[data-keyboard-open=true]_&]:px-4 max-md:[[data-keyboard-open=true]_&]:py-2">
            <span className="hidden text-caption text-muted-foreground sm:pointer-fine:inline">
              Press{" "}
              <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-micro">
                {isMacShortcuts ? "⌘↵" : "Ctrl+↵"}
              </kbd>{" "}
              {createMode === "auto" ? "to route" : "to queue"}
            </span>
            <div className="flex flex-col-reverse gap-2 sm:flex-row max-md:[[data-keyboard-open=true]_&]:flex-row max-md:[[data-keyboard-open=true]_&]:justify-end">
              <Button
                type="button"
                variant="ghost"
                disabled={creating}
                onClick={() => setCreateOpen(false)}
              >
                Cancel
              </Button>
              {createMode === "auto" ? (
                <Button
                  type="button"
                  disabled={
                    creating ||
                    (autoPrompt.trim().length === 0 &&
                      newAttachments.length === 0 &&
                      (editingFailedIntakeRun === null || keptFailedAttachments.length === 0))
                  }
                  onClick={() => void handleAutoIntake()}
                >
                  <SparklesIcon className="size-3.5" />
                  {creating
                    ? "Routing…"
                    : editingFailedIntakeRun !== null
                      ? "Retry Auto-route"
                      : "Auto-route"}
                </Button>
              ) : (
                <Button
                  type="button"
                  disabled={creating || newTitle.trim().length === 0}
                  onClick={() => void handleCreateItem()}
                >
                  {newScheduleDraft.mode !== "none" ? (
                    <ClockIcon className="size-3.5" />
                  ) : (
                    <PlusIcon className="size-3.5" />
                  )}
                  {creating
                    ? "Adding…"
                    : newScheduleDraft.mode !== "none"
                      ? "Schedule item"
                      : "Add to queue"}
                </Button>
              )}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <VibeBoardSteerDialog
        open={boardSteerOpen}
        onOpenChange={setBoardSteerOpen}
        environmentId={environmentId}
        projectTitle={project?.title ?? "Vibe"}
        steering={boardSteering}
        stopping={stoppingBoardSteer}
        onStop={() => void handleStopBoardSteer()}
        onSteer={handleSteerBoard}
        // On phones the menu row that opened the dialog has closed with its menu.
        finalFocus={() =>
          mobileMenuToggleRef.current?.offsetWidth ? mobileMenuToggleRef.current : true
        }
      />
    </div>
  );
  return (
    <VibeBoardFastModeProvider value={board?.fastMode === true}>{page}</VibeBoardFastModeProvider>
  );
}

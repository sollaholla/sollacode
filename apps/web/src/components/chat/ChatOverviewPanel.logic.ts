import type { OrchestrationThreadActivity, VcsStatusResult } from "@t3tools/contracts";
import { WAITING_FOR_SLOT_LABEL } from "@t3tools/client-runtime/state/slot-wait";
import { isAutoResumePendingWork } from "../../agentMode";
import { isSideChatActivelyWorking } from "../../sideChat";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import type { Thread, ThreadShell } from "../../types";
import { hasUnseenCompletion, parseTimestampMs, resolveSidebarV2Status } from "../Sidebar.logic";
import { TIMELINE_CONTENT_MAX_WIDTH } from "./MessagesTimeline.logic";

export const CHAT_OVERVIEW_MIN_WIDTH = 204;
export const CHAT_OVERVIEW_MAX_WIDTH = 280;
export const CHAT_OVERVIEW_INNER_GAP = 16;
export const CHAT_OVERVIEW_OUTER_MARGIN = 16;
export const CHAT_OVERVIEW_MIN_HEIGHT = 280;
export const CHAT_OVERVIEW_MIN_PANE_WIDTH =
  TIMELINE_CONTENT_MAX_WIDTH +
  2 * (CHAT_OVERVIEW_MIN_WIDTH + CHAT_OVERVIEW_INNER_GAP + CHAT_OVERVIEW_OUTER_MARGIN);

export interface ChatOverviewVisibilityInput {
  readonly embeddedSideChat: boolean;
  /** An embedded side chat whose panel fills the window shows its own overview. */
  readonly embeddedPanelMaximized?: boolean;
  readonly rightPanelOpen: boolean;
  readonly terminalMainSurfaceActive: boolean;
  readonly isDraftHeroState: boolean;
  readonly compactLayout: boolean;
}

/**
 * Whether the chat surface itself allows the ambient right-gutter overview rail.
 * Disappears whenever the right sidebar is open, the thread is an embedded side
 * chat (unless its panel is maximized, when it is the chat on screen), terminal
 * mode owns the pane, the draft hero is active, or the viewport is in
 * compact/mobile sheet layout.
 */
export function shouldAllowChatOverviewPanel(input: ChatOverviewVisibilityInput): boolean {
  return (
    (!input.embeddedSideChat || input.embeddedPanelMaximized === true) &&
    !input.rightPanelOpen &&
    !input.terminalMainSurfaceActive &&
    !input.isDraftHeroState &&
    !input.compactLayout
  );
}

/**
 * Computes how wide the overview rail can sit in the empty right margin beside
 * the centered chat column without overlapping messages. Returns `null` as soon
 * as the pane is too narrow or too short so portrait mobile, tablet, and split
 * windows stay completely unobstructed.
 */
export function resolveChatOverviewPanelWidth(
  paneWidth: number,
  paneHeight: number,
): number | null {
  if (!Number.isFinite(paneWidth) || !Number.isFinite(paneHeight)) {
    return null;
  }
  if (paneWidth <= 0 || paneHeight < CHAT_OVERVIEW_MIN_HEIGHT) {
    return null;
  }
  const rightGutter = Math.floor((paneWidth - TIMELINE_CONTENT_MAX_WIDTH) / 2);
  const availableWidth = rightGutter - CHAT_OVERVIEW_INNER_GAP - CHAT_OVERVIEW_OUTER_MARGIN;
  if (availableWidth < CHAT_OVERVIEW_MIN_WIDTH) {
    return null;
  }
  return Math.min(CHAT_OVERVIEW_MAX_WIDTH, availableWidth);
}

export type SideChatOverviewStatusKind =
  | "approval"
  | "input"
  | "waiting-for-slot"
  | "working"
  | "failed"
  | "done"
  | "idle";

export interface SideChatOverviewStatus {
  readonly kind: SideChatOverviewStatusKind;
  readonly label: string;
  readonly dotClassName: string;
  readonly labelClassName: string;
  readonly priority: number;
}

export interface ResolveSideChatOverviewStatusInput {
  readonly thread: ThreadShell;
  readonly lastVisitedAt?: string | undefined;
  readonly hasStartupResume?: boolean | undefined;
  readonly nowMs?: number | undefined;
}

export function resolveSideChatOverviewStatus(
  input: ResolveSideChatOverviewStatusInput,
): SideChatOverviewStatus {
  const { thread, lastVisitedAt, hasStartupResume = false, nowMs = Date.now() } = input;
  const ownStatus = resolveSidebarV2Status(thread, nowMs);

  if (ownStatus === "approval") {
    return {
      kind: "approval",
      label: "Needs approval",
      dotClassName: "bg-amber-500",
      labelClassName: "text-amber-700 dark:text-amber-400",
      priority: 5,
    };
  }
  if (ownStatus === "input") {
    return {
      kind: "input",
      label: "Needs input",
      dotClassName: "bg-amber-500",
      labelClassName: "text-amber-700 dark:text-amber-400",
      priority: 4,
    };
  }
  if (ownStatus === "waiting-for-slot") {
    return {
      kind: "waiting-for-slot",
      label: WAITING_FOR_SLOT_LABEL,
      dotClassName: "bg-muted-foreground",
      labelClassName: "text-muted-foreground",
      priority: 3,
    };
  }
  if (
    ownStatus === "working" ||
    isSideChatActivelyWorking(thread) ||
    isAutoResumePendingWork(thread.pendingWork) ||
    hasStartupResume
  ) {
    return {
      kind: "working",
      label: "Working",
      dotClassName: "bg-amber-400",
      labelClassName: "text-amber-700 dark:text-amber-300",
      priority: 3,
    };
  }
  if (ownStatus === "failed" || thread.latestTurn?.state === "error") {
    return {
      kind: "failed",
      label: "Error",
      dotClassName: "bg-destructive",
      labelClassName: "text-destructive",
      priority: 3,
    };
  }
  if (hasUnseenCompletion({ ...thread, lastVisitedAt })) {
    return {
      kind: "done",
      label: "Done",
      dotClassName: "bg-emerald-500",
      labelClassName: "text-emerald-600 dark:text-emerald-400",
      priority: 2,
    };
  }
  return {
    kind: "idle",
    label: "",
    dotClassName: "bg-muted-foreground/45",
    labelClassName: "text-muted-foreground",
    priority: 1,
  };
}

function sideChatRecencyMs(thread: ThreadShell): number {
  const candidate =
    thread.latestTurn?.completedAt ??
    thread.latestTurn?.startedAt ??
    thread.latestUserMessageAt ??
    thread.updatedAt;
  return parseTimestampMs(candidate);
}

export function sortSideChatsForOverview(
  sideChats: ReadonlyArray<ThreadShell>,
  statusById: ReadonlyMap<string, SideChatOverviewStatus>,
): ThreadShell[] {
  return [...sideChats].toSorted((left, right) => {
    const leftPriority = statusById.get(left.id)?.priority ?? 1;
    const rightPriority = statusById.get(right.id)?.priority ?? 1;
    if (leftPriority !== rightPriority) {
      return rightPriority - leftPriority;
    }
    const timeDelta = sideChatRecencyMs(right) - sideChatRecencyMs(left);
    if (timeDelta !== 0) {
      return timeDelta;
    }
    return left.title.localeCompare(right.title);
  });
}

export interface SideChatOutputPreview {
  readonly text: string;
  readonly kind: "assistant" | "activity" | "user" | "loading" | "empty";
}

const SKIPPED_PREVIEW_ACTIVITY_KINDS = new Set([
  "checkpoint.created",
  "checkpoint.reverted",
  "session.started",
  "session.stopped",
  "turn.started",
  "turn.completed",
]);

/**
 * Strips common markdown syntax so a multi-line message reads cleanly inside a
 * compact 2-line preview card.
 */
export function cleanOverviewPreviewText(raw: string, maxLength = 140): string {
  const stripped = raw
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, (_match, body: string) => {
      const inner = body.trim();
      return inner.length > 0 ? inner : "[code]";
    })
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_match, alt: string) =>
      alt.trim() ? alt.trim() : "Image",
    )
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();

  if (stripped.length <= maxLength) {
    return stripped;
  }
  const slice = stripped.slice(0, maxLength - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const boundary = lastSpace > Math.floor(maxLength * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${boundary.trimEnd()}…`;
}

function extractActivityPreviewText(activity: OrchestrationThreadActivity): string | null {
  if (SKIPPED_PREVIEW_ACTIVITY_KINDS.has(activity.kind)) {
    return null;
  }
  const summary =
    typeof activity.summary === "string" ? cleanOverviewPreviewText(activity.summary) : "";
  if (summary.length > 0) {
    return summary;
  }
  const payload =
    activity.payload && typeof activity.payload === "object"
      ? (activity.payload as Record<string, unknown>)
      : null;
  const detail =
    (typeof payload?.detail === "string" && payload.detail) ||
    (typeof payload?.message === "string" && payload.message) ||
    (typeof payload?.text === "string" && payload.text) ||
    null;
  if (!detail) {
    return null;
  }
  const cleaned = cleanOverviewPreviewText(detail);
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Extracts a compact preview of a side chat's latest output: prefers the newest
 * assistant reply, then recent tool/work activity while running, then the most
 * recent user prompt so freshly forked side chats still carry context.
 */
export function extractSideChatLastOutputPreview(
  threadDetail: Pick<Thread, "messages" | "activities"> | null | undefined,
  options?: { readonly isLoading?: boolean },
): SideChatOutputPreview {
  if (!threadDetail) {
    return options?.isLoading
      ? { text: "Loading preview…", kind: "loading" }
      : { text: "No messages yet", kind: "empty" };
  }

  for (let index = threadDetail.messages.length - 1; index >= 0; index -= 1) {
    const message = threadDetail.messages[index];
    if (!message || message.role !== "assistant") {
      continue;
    }
    const cleaned = cleanOverviewPreviewText(message.text ?? "");
    if (cleaned.length > 0) {
      return { text: cleaned, kind: "assistant" };
    }
    if ((message.attachments?.length ?? 0) > 0) {
      return { text: "Shared an attachment", kind: "assistant" };
    }
  }

  for (let index = threadDetail.activities.length - 1; index >= 0; index -= 1) {
    const activity = threadDetail.activities[index];
    if (!activity) {
      continue;
    }
    const preview = extractActivityPreviewText(activity);
    if (preview !== null) {
      return { text: preview, kind: "activity" };
    }
  }

  for (let index = threadDetail.messages.length - 1; index >= 0; index -= 1) {
    const message = threadDetail.messages[index];
    if (!message || message.role !== "user") {
      continue;
    }
    const cleaned = cleanOverviewPreviewText(message.text ?? "");
    if (cleaned.length > 0) {
      return { text: cleaned, kind: "user" };
    }
    if ((message.attachments?.length ?? 0) > 0) {
      return { text: "Sent an attachment", kind: "user" };
    }
  }

  return { text: "No messages yet", kind: "empty" };
}

export function formatCompactOverviewRelativeTime(isoDate: string | null | undefined): string {
  if (!isoDate) {
    return "";
  }
  const label = formatRelativeTimeLabel(isoDate);
  if (!label) {
    return "";
  }
  if (label === "just now") {
    return "now";
  }
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

export function formatCompactDiffCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) {
    return "0";
  }
  if (count >= 10_000) {
    return `${Math.round(count / 1000)}k`;
  }
  if (count >= 1_000) {
    const roundedTenths = Math.round(count / 100) / 10;
    return `${roundedTenths.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(count));
}

export type OverviewWorkingTreeFile = VcsStatusResult["workingTree"]["files"][number];

export function selectTopChangedFiles(
  files: ReadonlyArray<OverviewWorkingTreeFile>,
  limit = 4,
): OverviewWorkingTreeFile[] {
  return [...files]
    .toSorted(
      (left, right) =>
        right.insertions + right.deletions - (left.insertions + left.deletions) ||
        left.path.localeCompare(right.path),
    )
    .slice(0, Math.max(0, limit));
}

export function computeDiffBarPercents(
  insertions: number,
  deletions: number,
): { readonly insertionPercent: number; readonly deletionPercent: number } {
  const safeInsertions = Math.max(0, insertions);
  const safeDeletions = Math.max(0, deletions);
  const total = safeInsertions + safeDeletions;
  if (total === 0) {
    return { insertionPercent: 0, deletionPercent: 0 };
  }
  if (safeInsertions === 0) {
    return { insertionPercent: 0, deletionPercent: 100 };
  }
  if (safeDeletions === 0) {
    return { insertionPercent: 100, deletionPercent: 0 };
  }
  const rawInsertions = Math.round((safeInsertions / total) * 100);
  const insertionPercent = Math.min(96, Math.max(4, rawInsertions));
  return {
    insertionPercent,
    deletionPercent: 100 - insertionPercent,
  };
}

export interface OverviewTaskStep {
  readonly step: string;
  readonly status: "pending" | "inProgress" | "completed";
}

export function selectOverviewTaskSteps(
  steps: ReadonlyArray<OverviewTaskStep>,
  limit = 3,
): OverviewTaskStep[] {
  const inProgress = steps.filter((entry) => entry.status === "inProgress");
  const pending = steps.filter((entry) => entry.status === "pending");
  return [...inProgress, ...pending].slice(0, Math.max(0, limit));
}

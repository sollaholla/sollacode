import { isClaudeNoResponseLine } from "@t3tools/shared/resumePrompt";
import { isStaleUserInputFailureDetail } from "@t3tools/shared/userQuestionPrompt";
import {
  collectWorkLogImages,
  type WorkLogImage,
} from "@t3tools/client-runtime/state/work-log-images";
import { resolveSettingsUpdates } from "@t3tools/client-runtime/state/settings-updates";
import {
  describeRunningBackgroundTasks,
  isReasoningStatusPlaceholder,
  isRoutineMusePollingNotice,
  isPausedProviderFailureActivity,
  isProviderInterruptionErrorActivity,
  withoutRedundantAutoAnswerResolutions,
} from "@t3tools/client-runtime/state/thread-activity";
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import {
  inlineToolImageDataUrl,
  previewSnapshotImage,
  toolResultImageAttachmentId,
  readImageToolOutputPath,
} from "@t3tools/shared/filePreview";
import {
  ApprovalRequestId,
  isToolLifecycleItemType,
  SHIP_IT_CTA_ACTIVITY_KIND,
} from "@t3tools/contracts";
import type {
  OrchestrationLatestTurn,
  OrchestrationThread,
  OrchestrationThreadActivity,
  ToolLifecycleItemType,
  TurnId,
  UserInputQuestion,
} from "@t3tools/contracts";
import { parseCredentialRequest, type CredentialRequest } from "@t3tools/shared/credentialRequest";
import {
  parseContactChangeRequest,
  type ContactChangeRequest,
} from "@t3tools/shared/contactChangeRequest";
import {
  parseResponseApprovalPrompt,
  type ResponseApprovalPrompt,
} from "@t3tools/shared/responseApprovalPrompt";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import { normalizeToolActivityPayload } from "@t3tools/shared/toolActivity";
import {
  extractToolChangeDiff,
  splitDisplayFilePath,
  type ToolChangeDiffSummary,
} from "@t3tools/shared/toolChangeDiff";
import { MESSAGE_ERASED_ACTIVITY_KIND } from "@t3tools/shared/messageErase";
import {
  parseSollaToolUpdateActivity,
  SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
  type ParsedSollaToolUpdate,
} from "@t3tools/shared/sollaToolUpdate";
import { TURN_USAGE_ACTIVITY_KIND } from "@t3tools/shared/turnUsage";
import {
  previewComputerControlAction,
  previewComputerControlHeading,
} from "@t3tools/shared/previewComputerControl";
import {
  describeSollaToolCall,
  mergeSollaToolSentMessages,
  recognizeSollaToolCall,
  sollaToolSentMessage,
  type SollaToolCall,
  type SollaToolIcon,
  type SollaToolSentMessage,
} from "@t3tools/shared/sollaToolCall";

import * as Arr from "effect/Array";
import * as Order from "effect/Order";

export interface PendingApproval {
  readonly requestId: ApprovalRequestId;
  readonly requestKind: "command" | "file-read" | "file-change";
  readonly createdAt: string;
  readonly detail?: string;
}

export interface PendingUserInput {
  readonly requestId: ApprovalRequestId;
  readonly createdAt: string;
  readonly questions: ReadonlyArray<UserInputQuestion>;
  /** Set when an agent asked the person to sign in: the card collects it instead. */
  readonly credentialRequest?: CredentialRequest;
  /** Set when an agent recommended adding or updating a contact in Contacts. */
  readonly contactChangeRequest?: ContactChangeRequest;
  /** Set when a settled response asked the person a question needing approval/reply. */
  readonly responseApproval?: ResponseApprovalPrompt;
}

export interface PendingUserInputDraftAnswer {
  readonly selectedOptionLabel?: string;
  readonly customAnswer?: string;
}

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

const MAX_VISIBLE_WORK_LOG_ENTRIES = 1;

type WorkLogToolLifecycleStatus = "inProgress" | "completed" | "failed" | "declined" | "stopped";

interface WorkLogEntry {
  /** A call to one of Solla's own MCP tools. */
  sollaTool?: SollaToolCall;
  sollaMessage?: SollaToolSentMessage;
  id: string;
  createdAt: string;
  turnId: TurnId | null;
  label: string;
  detail?: string;
  hasFullOutput?: boolean;
  fullOutputSourceActivityId?: string;
  outputFormat?: "markdown" | "plain";
  command?: string;
  readImagePath?: string;
  readImageSourceActivityId?: string;
  readImageInlineSrc?: string;
  readImageAttachmentId?: string;
  snapshotImageSrc?: string;
  snapshotAttachmentId?: string;
  rawCommand?: string;
  changedFiles?: ReadonlyArray<string>;
  fileChangeDiff?: ToolChangeDiffSummary;
  tone: "thinking" | "tool" | "info" | "error";
  toolTitle?: string;
  itemType?: ToolLifecycleItemType;
  requestKind?: PendingApproval["requestKind"];
  toolLifecycleStatus?: WorkLogToolLifecycleStatus;
  toolData?: unknown;
  /** A thought that is the model's own working: drawn folded to one line. */
  folded?: boolean;
  /** Parsed Solla MCP tool delta notice delivered to the provider session. */
  sollaToolUpdate?: ParsedSollaToolUpdate;
}

interface DerivedWorkLogEntry extends WorkLogEntry {
  activityKind: OrchestrationThreadActivity["kind"];
  collapseKey?: string;
}

type RawThreadFeedEntry =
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

export type ThreadFeedLatestTurn = Pick<
  OrchestrationLatestTurn,
  "turnId" | "state" | "startedAt" | "completedAt"
>;

function requestKindFromRequestType(requestType: unknown): PendingApproval["requestKind"] | null {
  switch (requestType) {
    case "command_execution_approval":
    case "exec_command_approval":
      return "command";
    case "file_read_approval":
      return "file-read";
    case "file_change_approval":
    case "apply_patch_approval":
      return "file-change";
    default:
      return null;
  }
}

function isStalePendingRequestFailureDetail(detail: string | undefined): boolean {
  const normalized = detail?.toLowerCase();
  if (!normalized) {
    return false;
  }
  return (
    normalized.includes("stale pending approval request") ||
    normalized.includes("stale pending user-input request") ||
    normalized.includes("unknown pending approval request") ||
    normalized.includes("unknown pending codex approval request") ||
    normalized.includes("unknown pending permission request") ||
    normalized.includes("unknown pending user-input request") ||
    normalized.includes("unknown pending user input request") ||
    normalized.includes("unknown pending codex user input request")
  );
}

function parseApprovalRequestId(value: unknown): ApprovalRequestId | null {
  return typeof value === "string" && value.length > 0 ? ApprovalRequestId.make(value) : null;
}

function parseUserInputQuestions(
  payload: Record<string, unknown> | null,
): ReadonlyArray<UserInputQuestion> | null {
  const questions = payload?.questions;
  if (!Array.isArray(questions)) {
    return null;
  }

  const parsed = questions
    .map<UserInputQuestion | null>((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const question = entry as Record<string, unknown>;
      if (
        typeof question.id !== "string" ||
        typeof question.header !== "string" ||
        typeof question.question !== "string" ||
        !Array.isArray(question.options)
      ) {
        return null;
      }
      const options = question.options
        .map<UserInputQuestion["options"][number] | null>((option) => {
          if (!option || typeof option !== "object") return null;
          const record = option as Record<string, unknown>;
          if (typeof record.label !== "string" || typeof record.description !== "string") {
            return null;
          }
          return {
            label: record.label,
            description: record.description,
          };
        })
        .filter((option): option is UserInputQuestion["options"][number] => option !== null);
      return {
        id: question.id,
        header: question.header,
        question: question.question,
        options,
        multiSelect: question.multiSelect === true,
      };
    })
    .filter((question): question is UserInputQuestion => question !== null);

  return parsed.length > 0 ? parsed : null;
}

function normalizeDraftAnswer(value: string | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolvePendingUserInputAnswer(
  draft: PendingUserInputDraftAnswer | undefined,
): string | null {
  const customAnswer = normalizeDraftAnswer(draft?.customAnswer);
  if (customAnswer) {
    return customAnswer;
  }
  return normalizeDraftAnswer(draft?.selectedOptionLabel);
}

function deriveWorkLogEntries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): DerivedWorkLogEntry[] {
  const ordered = Arr.sort(withoutRedundantAutoAnswerResolutions(activities), activityOrder);
  const entries: DerivedWorkLogEntry[] = [];
  for (const activity of ordered) {
    if (isPausedProviderFailureActivity(activity)) continue;
    if (isProviderInterruptionErrorActivity(activity)) continue;
    if (activity.kind === "tool.started") continue;
    if (activity.kind === "task.started") continue;
    if (activity.kind === "context-window.updated") continue;
    if (activity.kind === "provider.usage.updated") continue;
    // Answered approvals: the tool's own row shows how it ended (see web).
    if (activity.kind === "approval.resolved") continue;
    // Token accounting for Settings → Projects, not something that happened.
    if (activity.kind === TURN_USAGE_ACTIVITY_KIND) continue;
    // The message it names is gone from the chat; that is all there is to see.
    if (activity.kind === MESSAGE_ERASED_ACTIVITY_KIND) continue;
    // The glowing Ship it CTA bar above the composer already presents this.
    if (activity.kind === SHIP_IT_CTA_ACTIVITY_KIND) continue;
    // Drop malformed or empty tool-update rows instead of leaking them into activity groups.
    if (
      activity.kind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND &&
      parseSollaToolUpdateActivity(activity) === null
    ) {
      continue;
    }
    // Shown as the Working row's label, not as a log line.
    if (activity.kind === "provider.overload.retrying") continue;
    if (isRoutineMusePollingNotice(activity)) continue;
    if (isReasoningStatusPlaceholder(activity)) continue;
    if (activity.summary === "Checkpoint captured") continue;
    if (isPlanBoundaryToolActivity(activity)) continue;
    entries.push(toDerivedWorkLogEntry(activity));
  }
  return collapseDerivedWorkLogEntries(entries);
}

function isPlanBoundaryToolActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind !== "tool.updated" && activity.kind !== "tool.completed") {
    return false;
  }

  const payload =
    activity.payload && typeof activity.payload === "object"
      ? (activity.payload as Record<string, unknown>)
      : null;
  return typeof payload?.detail === "string" && payload.detail.startsWith("ExitPlanMode:");
}

function toDerivedWorkLogEntry(activity: OrchestrationThreadActivity): DerivedWorkLogEntry {
  const payload =
    activity.payload && typeof activity.payload === "object"
      ? normalizeToolActivityPayload(activity.payload as Record<string, unknown>)
      : null;
  const commandPreview = extractToolCommand(payload);
  const changedFiles = extractChangedFiles(payload);
  const title = extractToolTitle(payload);
  const isTaskActivity = activity.kind === "task.progress" || activity.kind === "task.completed";
  const taskSummary =
    isTaskActivity && typeof payload?.summary === "string" && payload.summary.length > 0
      ? payload.summary
      : null;
  const taskDetailAsLabel =
    isTaskActivity &&
    !taskSummary &&
    typeof payload?.detail === "string" &&
    payload.detail.length > 0
      ? payload.detail
      : null;
  const taskLabel = taskSummary || taskDetailAsLabel;
  const entry: DerivedWorkLogEntry = {
    id: activity.id,
    createdAt: activity.createdAt,
    turnId: activity.turnId,
    label: taskLabel || activity.summary,
    tone:
      activity.kind === "task.progress"
        ? "thinking"
        : activity.tone === "approval"
          ? "info"
          : activity.tone,
    activityKind: activity.kind,
  };
  if (activity.kind === "reasoning.updated" && payload?.folded === true) {
    entry.folded = true;
  }
  if (activity.kind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND) {
    const sollaToolUpdate = parseSollaToolUpdateActivity(activity);
    if (sollaToolUpdate !== null) {
      entry.sollaToolUpdate = sollaToolUpdate;
    }
  }
  const itemType = extractWorkLogItemType(payload);
  const requestKind = extractWorkLogRequestKind(payload);
  const imagePath = readImageToolOutputPath(payload);
  if (imagePath) {
    entry.readImagePath = imagePath;
    entry.readImageSourceActivityId = activity.id;
    const inlineSrc = inlineToolImageDataUrl(payload);
    if (inlineSrc) {
      entry.readImageInlineSrc = inlineSrc;
    }
    const attachmentId = toolResultImageAttachmentId(payload);
    if (attachmentId) {
      entry.readImageAttachmentId = attachmentId;
    }
  } else {
    const snapshotImage = previewSnapshotImage(payload, activity.summary);
    if (snapshotImage?.kind === "attachment") {
      entry.snapshotAttachmentId = snapshotImage.attachmentId;
    } else if (snapshotImage?.kind === "inline") {
      entry.snapshotImageSrc = snapshotImage.src;
    }
  }
  if (
    !taskDetailAsLabel &&
    payload &&
    typeof payload.detail === "string" &&
    payload.detail.length > 0
  ) {
    const detail = stripTrailingExitCode(payload.detail).output;
    if (detail) {
      entry.detail =
        imagePath ??
        (activity.kind === "user-input.auto-answered" ? notificationDisplayText(detail) : detail);
    }
  }
  if (!imagePath && payload?.hasFullOutput === true) {
    entry.hasFullOutput = true;
    entry.fullOutputSourceActivityId = activity.id;
  }
  if (payload?.outputFormat === "markdown" || payload?.outputFormat === "plain") {
    entry.outputFormat = payload.outputFormat;
  }
  if (commandPreview.command) {
    entry.command = commandPreview.command;
  }
  if (commandPreview.rawCommand) {
    entry.rawCommand = commandPreview.rawCommand;
  }
  if (changedFiles.length > 0 && !imagePath) {
    entry.changedFiles = changedFiles;
  }
  if (!isTaskActivity && !imagePath) {
    const fileChangeDiff = extractToolChangeDiff({
      itemType,
      payloadData: payload?.data,
      changedFiles,
    });
    if (fileChangeDiff) {
      entry.fileChangeDiff = fileChangeDiff;
      if (!entry.changedFiles || entry.changedFiles.length === 0) {
        entry.changedFiles = fileChangeDiff.files.map((file) => file.path);
      }
    }
  }
  if (title) {
    entry.toolTitle = imagePath ? "Read image" : title;
  }
  if (itemType === "mcp_tool_call") {
    const data = asRecord(payload?.data);
    if (data?.item !== undefined) {
      entry.toolData = data.item;
    }
  }
  if (activity.kind.startsWith("tool.")) {
    const sollaTool = recognizeSollaToolCall({
      title,
      data: payload?.data,
      detail: typeof payload?.detail === "string" ? payload.detail : null,
    });
    if (sollaTool) {
      entry.sollaTool = sollaTool;
      const sentMessage = sollaToolSentMessage(sollaTool, payload?.data);
      if (sentMessage) {
        entry.sollaMessage = sentMessage;
      }
    }
  }
  if (itemType) {
    entry.itemType = itemType;
  }
  if (requestKind) {
    entry.requestKind = requestKind;
  }
  let toolLifecycleStatus = extractWorkLogToolLifecycleStatus(payload);
  if (!toolLifecycleStatus && activity.kind === "tool.completed") {
    toolLifecycleStatus = "completed";
  }
  if (toolLifecycleStatus) {
    entry.toolLifecycleStatus = toolLifecycleStatus;
  }
  const collapseKey = deriveToolLifecycleCollapseKey(entry);
  if (collapseKey) {
    entry.collapseKey = collapseKey;
  }
  return entry;
}

function collapseDerivedWorkLogEntries(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
): DerivedWorkLogEntry[] {
  const collapsed: DerivedWorkLogEntry[] = [];
  for (const entry of entries) {
    const previous = collapsed.at(-1);
    if (previous && shouldCollapseToolLifecycleEntries(previous, entry)) {
      collapsed[collapsed.length - 1] = mergeDerivedWorkLogEntries(previous, entry);
      continue;
    }
    collapsed.push(entry);
  }
  return collapsed;
}

function shouldCollapseToolLifecycleEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): boolean {
  if (previous.activityKind !== "tool.updated" && previous.activityKind !== "tool.completed") {
    return false;
  }
  if (next.activityKind !== "tool.updated" && next.activityKind !== "tool.completed") {
    return false;
  }
  if (previous.activityKind === "tool.completed") {
    return false;
  }
  return previous.collapseKey !== undefined && previous.collapseKey === next.collapseKey;
}

function mergeDerivedWorkLogEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): DerivedWorkLogEntry {
  const changedFiles = mergeChangedFiles(previous.changedFiles, next.changedFiles);
  const fileChangeDiff = next.fileChangeDiff ?? previous.fileChangeDiff;
  const detail = next.detail ?? previous.detail;
  const hasFullOutput =
    next.hasFullOutput === true || previous.hasFullOutput === true ? true : undefined;
  const fullOutputSourceActivityId =
    next.hasFullOutput === true
      ? (next.fullOutputSourceActivityId ?? next.id)
      : previous.hasFullOutput === true
        ? (previous.fullOutputSourceActivityId ?? previous.id)
        : undefined;
  const outputFormat = next.outputFormat ?? previous.outputFormat;
  const command = next.command ?? previous.command;
  const rawCommand = next.rawCommand ?? previous.rawCommand;
  const toolTitle = next.toolTitle ?? previous.toolTitle;
  const itemType = next.itemType ?? previous.itemType;
  const requestKind = next.requestKind ?? previous.requestKind;
  const collapseKey = next.collapseKey ?? previous.collapseKey;
  const toolLifecycleStatus = next.toolLifecycleStatus ?? previous.toolLifecycleStatus;
  const toolData = next.toolData ?? previous.toolData;
  // A started call often has no arguments yet; keep whichever frame reported them.
  const hasArgs = (call: SollaToolCall | undefined) =>
    call?.args != null && Object.keys(call.args).length > 0;
  const sollaTool = hasArgs(next.sollaTool)
    ? next.sollaTool
    : hasArgs(previous.sollaTool)
      ? previous.sollaTool
      : (next.sollaTool ?? previous.sollaTool);
  const sollaMessage = mergeSollaToolSentMessages(previous.sollaMessage, next.sollaMessage);
  return {
    ...previous,
    ...next,
    ...(sollaTool !== undefined ? { sollaTool } : {}),
    ...(sollaMessage !== undefined ? { sollaMessage } : {}),
    ...(detail ? { detail } : {}),
    ...(hasFullOutput ? { hasFullOutput } : {}),
    ...(fullOutputSourceActivityId ? { fullOutputSourceActivityId } : {}),
    ...(outputFormat ? { outputFormat } : {}),
    ...(command ? { command } : {}),
    ...(rawCommand ? { rawCommand } : {}),
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(fileChangeDiff ? { fileChangeDiff } : {}),
    ...(toolTitle ? { toolTitle } : {}),
    ...(itemType ? { itemType } : {}),
    ...(requestKind ? { requestKind } : {}),
    ...(collapseKey ? { collapseKey } : {}),
    ...(toolLifecycleStatus ? { toolLifecycleStatus } : {}),
    ...(toolData !== undefined ? { toolData } : {}),
  };
}

function mergeChangedFiles(
  previous: ReadonlyArray<string> | undefined,
  next: ReadonlyArray<string> | undefined,
): string[] {
  const merged = [...(previous ?? []), ...(next ?? [])];
  if (merged.length === 0) {
    return [];
  }
  return [...new Set(merged)];
}

function deriveToolLifecycleCollapseKey(entry: DerivedWorkLogEntry): string | undefined {
  if (entry.activityKind !== "tool.updated" && entry.activityKind !== "tool.completed") {
    return undefined;
  }
  const normalizedLabel = normalizeCompactToolLabel(entry.toolTitle ?? entry.label);
  const detail = entry.detail?.trim() ?? "";
  const itemType = entry.itemType ?? "";
  if (normalizedLabel.length === 0 && detail.length === 0 && itemType.length === 0) {
    return undefined;
  }
  return [itemType, normalizedLabel, detail].join("\u001f");
}

function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

function workLogEntryIsToolLike(entry: WorkLogEntry): boolean {
  if (entry.tone === "tool" || entry.tone === "thinking" || entry.tone === "error") {
    return true;
  }
  if (entry.command !== undefined && entry.command.trim().length > 0) {
    return true;
  }
  if (entry.requestKind !== undefined) {
    return true;
  }
  return entry.itemType !== undefined && isToolLifecycleItemType(entry.itemType);
}

function toolDetailTextLooksLikeFailure(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes("file not found") ||
    normalized.includes("no files found") ||
    normalized.includes("enoent") ||
    normalized.includes("no such file or directory") ||
    normalized.includes("no such file") ||
    normalized.includes("commandnotfoundexception") ||
    normalized.includes("command not found") ||
    (normalized.includes("cannot find path") && normalized.includes("because it does not exist")) ||
    (normalized.includes("is not recognized") && normalized.includes("the term '")) ||
    /<exited with exit code\s+[1-9]\d*\s*>/i.test(text) ||
    /exit(?:ed)? with exit code\s+[1-9]\d*/i.test(text) ||
    /exit code\s*[:\s]\s*[1-9]\d*\b/i.test(text)
  );
}

function workEntryIndicatesToolFailure(entry: WorkLogEntry): boolean {
  if (entry.tone === "error") {
    return true;
  }
  if (entry.toolLifecycleStatus === "failed" || entry.toolLifecycleStatus === "declined") {
    return true;
  }
  if (!workLogEntryIsToolLike(entry)) {
    return false;
  }
  return toolDetailTextLooksLikeFailure([entry.detail, entry.command].filter(Boolean).join("\n"));
}

function workEntryIndicatesToolSuccess(entry: WorkLogEntry): boolean {
  if (!workLogEntryIsToolLike(entry) || workEntryIndicatesToolFailure(entry)) {
    return false;
  }
  if (entry.tone === "thinking") {
    return false;
  }
  return (
    entry.toolLifecycleStatus !== "inProgress" &&
    entry.toolLifecycleStatus !== "stopped" &&
    entry.toolLifecycleStatus !== "failed" &&
    entry.toolLifecycleStatus !== "declined"
  );
}

/**
 * The thought text of an untitled reasoning row, or null when the entry is
 * something else.
 *
 * Titled reasoning is not the model thinking — it is a bridge narrating its
 * own state ("Delivering your message to the browser") or a provider's summary
 * heading — and stays an ordinary work row. The test is the absence of a
 * provider title rather than the heading text, because the host defaults an
 * untitled row's summary to "Thinking" and a row carrying that as its literal
 * title would otherwise draw a paragraph saying only "Thinking".
 */
function workLogEntryThoughtText(entry: DerivedWorkLogEntry): string | null {
  if (entry.activityKind !== "reasoning.updated") {
    return null;
  }
  if (entry.toolTitle !== undefined) {
    return null;
  }
  const text = entry.detail?.trim() ?? "";
  return text.length > 0 ? text : null;
}

function workEntryStatus(entry: WorkLogEntry): ThreadFeedActivity["status"] {
  if (!workLogEntryIsToolLike(entry)) {
    return null;
  }
  if (workEntryIndicatesToolFailure(entry)) {
    return "failure";
  }
  if (workEntryIndicatesToolSuccess(entry)) {
    return "success";
  }
  return "neutral";
}

function workEntryIcon(entry: DerivedWorkLogEntry): ThreadFeedActivity["icon"] {
  if (
    entry.activityKind === "user-input.requested" ||
    entry.activityKind === "user-input.resolved" ||
    entry.activityKind === "user-input.auto-answered"
  ) {
    return "message";
  }
  if (entry.activityKind === "runtime.warning") return "warning";
  if (entry.requestKind === "command") return "command";
  if (entry.requestKind === "file-read") return "eye";
  if (entry.requestKind === "file-change") return "edit";
  if (entry.itemType === "command_execution" || entry.command) return "command";
  if (entry.itemType === "file_change" || (entry.changedFiles?.length ?? 0) > 0) return "edit";
  if (entry.itemType === "web_search") return "globe";
  if (entry.itemType === "image_view") return "eye";
  if (
    previewComputerControlAction({
      ...(entry.toolTitle !== undefined ? { toolTitle: entry.toolTitle } : {}),
      toolData: entry.toolData,
    }) !== null
  ) {
    return "mouse";
  }
  if (entry.itemType === "mcp_tool_call") return "wrench";
  if (entry.itemType === "dynamic_tool_call" || entry.itemType === "collab_agent_tool_call") {
    return "hammer";
  }
  if (entry.tone === "error") return "alert";
  if (entry.tone === "thinking") return "agent";
  if (entry.tone === "info") return "check";
  return "zap";
}

function buildWorkEntryExpandedBody(entry: WorkLogEntry): string | null {
  const blocks: string[] = [];
  const appendUniqueBlock = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !blocks.includes(trimmed)) {
      blocks.push(trimmed);
    }
  };

  if (entry.itemType === "mcp_tool_call" && entry.toolData !== undefined) {
    appendUniqueBlock(`MCP call\n${JSON.stringify(entry.toolData, null, 2)}`);
  } else if (entry.sollaTool) {
    const { tool, args } = entry.sollaTool;
    appendUniqueBlock(args === null ? tool : `${tool}\n${JSON.stringify(args, null, 2)}`);
  }
  appendUniqueBlock(entry.rawCommand ?? entry.command);
  appendUniqueBlock(entry.detail);
  if ((entry.changedFiles?.length ?? 0) > 0) {
    appendUniqueBlock(entry.changedFiles!.join("\n"));
  }

  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

function isFileChangeWorkLogEntry(entry: WorkLogEntry): boolean {
  return entry.itemType === "file_change" || entry.requestKind === "file-change";
}

function workEntryHasExpandedBody(entry: WorkLogEntry): boolean {
  return (
    entry.hasFullOutput === true ||
    entry.fileChangeDiff !== undefined ||
    isFileChangeWorkLogEntry(entry) ||
    (entry.itemType === "mcp_tool_call" && entry.toolData !== undefined) ||
    entry.sollaTool !== undefined ||
    Boolean((entry.rawCommand ?? entry.command)?.trim()) ||
    Boolean(entry.detail?.trim()) ||
    (entry.changedFiles?.some((path) => path.trim().length > 0) ?? false)
  );
}

function memoizeValue<T>(build: () => T): () => T {
  let value: T;
  let initialized = false;
  return () => {
    if (!initialized) {
      value = build();
      initialized = true;
    }
    return value;
  };
}

const FILE_TOOL_HEADING_PATTERN = /^(?:read|view|edit|write|create|delete)\s+file$/i;

function workEntryFilePreview(workEntry: WorkLogEntry): ThreadFeedFilePreview | undefined {
  if (workEntry.command) return undefined;
  if ((workEntry.changedFiles?.length ?? 0) > 0) {
    const [firstPath] = workEntry.changedFiles ?? [];
    if (!firstPath) return undefined;
    const split = splitDisplayFilePath(firstPath);
    if (!split.fileName) return undefined;
    return {
      fileName: split.fileName,
      directory: split.directory,
      extraFileCount: Math.max(0, (workEntry.changedFiles?.length ?? 1) - 1),
    };
  }
  const detail = workEntry.detail?.trim();
  if (!detail || detail.includes("\n")) return undefined;
  const heading = normalizeCompactToolLabel(workEntry.toolTitle ?? workEntry.label);
  const looksLikeFileTool =
    workEntry.itemType === "file_change" ||
    workEntry.requestKind === "file-change" ||
    workEntry.requestKind === "file-read" ||
    FILE_TOOL_HEADING_PATTERN.test(heading);
  if (!looksLikeFileTool || (!detail.includes("/") && !detail.includes("\\"))) {
    return undefined;
  }
  const split = splitDisplayFilePath(detail);
  if (!split.fileName) return undefined;
  return {
    fileName: split.fileName,
    directory: split.directory,
    extraFileCount: 0,
  };
}

function workEntryPreview(
  workEntry: Pick<WorkLogEntry, "detail" | "command" | "changedFiles">,
): string | null {
  if (workEntry.command) return workEntry.command;
  if ((workEntry.changedFiles?.length ?? 0) === 0) return workEntry.detail ?? null;
  const [firstPath] = workEntry.changedFiles ?? [];
  if (!firstPath) return null;
  return workEntry.changedFiles!.length === 1
    ? firstPath
    : `${firstPath} +${workEntry.changedFiles!.length - 1} more`;
}

function capitalizePhrase(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return value;
  }
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

function workEntryHeading(workEntry: WorkLogEntry): string {
  // The built-in Preview MCP tools are the agent driving the user's browser;
  // "t3-code · preview_click" describes the transport, not the act.
  const computerControlAction = previewComputerControlAction({
    ...(workEntry.toolTitle !== undefined ? { toolTitle: workEntry.toolTitle } : {}),
    toolData: workEntry.toolData,
  });
  if (computerControlAction !== null) {
    return previewComputerControlHeading(computerControlAction);
  }
  if (!workEntry.toolTitle) {
    return capitalizePhrase(normalizeCompactToolLabel(workEntry.label));
  }
  return capitalizePhrase(normalizeCompactToolLabel(workEntry.toolTitle));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function trimMatchingOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    const unquoted = trimmed.slice(1, -1).trim();
    return unquoted.length > 0 ? unquoted : trimmed;
  }
  return trimmed;
}

function executableBasename(value: string): string | null {
  const trimmed = trimMatchingOuterQuotes(value);
  if (trimmed.length === 0) {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, "/");
  const segments = normalized.split("/");
  const last = segments.at(-1)?.trim() ?? "";
  return last.length > 0 ? last.toLowerCase() : null;
}

function splitExecutableAndRest(value: string): { executable: string; rest: string } | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed.charAt(0);
    const closeIndex = trimmed.indexOf(quote, 1);
    if (closeIndex <= 0) {
      return null;
    }
    return {
      executable: trimmed.slice(0, closeIndex + 1),
      rest: trimmed.slice(closeIndex + 1).trim(),
    };
  }

  const firstWhitespace = trimmed.search(/\s/);
  if (firstWhitespace < 0) {
    return {
      executable: trimmed,
      rest: "",
    };
  }

  return {
    executable: trimmed.slice(0, firstWhitespace),
    rest: trimmed.slice(firstWhitespace).trim(),
  };
}

const SHELL_WRAPPER_SPECS = [
  {
    executables: ["pwsh", "pwsh.exe", "powershell", "powershell.exe"],
    wrapperFlagPattern: /(?:^|\s)-command\s+/i,
  },
  {
    executables: ["cmd", "cmd.exe"],
    wrapperFlagPattern: /(?:^|\s)\/c\s+/i,
  },
  {
    executables: ["bash", "sh", "zsh"],
    wrapperFlagPattern: /(?:^|\s)-(?:l)?c\s+/i,
  },
] as const;

function findShellWrapperSpec(shell: string) {
  return SHELL_WRAPPER_SPECS.find((spec) =>
    (spec.executables as ReadonlyArray<string>).includes(shell),
  );
}

function unwrapCommandRemainder(value: string, wrapperFlagPattern: RegExp): string | null {
  const match = wrapperFlagPattern.exec(value);
  if (!match) {
    return null;
  }

  const command = value.slice(match.index + match[0].length).trim();
  if (command.length === 0) {
    return null;
  }

  const unwrapped = trimMatchingOuterQuotes(command);
  return unwrapped.length > 0 ? unwrapped : null;
}

function unwrapKnownShellCommandWrapper(value: string): string {
  const split = splitExecutableAndRest(value);
  if (!split || split.rest.length === 0) {
    return value;
  }

  const shell = executableBasename(split.executable);
  if (!shell) {
    return value;
  }

  const spec = findShellWrapperSpec(shell);
  if (!spec) {
    return value;
  }

  return unwrapCommandRemainder(split.rest, spec.wrapperFlagPattern) ?? value;
}

function formatCommandArrayPart(value: string): string {
  return /[\s"'`]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function formatCommandValue(value: unknown): string | null {
  const direct = asTrimmedString(value);
  if (direct) {
    return direct;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const parts: Array<string> = [];
  for (const entry of value) {
    const part = asTrimmedString(entry);
    if (part !== null) {
      parts.push(part);
    }
  }
  if (parts.length === 0) {
    return null;
  }
  return parts.map((part) => formatCommandArrayPart(part)).join(" ");
}

function normalizeCommandValue(value: unknown): string | null {
  const formatted = formatCommandValue(value);
  return formatted ? unwrapKnownShellCommandWrapper(formatted) : null;
}

function toRawToolCommand(value: unknown, normalizedCommand: string | null): string | null {
  const formatted = formatCommandValue(value);
  if (!formatted || normalizedCommand === null) {
    return null;
  }
  return formatted === normalizedCommand ? null : formatted;
}

function extractToolCommand(payload: Record<string, unknown> | null): {
  command: string | null;
  rawCommand: string | null;
} {
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const itemResult = asRecord(item?.result);
  const itemInput = asRecord(item?.input);
  const itemType = asTrimmedString(payload?.itemType);
  const detail = asTrimmedString(payload?.detail);
  const candidates: unknown[] = [
    item?.command,
    itemInput?.command,
    itemResult?.command,
    data?.command,
    itemType === "command_execution" && detail ? stripTrailingExitCode(detail).output : null,
  ];

  for (const candidate of candidates) {
    const command = normalizeCommandValue(candidate);
    if (!command) {
      continue;
    }
    return {
      command,
      rawCommand: toRawToolCommand(candidate, command),
    };
  }

  return {
    command: null,
    rawCommand: null,
  };
}

function extractToolTitle(payload: Record<string, unknown> | null): string | null {
  return asTrimmedString(payload?.title);
}

function extractWorkLogToolLifecycleStatus(
  payload: Record<string, unknown> | null,
): WorkLogToolLifecycleStatus | undefined {
  const status = payload?.status;
  if (
    status === "inProgress" ||
    status === "completed" ||
    status === "failed" ||
    status === "declined" ||
    status === "stopped"
  ) {
    return status;
  }
  return undefined;
}

function stripTrailingExitCode(value: string): {
  output: string | null;
  exitCode?: number | undefined;
} {
  const trimmed = value.trim();
  const match = /^(?<output>[\s\S]*?)(?:\s*<exited with exit code (?<code>\d+)>)\s*$/i.exec(
    trimmed,
  );
  if (!match?.groups) {
    return {
      output: trimmed.length > 0 ? trimmed : null,
    };
  }
  const exitCode = Number.parseInt(match.groups.code ?? "", 10);
  const normalizedOutput = match.groups.output?.trim() ?? "";
  return {
    output: normalizedOutput.length > 0 ? normalizedOutput : null,
    ...(Number.isInteger(exitCode) ? { exitCode } : {}),
  };
}

function extractWorkLogItemType(
  payload: Record<string, unknown> | null,
): WorkLogEntry["itemType"] | undefined {
  if (typeof payload?.itemType === "string" && isToolLifecycleItemType(payload.itemType)) {
    return payload.itemType;
  }
  return undefined;
}

function extractWorkLogRequestKind(
  payload: Record<string, unknown> | null,
): WorkLogEntry["requestKind"] | undefined {
  if (
    payload?.requestKind === "command" ||
    payload?.requestKind === "file-read" ||
    payload?.requestKind === "file-change"
  ) {
    return payload.requestKind;
  }
  return requestKindFromRequestType(payload?.requestType) ?? undefined;
}

function pushChangedFile(target: string[], seen: Set<string>, value: unknown) {
  const normalized = asTrimmedString(value);
  if (!normalized || seen.has(normalized)) {
    return;
  }
  seen.add(normalized);
  target.push(normalized);
}

function collectChangedFiles(
  value: unknown,
  target: string[],
  seen: Set<string>,
  depth: number,
  includeToolInputPaths: boolean,
) {
  if (depth > 4 || target.length >= 12) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectChangedFiles(entry, target, seen, depth + 1, includeToolInputPaths);
      if (target.length >= 12) {
        return;
      }
    }
    return;
  }

  const record = asRecord(value);
  if (!record) {
    return;
  }

  pushChangedFile(target, seen, record.path);
  pushChangedFile(target, seen, record.filePath);
  pushChangedFile(target, seen, record.relativePath);
  pushChangedFile(target, seen, record.filename);
  pushChangedFile(target, seen, record.newPath);
  pushChangedFile(target, seen, record.oldPath);
  if (includeToolInputPaths) {
    pushChangedFile(target, seen, record.Path);
    pushChangedFile(target, seen, record.AbsolutePath);
    pushChangedFile(target, seen, record.TargetFile);
    pushChangedFile(target, seen, record.file_path);
  }

  const nestedKeys = includeToolInputPaths
    ? [
        "item",
        "result",
        "input",
        "arguments",
        "args",
        "rawInput",
        "state",
        "data",
        "changes",
        "files",
        "edits",
        "patch",
        "patches",
        "operations",
        "content",
      ]
    : [
        "item",
        "result",
        "input",
        "data",
        "changes",
        "files",
        "edits",
        "patch",
        "patches",
        "operations",
      ];

  for (const nestedKey of nestedKeys) {
    if (!(nestedKey in record)) {
      continue;
    }
    collectChangedFiles(record[nestedKey], target, seen, depth + 1, includeToolInputPaths);
    if (target.length >= 12) {
      return;
    }
  }
}

function extractChangedFiles(payload: Record<string, unknown> | null): string[] {
  const changedFiles: string[] = [];
  const seen = new Set<string>();
  const includeToolInputPaths =
    payload?.itemType === "file_change" || payload?.requestKind === "file-change";
  collectChangedFiles(asRecord(payload?.data), changedFiles, seen, 0, includeToolInputPaths);
  return changedFiles;
}

function compareActivityLifecycleRank(kind: string): number {
  if (kind.endsWith(".started") || kind === "tool.started") {
    return 0;
  }
  if (kind.endsWith(".progress") || kind.endsWith(".updated")) {
    return 1;
  }
  if (kind.endsWith(".completed") || kind.endsWith(".resolved")) {
    return 2;
  }
  return 1;
}

const activityOrder = Order.combineAll<OrchestrationThreadActivity>([
  Order.mapInput(Order.Number, (activity) => activity.sequence ?? Number.MAX_SAFE_INTEGER),
  Order.mapInput(Order.String, (activity) => activity.createdAt),
  Order.mapInput(Order.Number, (activity) => compareActivityLifecycleRank(activity.kind)),
  Order.mapInput(Order.String, (activity) => activity.id),
]);

function isEmptyMessage(entry: RawThreadFeedEntry): boolean {
  if (entry.type !== "message") {
    return false;
  }
  const hasText = entry.message.text.trim().length > 0;
  const hasAttachments = (entry.message.attachments ?? []).length > 0;
  return !hasText && !hasAttachments;
}

function groupAdjacentActivities(entries: ReadonlyArray<RawThreadFeedEntry>): ThreadFeedEntry[] {
  const grouped: ThreadFeedEntry[] = [];

  for (const entry of entries) {
    // Skip empty messages so they don't break activity grouping.
    if (isEmptyMessage(entry)) {
      continue;
    }

    if (entry.type !== "activity") {
      grouped.push(entry);
      continue;
    }

    const previous = grouped.at(-1);
    if (previous?.type === "activity-group" && previous.turnId === entry.turnId) {
      grouped[grouped.length - 1] = {
        ...previous,
        activities: [...previous.activities, entry.activity],
      };
      continue;
    }

    grouped.push({
      type: "activity-group",
      id: entry.id,
      createdAt: entry.createdAt,
      turnId: entry.turnId,
      activities: [entry.activity],
    });
  }

  return grouped;
}

function computeElapsedMs(startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return null;
  }
  return Math.max(0, end - start);
}

function maxIsoTimestamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

function deriveUnsettledTurnId(latestTurn: ThreadFeedLatestTurn | null): TurnId | null {
  if (!latestTurn) {
    return null;
  }
  const settled = latestTurn.completedAt !== null && latestTurn.state !== "running";
  return settled ? null : latestTurn.turnId;
}

interface ThreadFeedTurnFold {
  readonly turnId: TurnId;
  readonly createdAt: string;
  readonly hiddenEntryIds: ReadonlySet<string>;
  readonly label: string;
  readonly elapsedMs: number | null;
  /** Its label is the plain "Worked for…", not one that says how the turn ended. */
  readonly plain: boolean;
}

const workedLabel = (elapsedMs: number | null) =>
  elapsedMs !== null ? `Worked for ${formatDuration(elapsedMs)}` : "Worked";

/**
 * Markers for what the person did to the queue or the turn. They name a fold
 * and hold it open, but draw no row; the web timeline keeps the same list.
 */
const WORK_LOG_MARKER_KINDS: ReadonlySet<string> = new Set([
  "turn.follow-up",
  "queue.message-send-now",
  "queue.message-removed",
]);

/** Whether a turn ended because the person's own message took its place. */
function endedForThePersonsMessage(entries: ReadonlyArray<ThreadFeedEntry>): boolean {
  return entries.some(
    (entry) =>
      entry.type === "activity-group" &&
      entry.activities.some(
        (activity) =>
          activity.sourceActivityKind === "turn.follow-up" ||
          activity.sourceActivityKind === "queue.message-send-now",
      ),
  );
}

function deriveThreadFeedTurnFolds(
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestTurn: ThreadFeedLatestTurn | null,
  threadIsWorking: boolean,
): ReadonlyMap<string, ThreadFeedTurnFold> {
  const terminalAssistantMessageIdByTurn = new Map<TurnId, string>();
  for (const entry of feed) {
    if (entry.type === "message" && entry.message.role === "assistant" && entry.message.turnId) {
      terminalAssistantMessageIdByTurn.set(entry.message.turnId, entry.id);
    }
  }

  interface TurnGroup {
    readonly entries: ThreadFeedEntry[];
    readonly startBoundary: string | null;
  }
  const groupsByTurnId = new Map<TurnId, TurnGroup>();
  let pendingUserBoundary: string | null = null;
  for (const entry of feed) {
    if (entry.type === "message" && entry.message.role === "user") {
      pendingUserBoundary = entry.message.createdAt;
      continue;
    }
    const turnId =
      entry.type === "message" && entry.message.role === "assistant"
        ? entry.message.turnId
        : entry.type === "activity-group" || entry.type === "thought"
          ? entry.turnId
          : null;
    if (!turnId) {
      continue;
    }
    let group = groupsByTurnId.get(turnId);
    if (!group) {
      group = {
        entries: [],
        startBoundary: pendingUserBoundary,
      };
      pendingUserBoundary = null;
      groupsByTurnId.set(turnId, group);
    }
    group.entries.push(entry);
  }

  const unsettledTurnId = deriveUnsettledTurnId(latestTurn);
  // A turn the person cut short to say something stays open until the work
  // that replaced it settles; the web timeline's `deriveTurnFolds` has the
  // same rule and the reasoning.
  const openForReplacementTurnIds = new Set<TurnId>();
  if (threadIsWorking || unsettledTurnId !== null) {
    const turnIds = [...groupsByTurnId.keys()];
    for (let index = turnIds.length - 1; index >= 0; index -= 1) {
      const turnId = turnIds[index]!;
      if (turnId === unsettledTurnId) {
        continue;
      }
      if (!endedForThePersonsMessage(groupsByTurnId.get(turnId)!.entries)) {
        break;
      }
      openForReplacementTurnIds.add(turnId);
    }
  }
  const foldsByAnchorId = new Map<string, ThreadFeedTurnFold>();
  for (const [turnId, group] of groupsByTurnId) {
    const { entries } = group;
    if (turnId === unsettledTurnId || openForReplacementTurnIds.has(turnId)) {
      continue;
    }
    if (entries.some((entry) => entry.type === "message" && entry.message.streaming)) {
      continue;
    }

    const terminalAssistantMessageId = terminalAssistantMessageIdByTurn.get(turnId);
    const hiddenEntryIds = new Set(
      entries.filter((entry) => entry.id !== terminalAssistantMessageId).map((entry) => entry.id),
    );
    if (hiddenEntryIds.size === 0) {
      continue;
    }

    const firstEntry = entries[0];
    const lastEntry = entries.at(-1);
    if (!firstEntry || !lastEntry) {
      continue;
    }
    const terminalEntry = terminalAssistantMessageId
      ? entries.find((entry) => entry.id === terminalAssistantMessageId)
      : null;
    const latestTurnMatches = latestTurn?.turnId === turnId;
    const lastEntryEnd =
      lastEntry.type === "message" ? lastEntry.message.updatedAt : lastEntry.createdAt;
    const elapsedMs =
      latestTurnMatches && latestTurn.startedAt && latestTurn.completedAt
        ? computeElapsedMs(latestTurn.startedAt, latestTurn.completedAt)
        : computeElapsedMs(
            group.startBoundary ?? firstEntry.createdAt,
            maxIsoTimestamp(
              terminalEntry?.type === "message" ? terminalEntry.message.updatedAt : null,
              lastEntryEnd,
            ) ?? lastEntryEnd,
          );
    const duration = elapsedMs === null ? null : formatDuration(elapsedMs);
    const interrupted = latestTurnMatches && latestTurn.state === "interrupted";
    const followedUp = group.entries.some(
      (entry) =>
        entry.type === "activity-group" &&
        entry.activities.some((activity) => activity.sourceActivityKind === "turn.follow-up"),
    );
    const pausedForQueuedMessage = group.entries.some(
      (entry) =>
        entry.type === "activity-group" &&
        entry.activities.some(
          (activity) => activity.sourceActivityKind === "queue.message-send-now",
        ),
    );
    const label = followedUp
      ? duration
        ? `Continued with your follow-up after ${duration}`
        : "Continued with your follow-up"
      : pausedForQueuedMessage
        ? duration
          ? `Paused for your queued message after ${duration}`
          : "Paused for your queued message"
        : interrupted
          ? duration
            ? `You stopped after ${duration}`
            : "You stopped this response"
          : workedLabel(elapsedMs);

    foldsByAnchorId.set(firstEntry.id, {
      turnId,
      createdAt: firstEntry.createdAt,
      hiddenEntryIds,
      label,
      elapsedMs,
      plain: !followedUp && !pausedForQueuedMessage && !interrupted,
    });
  }
  return foldsByAnchorId;
}

export function deriveThreadFeedPresentation(
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestTurn: ThreadFeedLatestTurn | null,
  expandedTurnIds: ReadonlySet<TurnId>,
  expandedWorkGroupIds: ReadonlySet<string> = new Set(),
  activeWorkStartedAt: string | null = null,
  backgroundWork: { readonly count: number; readonly startedAt: string } | null = null,
): ThreadFeedEntry[] {
  const sourceFeed = feed.filter(
    (entry) =>
      entry.type !== "turn-fold" && entry.type !== "work-toggle" && entry.type !== "working",
  );
  const foldsByAnchorId = deriveThreadFeedTurnFolds(
    sourceFeed,
    latestTurn,
    activeWorkStartedAt !== null,
  );
  const collapsedEntryIds = new Set<string>();
  const foldOwnerByEntryId = new Map<string, TurnId>();
  for (const fold of foldsByAnchorId.values()) {
    for (const entryId of fold.hiddenEntryIds) {
      foldOwnerByEntryId.set(entryId, fold.turnId);
      if (!expandedTurnIds.has(fold.turnId)) {
        collapsedEntryIds.add(entryId);
      }
    }
  }

  const result: ThreadFeedEntry[] = [];
  let activeExpandedFoldIndex: number | null = null;
  let activeExpandedTurnIds = new Set<TurnId>();
  for (const entry of sourceFeed) {
    const fold = foldsByAnchorId.get(entry.id);
    if (fold) {
      const expanded = expandedTurnIds.has(fold.turnId);
      const previous = result.at(-1);
      const activeAnchor =
        activeExpandedFoldIndex !== null ? result[activeExpandedFoldIndex] : undefined;
      // Folded turns with nothing drawn between them read as one row: to the
      // person reading they are one stretch of work, both folded and expanded.
      // Only plain folds merge; one that says how its turn ended keeps its own
      // line. The merged row keeps the first turn's id, so it stays the same
      // row as turns join it.
      if (
        previous?.type === "turn-fold" &&
        previous.mergeable &&
        fold.plain &&
        !previous.expanded &&
        !expanded
      ) {
        const elapsedMs =
          previous.elapsedMs !== null && fold.elapsedMs !== null
            ? previous.elapsedMs + fold.elapsedMs
            : null;
        result[result.length - 1] = {
          ...previous,
          turnIds: [...previous.turnIds, fold.turnId],
          elapsedMs,
          label: workedLabel(elapsedMs),
        };
        activeExpandedFoldIndex = null;
        activeExpandedTurnIds.clear();
      } else if (
        fold.plain &&
        expanded &&
        activeExpandedFoldIndex !== null &&
        activeAnchor?.type === "turn-fold" &&
        activeAnchor.mergeable &&
        activeAnchor.expanded
      ) {
        const elapsedMs =
          activeAnchor.elapsedMs !== null && fold.elapsedMs !== null
            ? activeAnchor.elapsedMs + fold.elapsedMs
            : null;
        activeExpandedTurnIds.add(fold.turnId);
        result[activeExpandedFoldIndex] = {
          ...activeAnchor,
          turnIds: [...activeAnchor.turnIds, fold.turnId],
          elapsedMs,
          label: workedLabel(elapsedMs),
        };
      } else {
        if (fold.plain && expanded) {
          activeExpandedFoldIndex = result.length;
          activeExpandedTurnIds = new Set([fold.turnId]);
        } else {
          activeExpandedFoldIndex = null;
          activeExpandedTurnIds.clear();
        }
        result.push({
          type: "turn-fold",
          id: `turn-fold:${fold.turnId}`,
          createdAt: fold.createdAt,
          turnId: fold.turnId,
          turnIds: [fold.turnId],
          label: fold.label,
          expanded,
          elapsedMs: fold.elapsedMs,
          mergeable: fold.plain,
        });
      }
    }
    if (!collapsedEntryIds.has(entry.id)) {
      const beforeLength = result.length;
      appendPresentedFeedEntry(result, entry, expandedWorkGroupIds);
      if (result.length > beforeLength && activeExpandedFoldIndex !== null) {
        const owner = foldOwnerByEntryId.get(entry.id);
        if (!owner || !activeExpandedTurnIds.has(owner)) {
          activeExpandedFoldIndex = null;
          activeExpandedTurnIds.clear();
        }
      }
    }
  }
  if (activeWorkStartedAt !== null) {
    result.push({
      type: "working",
      id: "working-indicator-row",
      createdAt: activeWorkStartedAt,
    });
  } else if (backgroundWork !== null) {
    result.push({
      type: "working",
      id: "working-indicator-row",
      createdAt: backgroundWork.startedAt,
      label: describeRunningBackgroundTasks(backgroundWork.count),
    });
  }
  return result;
}

function appendPresentedFeedEntry(
  result: ThreadFeedEntry[],
  entry: Exclude<ThreadFeedEntry, { readonly type: "turn-fold" | "work-toggle" | "working" }>,
  expandedWorkGroupIds: ReadonlySet<string>,
): void {
  if (entry.type !== "activity-group") {
    result.push(entry);
    return;
  }

  const activities = entry.activities.filter(
    (activity) =>
      !(activity.toolLike && activity.status === "neutral") &&
      !(
        activity.sourceActivityKind !== undefined &&
        WORK_LOG_MARKER_KINDS.has(activity.sourceActivityKind)
      ),
  );
  if (activities.length === 0) {
    return;
  }
  if (activities.length <= MAX_VISIBLE_WORK_LOG_ENTRIES) {
    result.push({
      ...entry,
      activities,
    });
    return;
  }

  const groupId = entry.id;
  const expanded = expandedWorkGroupIds.has(groupId);
  const hiddenCount = activities.length - MAX_VISIBLE_WORK_LOG_ENTRIES;
  const visibleActivities = expanded ? activities : activities.slice(-MAX_VISIBLE_WORK_LOG_ENTRIES);

  for (const activity of visibleActivities) {
    result.push({
      type: "activity-group",
      id: activity.id,
      createdAt: activity.createdAt,
      turnId: activity.turnId,
      activities: [activity],
    });
  }
  result.push({
    type: "work-toggle",
    id: `work-toggle:${groupId}`,
    createdAt: entry.createdAt,
    turnId: entry.turnId,
    groupId,
    hiddenCount,
    images: collectWorkLogImages(activities.slice(0, hiddenCount)),
    expanded,
    onlyToolActivities: activities.every((activity) => activity.toolLike),
  });
}

export function derivePendingApprovals(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): PendingApproval[] {
  const openByRequestId = new Map<ApprovalRequestId, PendingApproval>();
  const ordered = Arr.sort(activities, activityOrder);

  for (const activity of ordered) {
    const payload =
      activity.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : null;
    const requestId = parseApprovalRequestId(payload?.requestId);
    const requestKind =
      payload?.requestKind === "command" ||
      payload?.requestKind === "file-read" ||
      payload?.requestKind === "file-change"
        ? payload.requestKind
        : requestKindFromRequestType(payload?.requestType);
    const detail = typeof payload?.detail === "string" ? payload.detail : undefined;

    if (activity.kind === "approval.requested" && requestId && requestKind) {
      openByRequestId.set(requestId, {
        requestId,
        requestKind,
        createdAt: activity.createdAt,
        ...(detail ? { detail } : {}),
      });
      continue;
    }

    if (activity.kind === "approval.resolved" && requestId) {
      openByRequestId.delete(requestId);
      continue;
    }

    if (
      activity.kind === "provider.approval.respond.failed" &&
      requestId &&
      isStalePendingRequestFailureDetail(detail)
    ) {
      openByRequestId.delete(requestId);
    }
  }

  return Arr.sortWith([...openByRequestId.values()], (s) => new Date(s.createdAt), Order.Date);
}

export function derivePendingUserInputs(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): PendingUserInput[] {
  const openByRequestId = new Map<ApprovalRequestId, PendingUserInput>();
  const ordered = Arr.sort(activities, activityOrder);

  for (const activity of ordered) {
    const payload =
      activity.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : null;
    const requestId = parseApprovalRequestId(payload?.requestId);
    const detail = typeof payload?.detail === "string" ? payload.detail : undefined;

    if (activity.kind === "user-input.requested" && requestId) {
      const questions = parseUserInputQuestions(payload);
      if (!questions) {
        continue;
      }
      const credentialRequest = parseCredentialRequest(payload);
      const contactChangeRequest = parseContactChangeRequest(payload);
      const responseApproval = parseResponseApprovalPrompt(payload);
      openByRequestId.set(requestId, {
        requestId,
        createdAt: activity.createdAt,
        questions,
        ...(credentialRequest ? { credentialRequest } : {}),
        ...(contactChangeRequest ? { contactChangeRequest } : {}),
        ...(responseApproval ? { responseApproval } : {}),
      });
      continue;
    }

    if (activity.kind === "user-input.resolved" && requestId) {
      openByRequestId.delete(requestId);
      continue;
    }

    if (
      activity.kind === "provider.user-input.respond.failed" &&
      requestId &&
      isStaleUserInputFailureDetail(detail)
    ) {
      openByRequestId.delete(requestId);
    }
  }

  return Arr.sortWith(openByRequestId.values(), (s) => new Date(s.createdAt), Order.Date);
}

export function setPendingUserInputCustomAnswer(
  draft: PendingUserInputDraftAnswer | undefined,
  customAnswer: string,
): PendingUserInputDraftAnswer {
  const selectedOptionLabel =
    customAnswer.trim().length > 0 ? undefined : draft?.selectedOptionLabel;
  return {
    customAnswer,
    ...(selectedOptionLabel ? { selectedOptionLabel } : {}),
  };
}

export function buildPendingUserInputAnswers(
  questions: ReadonlyArray<UserInputQuestion>,
  draftAnswers: Record<string, PendingUserInputDraftAnswer>,
): Record<string, string> | null {
  const answers: Record<string, string> = {};

  for (const question of questions) {
    const answer = resolvePendingUserInputAnswer(draftAnswers[question.id]);
    if (!answer) {
      return null;
    }
    answers[question.id] = answer;
  }

  return answers;
}

export function buildThreadFeed(
  thread: OrchestrationThread,
  options?: {
    readonly loadedMessages?: ReadonlyArray<OrchestrationThread["messages"][number]>;
  },
): ThreadFeedEntry[] {
  const loadedMessages = options?.loadedMessages ?? thread.messages;
  const oldestLoadedMessageCreatedAt =
    options?.loadedMessages !== undefined ? (loadedMessages[0]?.createdAt ?? null) : null;
  const settingsUpdates = resolveSettingsUpdates(loadedMessages, thread.activities);
  const workLogEntries = deriveWorkLogEntries(thread.activities).filter(
    (entry) => !settingsUpdates.matchedActivityIds.has(entry.id),
  );
  const entries = Arr.sortWith(
    [
      ...loadedMessages
        .filter((message) => !isClaudeNoResponseLine(message))
        .map<RawThreadFeedEntry>((message) => ({
          type: "message",
          id: message.id,
          createdAt: message.createdAt,
          message,
          ...(settingsUpdates.updates.has(message.id)
            ? { settingsUpdate: settingsUpdates.updates.get(message.id)! }
            : {}),
        })),
      ...workLogEntries
        .filter((entry) => {
          if (options?.loadedMessages === undefined) {
            return true;
          }
          return (
            oldestLoadedMessageCreatedAt === null || entry.createdAt >= oldestLoadedMessageCreatedAt
          );
        })
        .map<RawThreadFeedEntry>((entry) => {
          if (
            entry.activityKind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND &&
            entry.sollaToolUpdate !== undefined
          ) {
            return {
              type: "solla-tool-update",
              id: entry.id,
              createdAt: entry.createdAt,
              label: entry.sollaToolUpdate.label,
              toolNames: entry.sollaToolUpdate.toolNames,
              prompt: entry.sollaToolUpdate.prompt,
            };
          }
          const thought = workLogEntryThoughtText(entry);
          if (thought !== null) {
            return {
              type: "thought",
              id: entry.id,
              createdAt: entry.createdAt,
              turnId: entry.turnId,
              text: thought,
              folded: entry.folded === true,
            };
          }
          // Solla's own tools say what they did instead of the MCP transport;
          // the row names the chat they acted on (it knows the titles).
          const solla = entry.sollaTool
            ? describeSollaToolCall(entry.sollaTool, {
                chatTitle: entry.sollaMessage?.fallbackTargetTitle,
              })
            : null;
          const summary = solla?.heading ?? workEntryHeading(entry);
          const detail =
            entry.sollaMessage !== undefined
              ? null
              : solla !== null
                ? (solla.detail ?? null)
                : workEntryPreview(entry);
          const filePreview = solla !== null ? null : workEntryFilePreview(entry);
          const baseIcon = workEntryIcon(entry);
          const sollaIcon =
            solla !== null && baseIcon !== "warning" && entry.toolLifecycleStatus !== "stopped"
              ? solla.icon
              : null;
          const isFileChange = isFileChangeWorkLogEntry(entry);
          const getFullDetail = memoizeValue(() => buildWorkEntryExpandedBody(entry));
          const getCopyText = memoizeValue(() =>
            [
              summary,
              detail,
              entry.fileChangeDiff?.patch ? entry.fileChangeDiff.patch : getFullDetail(),
            ]
              .filter((value, index, values): value is string => {
                return Boolean(value) && values.indexOf(value) === index;
              })
              .join("\n"),
          );
          return {
            type: "activity",
            id: entry.id,
            createdAt: entry.createdAt,
            turnId: entry.turnId,
            activity: {
              sourceActivityKind: entry.activityKind,
              id: entry.id,
              createdAt: entry.createdAt,
              turnId: entry.turnId,
              summary,
              detail,
              ...(filePreview ? { filePreview } : {}),
              ...(entry.fileChangeDiff ? { fileChangeDiff: entry.fileChangeDiff } : {}),
              ...(entry.changedFiles && entry.changedFiles.length > 0
                ? { fileChangePaths: entry.changedFiles }
                : {}),
              ...(isFileChange ? { isFileChange: true } : {}),
              ...(entry.readImagePath
                ? {
                    readImagePath: entry.readImagePath,
                    readImageSourceActivityId: entry.readImageSourceActivityId,
                    ...(entry.readImageInlineSrc
                      ? { readImageInlineSrc: entry.readImageInlineSrc }
                      : {}),
                    ...(entry.readImageAttachmentId
                      ? { readImageAttachmentId: entry.readImageAttachmentId }
                      : {}),
                  }
                : {}),
              ...(entry.snapshotImageSrc ? { snapshotImageSrc: entry.snapshotImageSrc } : {}),
              ...(entry.snapshotAttachmentId
                ? { snapshotAttachmentId: entry.snapshotAttachmentId }
                : {}),
              ...(entry.hasFullOutput
                ? {
                    hasFullOutput: true,
                    fullOutputSourceActivityId: entry.fullOutputSourceActivityId ?? entry.id,
                  }
                : {}),
              ...(entry.outputFormat ? { outputFormat: entry.outputFormat } : {}),
              canExpand: workEntryHasExpandedBody(entry),
              getFullDetail,
              getCopyText,
              icon: baseIcon,
              toolLike: workLogEntryIsToolLike(entry),
              status: workEntryStatus(entry),
              ...(sollaIcon !== null ? { sollaIcon } : {}),
              ...(entry.sollaTool ? { sollaTool: entry.sollaTool } : {}),
              ...(entry.sollaMessage ? { sollaMessage: entry.sollaMessage } : {}),
            },
          };
        }),
    ],
    (s) => new Date(s.createdAt),
    Order.Date,
  );

  return groupAdjacentActivities(entries);
}

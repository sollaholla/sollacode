import {
  type OrchestrationThreadActivity,
  PROVIDER_CAPACITY_ACTIVITY_KIND,
  PROVIDER_SHARED_TURN_KIND,
  SHIP_IT_CTA_ACTIVITY_KIND,
  type TurnId,
} from "@t3tools/contracts";
import {
  inlineToolImageDataUrl,
  previewSnapshotImage,
  toolResultImageAttachmentId,
} from "@t3tools/shared/filePreview";
import { MESSAGE_ERASED_ACTIVITY_KIND } from "@t3tools/shared/messageErase";
import { recognizeSollaToolCall, sollaToolSentMessage } from "@t3tools/shared/sollaToolCall";
import {
  parseSollaToolUpdateActivity,
  SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
} from "@t3tools/shared/sollaToolUpdate";
import { TASK_LIST_ACTIVITY_KIND } from "@t3tools/shared/taskLists";
import { normalizeToolActivityPayload } from "@t3tools/shared/toolActivity";
import { extractToolChangeDiff } from "@t3tools/shared/toolChangeDiff";
import { TURN_USAGE_ACTIVITY_KIND } from "@t3tools/shared/turnUsage";

import {
  ANSWER_CHANGED_ACTIVITY_KIND,
  AUTOMATIC_ANSWER_LABEL,
  changedAnswerRequestIds,
  parseAutomaticAnswer,
} from "./automaticAnswers.ts";
import {
  compareActivitiesByOrder,
  isPausedProviderFailureActivity,
  isProviderInterruptionErrorActivity,
  isReasoningStatusPlaceholder,
  isRoutineMusePollingNotice,
  withoutRedundantAutoAnswerResolutions,
} from "./threadActivity.ts";
import { notificationDisplayText } from "./threadNotifications.ts";
import {
  collapseDerivedWorkLogEntries,
  deriveToolLifecycleCollapseKey,
} from "./workLogDerivation/collapse.ts";
import { extractToolCommand } from "./workLogDerivation/commandParsing.ts";
import {
  extractChangedFiles,
  extractReadImagePath,
  extractToolCallId,
  extractToolDetail,
  extractToolFullOutput,
  extractToolTitle,
  extractWorkLogItemType,
  extractWorkLogRequestKind,
  extractWorkLogToolLifecycleStatus,
} from "./workLogDerivation/payloadExtraction.ts";
import {
  MESSAGE_DELIVERED_ACTIVITY_KIND,
  QUEUED_MESSAGES_PROMOTED_ACTIVITY_KIND,
  QUEUED_MESSAGE_STEERED_ACTIVITY_KIND,
  QUEUED_MESSAGE_STEER_RETURNED_ACTIVITY_KIND,
  asNumber,
  asRecord,
  asTrimmedString,
  normalizeCompactToolLabel,
  stripTrailingExitCode,
  workLogCollapseKey,
  type DerivedWorkLogEntry,
  type WorkLogEntry,
} from "./workLogDerivation/types.ts";

export {
  MESSAGE_DELIVERED_ACTIVITY_KIND,
  QUEUED_MESSAGES_PROMOTED_ACTIVITY_KIND,
  QUEUED_MESSAGE_STEERED_ACTIVITY_KIND,
  QUEUED_MESSAGE_STEER_RETURNED_ACTIVITY_KIND,
  normalizeCompactToolLabel,
  stripTrailingExitCode,
  type WorkLogEntry,
  type WorkLogToolLifecycleStatus,
} from "./workLogDerivation/types.ts";
export {
  workEntryIndicatesToolFailure,
  workEntryIndicatesToolNeutralStatus,
  workEntryIndicatesToolSuccess,
  workLogEntryIsThought,
  workLogEntryIsToolLike,
  workLogEntryThoughtText,
} from "./workLogDerivation/status.ts";
export {
  extractChangedFiles,
  extractWorkLogItemType,
  extractWorkLogRequestKind,
  extractWorkLogToolLifecycleStatus,
} from "./workLogDerivation/payloadExtraction.ts";

// Activities are immutable, so a row derived once is reused on every later
// derivation; streaming a turn re-derives the whole log per new activity.
const derivedWorkLogEntryByActivity = new WeakMap<
  OrchestrationThreadActivity,
  DerivedWorkLogEntry
>();

export function deriveWorkLogEntries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): WorkLogEntry[] {
  const shown = withoutRedundantAutoAnswerResolutions(activities)
    .filter((activity) => isWorkLogActivity(activity))
    .toSorted(compareActivitiesByOrder);
  const handoffByTurn = new Map<TurnId, string>();
  const entries = collapseDerivedWorkLogEntries(
    shown.map((activity) => {
      if (
        activity.kind === "queue.message-send-now" &&
        activity.turnId !== null &&
        !handoffByTurn.has(activity.turnId)
      ) {
        handoffByTurn.set(activity.turnId, activity.createdAt);
      }
      return toDerivedWorkLogEntry(activity);
    }),
  );
  const changedAnswers = changedAnswerRequestIds(activities);
  if (handoffByTurn.size === 0 && changedAnswers.size === 0) return entries;
  return entries.map((entry) => {
    if (entry.automaticAnswer && changedAnswers.has(entry.automaticAnswer.requestId)) {
      return { ...entry, automaticAnswer: { ...entry.automaticAnswer, changed: true } };
    }
    if (entry.toolLifecycleStatus !== "stopped" || !entry.turnId) return entry;
    const handoffAt = handoffByTurn.get(entry.turnId);
    return handoffAt !== undefined && entry.createdAt >= handoffAt
      ? { ...entry, pausedForQueuedMessage: true }
      : entry;
  });
}

function isWorkLogActivity(activity: OrchestrationThreadActivity): boolean {
  if (isPausedProviderFailureActivity(activity)) return false;
  if (isProviderInterruptionErrorActivity(activity)) return false;
  if (activity.kind === "tool.started") return false;
  if (activity.kind === "task.started") return false;
  if (activity.kind === "context-window.updated") return false;
  if (activity.kind === "token-optimizer.applied") return false;
  if (
    activity.kind === PROVIDER_CAPACITY_ACTIVITY_KIND ||
    activity.kind === PROVIDER_SHARED_TURN_KIND ||
    activity.kind === MESSAGE_DELIVERED_ACTIVITY_KIND ||
    activity.kind === QUEUED_MESSAGES_PROMOTED_ACTIVITY_KIND ||
    activity.kind === QUEUED_MESSAGE_STEERED_ACTIVITY_KIND ||
    activity.kind === QUEUED_MESSAGE_STEER_RETURNED_ACTIVITY_KIND
  ) {
    return false;
  }
  if (activity.kind === "provider.usage.updated") return false;
  if (activity.kind === "approval.resolved") return false;
  if (activity.kind === TURN_USAGE_ACTIVITY_KIND) return false;
  if (activity.kind === MESSAGE_ERASED_ACTIVITY_KIND) return false;
  if (activity.kind === SHIP_IT_CTA_ACTIVITY_KIND) return false;
  // Shown on the automatic answer it changed, and as the person's message.
  if (activity.kind === ANSWER_CHANGED_ACTIVITY_KIND) return false;
  if (
    activity.kind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND &&
    parseSollaToolUpdateActivity(activity) === null
  ) {
    return false;
  }
  if (activity.kind === "provider.overload.retrying") return false;
  if (isRoutineMusePollingNotice(activity)) return false;
  if (isReasoningStatusPlaceholder(activity)) return false;
  if (activity.summary === "Checkpoint captured") return false;
  if (isPlanBoundaryToolActivity(activity)) return false;
  return true;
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

function extractDisplayedImageAttachment(
  payload: Record<string, unknown> | null,
  sollaTool: WorkLogEntry["sollaTool"],
): { readonly attachmentId: string; readonly name: string } | null {
  if (sollaTool?.tool !== "display_image" || !payload) return null;
  const seen = new Set<unknown>();
  const findDisplayed = (value: unknown, depth: number): string | null => {
    if (depth > 6 || value === null || value === undefined || seen.has(value)) return null;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
      try {
        return findDisplayed(JSON.parse(trimmed), depth + 1);
      } catch {
        return null;
      }
    }
    if (typeof value !== "object") return null;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findDisplayed(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const record = value as Record<string, unknown>;
    if (record.status === "displayed" && typeof record.attachmentId === "string") {
      const id = record.attachmentId.trim();
      if (id.length > 0) return id;
    }
    for (const child of Object.values(record)) {
      const found = findDisplayed(child, depth + 1);
      if (found) return found;
    }
    return null;
  };
  const attachmentId = findDisplayed(payload, 0);
  if (!attachmentId) return null;
  const pathArg = typeof sollaTool.args?.path === "string" ? sollaTool.args.path.trim() : "";
  const captionArg =
    typeof sollaTool.args?.caption === "string" ? sollaTool.args.caption.trim() : "";
  const fileBase = pathArg ? (pathArg.replaceAll("\\", "/").split("/").at(-1) ?? "") : "";
  const name = fileBase || captionArg || "Displayed image";
  return { attachmentId, name };
}

function toDerivedWorkLogEntry(activity: OrchestrationThreadActivity): DerivedWorkLogEntry {
  const cachedEntry = derivedWorkLogEntryByActivity.get(activity);
  if (cachedEntry) {
    return cachedEntry;
  }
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
  const detail = isTaskActivity
    ? !taskDetailAsLabel &&
      payload &&
      typeof payload.detail === "string" &&
      payload.detail.length > 0
      ? stripTrailingExitCode(payload.detail).output
      : null
    : extractToolDetail(payload, title ?? activity.summary);
  const toolCallId = isTaskActivity ? null : extractToolCallId(payload);
  const entry: DerivedWorkLogEntry = {
    id: activity.id,
    createdAt: activity.createdAt,
    turnId: activity.turnId,
    label:
      taskLabel || (activity.kind === TASK_LIST_ACTIVITY_KIND ? "Tasks updated" : activity.summary),
    tone:
      activity.kind === "task.progress" || activity.kind === "reasoning.updated"
        ? "thinking"
        : activity.tone === "approval"
          ? "info"
          : activity.tone,
    sourceActivityKind: activity.kind,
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
  const automaticAnswer = parseAutomaticAnswer(activity);
  if (automaticAnswer !== null) {
    entry.label = AUTOMATIC_ANSWER_LABEL;
    entry.automaticAnswer = automaticAnswer;
  }
  if (activity.kind === "token-optimizer.applied" && payload) {
    const compressedChars = asNumber(payload.compressedChars);
    const pageCount = asNumber(payload.pageCount);
    const attachments = Array.isArray(payload.attachments)
      ? payload.attachments.flatMap((value) => {
          const attachment = asRecord(value);
          const id = asTrimmedString(attachment?.id);
          const name = asTrimmedString(attachment?.name);
          return id && name ? [{ id, name }] : [];
        })
      : [];
    if (compressedChars !== null && pageCount !== null) {
      const model = asTrimmedString(payload.model);
      const estimatedTextTokens = asNumber(payload.estimatedTextTokens);
      const estimatedImageTokens = asNumber(payload.estimatedImageTokens);
      const estimatedNativeTokens = asNumber(payload.estimatedNativeTokens);
      const estimatedTokensSaved = asNumber(payload.estimatedTokensSaved);
      entry.tokenOptimizer = {
        ...(model ? { model } : {}),
        compressedChars,
        pageCount,
        ...(estimatedTextTokens !== null ? { estimatedTextTokens } : {}),
        ...(estimatedImageTokens !== null ? { estimatedImageTokens } : {}),
        ...(estimatedNativeTokens !== null ? { estimatedNativeTokens } : {}),
        ...(estimatedTokensSaved !== null ? { estimatedTokensSaved } : {}),
        attachments,
      };
    }
  }
  const itemType = extractWorkLogItemType(payload);
  const requestKind = extractWorkLogRequestKind(payload);
  const readImagePath = extractReadImagePath(payload, {
    itemType,
    requestKind,
    title: title ?? activity.summary,
  });
  if (detail && !readImagePath) {
    entry.detail =
      activity.kind === "user-input.auto-answered" ? notificationDisplayText(detail) : detail;
  }
  if (!isTaskActivity && !readImagePath) {
    const fullOutput = extractToolFullOutput(payload);
    if (fullOutput && fullOutput.length > (detail?.length ?? 0)) {
      entry.fullOutput = fullOutput;
    }
    const data = asRecord(payload?.data);
    if (data?.live === true && typeof data.output === "string" && data.output.length > 0) {
      entry.liveOutput = data.output;
    }
  }
  if (!readImagePath && payload?.hasFullOutput === true) {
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
  if (changedFiles.length > 0 && !readImagePath) {
    entry.changedFiles = changedFiles;
  }
  if (!isTaskActivity && !readImagePath) {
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
    entry.toolTitle =
      readImagePath &&
      ["tool", "tool call"].includes(normalizeCompactToolLabel(title).toLowerCase())
        ? "Read image"
        : title;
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
  if (readImagePath) {
    entry.readImagePath = readImagePath;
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
    const displayedImage = extractDisplayedImageAttachment(payload, entry.sollaTool);
    if (displayedImage) {
      entry.displayedImageAttachmentId = displayedImage.attachmentId;
      entry.displayedImageName = displayedImage.name;
    } else {
      const snapshotImage = previewSnapshotImage(payload, activity.summary);
      if (snapshotImage?.kind === "attachment") {
        entry.snapshotAttachmentId = snapshotImage.attachmentId;
      } else if (snapshotImage?.kind === "inline") {
        entry.snapshotImageSrc = snapshotImage.src;
      }
    }
  }
  if (toolCallId) {
    entry.toolCallId = toolCallId;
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
    entry[workLogCollapseKey] = collapseKey;
  }
  derivedWorkLogEntryByActivity.set(activity, entry);
  return entry;
}

import { isSollaToolUpdateWorkEntry } from "@t3tools/client-runtime/state/thread-timeline";
import {
  normalizeCompactToolLabel,
  workEntryIndicatesToolFailure,
  workEntryIndicatesToolSuccess,
  workLogEntryIsToolLike,
  workLogEntryThoughtText,
  type WorkLogEntry,
} from "@t3tools/client-runtime/state/work-log-derivation";
import {
  previewComputerControlAction,
  previewComputerControlHeading,
} from "@t3tools/shared/previewComputerControl";
import { describeSollaToolCall } from "@t3tools/shared/sollaToolCall";
import { splitDisplayFilePath } from "@t3tools/shared/toolChangeDiff";

import type { RawThreadFeedEntry, ThreadFeedActivity, ThreadFeedFilePreview } from "./types";

const FILE_TOOL_HEADING_PATTERN = /^(?:read|view|edit|write|create|delete)\s+file$/i;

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

function workEntryIcon(entry: WorkLogEntry): ThreadFeedActivity["icon"] {
  if (
    entry.sourceActivityKind === "user-input.requested" ||
    entry.sourceActivityKind === "user-input.resolved" ||
    entry.sourceActivityKind === "user-input.auto-answered"
  ) {
    return "message";
  }
  if (entry.sourceActivityKind === "runtime.warning") return "warning";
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
  appendUniqueBlock(entry.detail ?? entry.readImagePath);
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
    Boolean((entry.detail ?? entry.readImagePath)?.trim()) ||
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
  const detail = (workEntry.detail ?? workEntry.readImagePath)?.trim();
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
  workEntry: Pick<WorkLogEntry, "detail" | "command" | "changedFiles" | "readImagePath">,
): string | null {
  if (workEntry.command) return workEntry.command;
  if ((workEntry.changedFiles?.length ?? 0) === 0) {
    return workEntry.detail ?? workEntry.readImagePath ?? null;
  }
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

/** Projects a derived work-log entry into a raw mobile thread feed item. */
export function formatWorkLogEntryForMobileFeed(entry: WorkLogEntry): RawThreadFeedEntry {
  const entryTurnId = entry.turnId ?? null;
  if (isSollaToolUpdateWorkEntry(entry)) {
    const update = entry.sollaToolUpdate!;
    return {
      type: "solla-tool-update",
      id: entry.id,
      createdAt: entry.createdAt,
      label: update.label,
      toolNames: update.toolNames,
      prompt: update.prompt,
    };
  }
  const thought = workLogEntryThoughtText(entry);
  if (thought !== null) {
    return {
      type: "thought",
      id: entry.id,
      createdAt: entry.createdAt,
      turnId: entryTurnId,
      text: thought,
      folded: entry.folded === true,
    };
  }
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
    [summary, detail, entry.fileChangeDiff?.patch ? entry.fileChangeDiff.patch : getFullDetail()]
      .filter((value, index, values): value is string => {
        return Boolean(value) && values.indexOf(value) === index;
      })
      .join("\n"),
  );
  return {
    type: "activity",
    id: entry.id,
    createdAt: entry.createdAt,
    turnId: entryTurnId,
    activity: {
      ...(entry.sourceActivityKind !== undefined
        ? { sourceActivityKind: entry.sourceActivityKind }
        : {}),
      id: entry.id,
      createdAt: entry.createdAt,
      turnId: entryTurnId,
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
            ...(entry.readImageSourceActivityId
              ? { readImageSourceActivityId: entry.readImageSourceActivityId }
              : {}),
            ...(entry.readImageInlineSrc ? { readImageInlineSrc: entry.readImageInlineSrc } : {}),
            ...(entry.readImageAttachmentId
              ? { readImageAttachmentId: entry.readImageAttachmentId }
              : {}),
          }
        : {}),
      ...(entry.snapshotImageSrc ? { snapshotImageSrc: entry.snapshotImageSrc } : {}),
      ...(entry.snapshotAttachmentId ? { snapshotAttachmentId: entry.snapshotAttachmentId } : {}),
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
}

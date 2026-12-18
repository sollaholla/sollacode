import {
  previewComputerControlAction,
  previewComputerControlHeading,
} from "@t3tools/shared/previewComputerControl";
import { formatWorkspaceRelativePath } from "../../../../filePathDisplay";
import { splitDisplayFilePath } from "../../../../lib/toolChangeDiff";
import { normalizeCompactToolLabel } from "../../MessagesTimeline.logic";
import { type TimelineWorkEntry } from "../timelineContexts";

export type WorkEntryIconName =
  | "bot"
  | "check"
  | "circle-alert"
  | "eye"
  | "file-search"
  | "globe"
  | "hammer"
  | "message-circle"
  | "mouse"
  | "minus"
  | "square-pen"
  | "terminal"
  | "wrench"
  | "x"
  | "zap";

export interface WorkEntryFilePreview {
  readonly fileName: string;
  readonly directory: string | null;
  readonly extraFileCount: number;
  readonly fullDisplayPath: string;
}

const FILE_TOOL_HEADING_PATTERN = /^(?:read|view|edit|write|create|delete)\s+file$/i;
const LIVE_OUTPUT_PREVIEW_LINES = 6;

export const stopRowToggle = (e: { stopPropagation: () => void }): void => {
  e.stopPropagation();
};

export function workToneIcon(tone: TimelineWorkEntry["tone"]): {
  iconName: WorkEntryIconName;
  className: string;
} {
  if (tone === "error") {
    return {
      iconName: "circle-alert",
      className: "text-foreground/92",
    };
  }
  if (tone === "thinking") {
    return {
      iconName: "bot",
      className: "text-foreground/92",
    };
  }
  if (tone === "info") {
    return {
      iconName: "check",
      className: "text-muted-foreground",
    };
  }
  return {
    iconName: "zap",
    className: "text-foreground/92",
  };
}

export function workEntryFilePreview(
  workEntry: Pick<
    TimelineWorkEntry,
    "detail" | "command" | "changedFiles" | "itemType" | "requestKind" | "toolTitle" | "label"
  >,
  workspaceRoot: string | undefined,
): WorkEntryFilePreview | null {
  if (workEntry.command) return null;
  if ((workEntry.changedFiles?.length ?? 0) > 0) {
    const [firstPath] = workEntry.changedFiles ?? [];
    if (!firstPath) return null;
    const displayPath = formatWorkspaceRelativePath(firstPath, workspaceRoot);
    const split = splitDisplayFilePath(displayPath);
    if (!split.fileName) return null;
    return {
      fileName: split.fileName,
      directory: split.directory,
      extraFileCount: Math.max(0, (workEntry.changedFiles?.length ?? 1) - 1),
      fullDisplayPath: displayPath,
    };
  }
  const detail = workEntry.detail?.trim();
  if (!detail || detail.includes("\n")) return null;
  const heading = normalizeCompactToolLabel(workEntry.toolTitle ?? workEntry.label);
  const looksLikeFileTool =
    workEntry.itemType === "file_change" ||
    workEntry.requestKind === "file-change" ||
    workEntry.requestKind === "file-read" ||
    FILE_TOOL_HEADING_PATTERN.test(heading);
  if (!looksLikeFileTool || (!detail.includes("/") && !detail.includes("\\"))) {
    return null;
  }
  const displayPath = formatWorkspaceRelativePath(detail, workspaceRoot);
  const split = splitDisplayFilePath(displayPath);
  if (!split.fileName) return null;
  return {
    fileName: split.fileName,
    directory: split.directory,
    extraFileCount: 0,
    fullDisplayPath: displayPath,
  };
}

export function workEntryPreview(
  workEntry: Pick<TimelineWorkEntry, "detail" | "command" | "changedFiles">,
  workspaceRoot: string | undefined,
): string | null {
  if (workEntry.command) return workEntry.command;
  if ((workEntry.changedFiles?.length ?? 0) === 0) return workEntry.detail ?? null;
  const [firstPath] = workEntry.changedFiles ?? [];
  if (!firstPath) return null;
  const displayPath = formatWorkspaceRelativePath(firstPath, workspaceRoot);
  return workEntry.changedFiles!.length === 1
    ? displayPath
    : `${displayPath} +${workEntry.changedFiles!.length - 1} more`;
}

export function workEntryRawCommand(
  workEntry: Pick<TimelineWorkEntry, "command" | "rawCommand">,
): string | null {
  const rawCommand = workEntry.rawCommand?.trim();
  if (!rawCommand || !workEntry.command) {
    return null;
  }
  return rawCommand === workEntry.command.trim() ? null : rawCommand;
}

export function buildToolCallExpandedBody(
  workEntry: TimelineWorkEntry,
  workspaceRoot: string | undefined,
  loadedFullContent?: string | null,
): string | null {
  const blocks: string[] = [];
  const pushUnique = (value: string | null | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !blocks.includes(trimmed)) {
      blocks.push(trimmed);
    }
  };
  if (workEntry.tokenOptimizer) {
    const optimized = workEntry.tokenOptimizer;
    pushUnique(
      [
        `${optimized.compressedChars.toLocaleString()} characters rendered across ${optimized.pageCount.toLocaleString()} ${optimized.pageCount === 1 ? "page" : "pages"}`,
        optimized.estimatedTextTokens !== undefined
          ? `Text baseline: ~${optimized.estimatedTextTokens.toLocaleString()} tokens`
          : null,
        optimized.estimatedImageTokens !== undefined
          ? `Image input: ~${optimized.estimatedImageTokens.toLocaleString()} tokens`
          : null,
        optimized.estimatedNativeTokens !== undefined
          ? `Optimizer framing: ~${optimized.estimatedNativeTokens.toLocaleString()} tokens`
          : null,
        optimized.estimatedTokensSaved !== undefined
          ? `Estimated saved: ~${optimized.estimatedTokensSaved.toLocaleString()} tokens`
          : null,
      ]
        .filter((line): line is string => line !== null)
        .join("\n"),
    );
  }
  if (workEntry.itemType === "mcp_tool_call" && workEntry.toolData !== undefined) {
    // When full uncapped MCP output has been loaded on demand, omit the inline
    // capped `result` copy from the MCP metadata header so it isn't duplicated.
    if (
      loadedFullContent &&
      workEntry.toolData !== null &&
      typeof workEntry.toolData === "object" &&
      !Array.isArray(workEntry.toolData) &&
      "result" in workEntry.toolData
    ) {
      const { result: _cappedResult, ...mcpMeta } = workEntry.toolData as Record<string, unknown>;
      if (Object.keys(mcpMeta).length > 0) {
        pushUnique(`MCP call\n${JSON.stringify(mcpMeta, null, 2)}`);
      }
    } else {
      pushUnique(`MCP call\n${JSON.stringify(workEntry.toolData, null, 2)}`);
    }
  } else if (workEntry.sollaTool) {
    const { tool, args } = workEntry.sollaTool;
    pushUnique(args === null ? tool : `${tool}\n${JSON.stringify(args, null, 2)}`);
  }
  const raw = workEntryRawCommand(workEntry);
  if (raw?.trim()) {
    pushUnique(raw);
  } else if (workEntry.command?.trim()) {
    pushUnique(workEntry.command);
  }
  pushUnique(loadedFullContent ?? workEntry.fullOutput ?? workEntry.detail);
  const changedFiles = workEntry.changedFiles ?? [];
  if (changedFiles.length > 0) {
    pushUnique(
      changedFiles
        .map((filePath) => formatWorkspaceRelativePath(filePath, workspaceRoot))
        .join("\n"),
    );
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

export function workEntryIconName(workEntry: TimelineWorkEntry): WorkEntryIconName {
  if (workEntry.toolLifecycleStatus === "stopped") return "minus";
  if (workEntry.sourceActivityKind === "token-optimizer.applied") {
    return "zap";
  }
  if (
    workEntry.sourceActivityKind === "user-input.requested" ||
    workEntry.sourceActivityKind === "user-input.resolved" ||
    workEntry.sourceActivityKind === "user-input.auto-answered"
  ) {
    return "message-circle";
  }
  if (workEntry.requestKind === "command") return "terminal";
  if (workEntry.requestKind === "file-read") return "eye";
  if (workEntry.requestKind === "file-change") return "square-pen";

  if (workEntry.itemType === "command_execution" || workEntry.command) {
    return "terminal";
  }
  if (workEntry.itemType === "file_change" || (workEntry.changedFiles?.length ?? 0) > 0) {
    return "square-pen";
  }
  if (
    normalizeCompactToolLabel(workEntry.toolTitle ?? workEntry.label).toLowerCase() ===
    "searched files"
  ) {
    return "file-search";
  }
  if (workEntry.itemType === "web_search") return "globe";
  if (workEntry.itemType === "image_view") return "eye";
  if (
    previewComputerControlAction({
      ...(workEntry.toolTitle !== undefined ? { toolTitle: workEntry.toolTitle } : {}),
      toolData: workEntry.toolData,
    }) !== null
  ) {
    return "mouse";
  }

  switch (workEntry.itemType) {
    case "mcp_tool_call":
      return "wrench";
    case "dynamic_tool_call":
    case "collab_agent_tool_call":
      return "hammer";
  }

  return workToneIcon(workEntry.tone).iconName;
}

function capitalizePhrase(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return value;
  }
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

export function toolWorkEntryHeading(workEntry: TimelineWorkEntry): string {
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

/** The last few lines of a running command's output, or null when there are none. */
export function liveOutputPreview(liveOutput: string | undefined): string | null {
  const text = liveOutput?.trimEnd();
  if (!text) return null;
  return text.split("\n").slice(-LIVE_OUTPUT_PREVIEW_LINES).join("\n");
}

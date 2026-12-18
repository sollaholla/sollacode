import { type ToolLifecycleItemType } from "@t3tools/contracts";
import { isWorkspaceImagePreviewPath, readImageToolOutputPath } from "@t3tools/shared/filePreview";
import { normalizeEmbeddedWindowsAbsolutePath } from "@t3tools/shared/path";
import { isToolLifecycleItemType } from "@t3tools/shared/providerRuntime";

import { requestKindFromRequestType, type PendingApproval } from "../threadActivity.ts";
import {
  asNumber,
  asRecord,
  asTrimmedString,
  normalizeCompactToolLabel,
  stripTrailingExitCode,
  type WorkLogEntry,
  type WorkLogToolLifecycleStatus,
} from "./types.ts";

export function extractWorkLogToolLifecycleStatus(
  payload: Record<string, unknown> | null,
): WorkLogToolLifecycleStatus | undefined {
  if (!payload) {
    return undefined;
  }
  const s = payload.status;
  if (
    s === "inProgress" ||
    s === "completed" ||
    s === "failed" ||
    s === "declined" ||
    s === "stopped"
  ) {
    return s;
  }
  return undefined;
}

export function extractToolTitle(payload: Record<string, unknown> | null): string | null {
  return asTrimmedString(payload?.title);
}

export function extractToolCallId(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  return asTrimmedString(data?.toolCallId);
}

const INLINE_READ_IMAGE_EXTENSIONS = [".avif", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".webp"];
const READ_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "absolutePath",
  "absolute_path",
  "savedPath",
  "saved_path",
] as const;

function isInlineRasterImagePath(path: string): boolean {
  const normalized = path.split(/[?#]/, 1)[0]?.toLowerCase() ?? "";
  return (
    isWorkspaceImagePreviewPath(normalized) &&
    INLINE_READ_IMAGE_EXTENSIONS.some((extension) => normalized.endsWith(extension))
  );
}

function structuredReadPath(record: Record<string, unknown> | null): string | null {
  if (!record) return null;
  for (const key of READ_PATH_KEYS) {
    const value = asTrimmedString(record[key]);
    if (value && isInlineRasterImagePath(value)) {
      return normalizeEmbeddedWindowsAbsolutePath(value);
    }
  }
  return null;
}

function readPathFromInvocationDetail(detail: string | null): string | null {
  if (!detail) return null;
  const match = /^\s*Read\s*:\s*(\{[\s\S]*\})\s*$/iu.exec(detail);
  if (!match?.[1]) return null;
  try {
    return structuredReadPath(asRecord(JSON.parse(match[1]) as unknown));
  } catch {
    return null;
  }
}

function readImagePathFromText(value: string | null): string | null {
  if (!value) return null;
  for (const line of value.split(/\r?\n/u)) {
    const candidate = line
      .trim()
      .replace(/^(?:image\s+view|view\s+image|read\s+image|read\s+file)\s*:?\s*/iu, "")
      .replace(/^["'`]|["'`]$/gu, "")
      .trim();
    if (candidate && isInlineRasterImagePath(candidate)) {
      return normalizeEmbeddedWindowsAbsolutePath(candidate);
    }
  }
  return null;
}

export function extractReadImagePath(
  payload: Record<string, unknown> | null,
  metadata: {
    readonly itemType: ToolLifecycleItemType | undefined;
    readonly requestKind: PendingApproval["requestKind"] | undefined;
    readonly title: string;
  },
): string | null {
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const rawInput = asRecord(data?.rawInput);
  const itemInput = asRecord(item?.input);
  const itemArguments = asRecord(item?.arguments);
  const payloadInput = asRecord(payload?.input);
  const kind = asTrimmedString(data?.kind)?.toLowerCase();
  const normalizedTitle = metadata.title.toLowerCase();
  const detail = asTrimmedString(payload?.detail);
  const detailReadPath = readPathFromInvocationDetail(detail);
  const outputImagePath = readImageToolOutputPath(payload);
  const titleImagePath = readImagePathFromText(metadata.title);
  const detailImagePath = readImagePathFromText(detail);
  const hasExplicitReadTitle =
    normalizedTitle === "read" ||
    normalizedTitle.includes("read file") ||
    normalizedTitle.includes("read image") ||
    normalizedTitle.includes("view image") ||
    normalizedTitle.includes("image view");
  const isReadCall =
    metadata.requestKind === "file-read" ||
    metadata.itemType === "image_view" ||
    kind === "read" ||
    kind === "view" ||
    hasExplicitReadTitle ||
    detailReadPath !== null ||
    outputImagePath !== null;
  if (!isReadCall) return null;

  return (
    structuredReadPath(rawInput) ??
    structuredReadPath(itemInput) ??
    structuredReadPath(itemArguments) ??
    structuredReadPath(item) ??
    structuredReadPath(payloadInput) ??
    structuredReadPath(data) ??
    (outputImagePath ? normalizeEmbeddedWindowsAbsolutePath(outputImagePath) : null) ??
    titleImagePath ??
    detailImagePath ??
    detailReadPath
  );
}

function normalizeInlinePreview(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateInlinePreview(value: string, maxLength = 84): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

function normalizePreviewForComparison(value: string | null | undefined): string | null {
  const normalized = asTrimmedString(value);
  if (!normalized) {
    return null;
  }
  return normalizeCompactToolLabel(normalizeInlinePreview(normalized)).toLowerCase();
}

function summarizeToolTextOutput(value: string): string | null {
  const lines: Array<string> = [];
  for (const rawLine of value.split(/\r?\n/u)) {
    const line = normalizeInlinePreview(rawLine);
    if (line.length > 0) {
      lines.push(line);
    }
  }
  const firstLine = lines.find((line) => line !== "```");
  if (firstLine) {
    return truncateInlinePreview(firstLine);
  }
  if (lines.length > 1) {
    return `${lines.length.toLocaleString()} lines`;
  }
  return null;
}

function summarizeToolRawOutput(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  const rawOutput = asRecord(data?.rawOutput);
  if (!rawOutput) {
    return null;
  }

  const totalFiles = asNumber(rawOutput.totalFiles);
  if (totalFiles !== null) {
    const suffix = rawOutput.truncated === true ? "+" : "";
    return `${totalFiles.toLocaleString()} file${totalFiles === 1 ? "" : "s"}${suffix}`;
  }

  const content = asTrimmedString(rawOutput.content);
  if (content) {
    return summarizeToolTextOutput(content);
  }

  const stdout = asTrimmedString(rawOutput.stdout);
  if (stdout) {
    return summarizeToolTextOutput(stdout);
  }

  return null;
}

const TOOL_FULL_OUTPUT_MAX_CHARS = 16_384;

export function extractToolFullOutput(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  if (!data) return null;
  const item = asRecord(data.item);
  const rawOutput = asRecord(data.rawOutput);
  const parts: string[] = [];
  for (const candidate of [
    data.output,
    data.aggregatedOutput,
    item?.aggregatedOutput,
    rawOutput?.aggregatedOutput,
    rawOutput?.output,
    rawOutput?.content,
    rawOutput?.stdout,
  ]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      parts.push(candidate.trimEnd());
      break;
    }
  }
  const stderr = rawOutput?.stderr;
  if (typeof stderr === "string" && stderr.trim().length > 0) parts.push(stderr.trimEnd());
  if (parts.length === 0) return null;
  const text = stripTrailingExitCode(parts.join("\n")).output;
  return text ? text.slice(0, TOOL_FULL_OUTPUT_MAX_CHARS) : null;
}

function isCommandToolDetail(payload: Record<string, unknown> | null, heading: string): boolean {
  const data = asRecord(payload?.data);
  const kind = asTrimmedString(data?.kind)?.toLowerCase();
  const title = asTrimmedString(payload?.title ?? heading)?.toLowerCase();
  return (
    extractWorkLogItemType(payload) === "command_execution" ||
    kind === "execute" ||
    title === "terminal" ||
    title === "ran command"
  );
}

export function extractToolDetail(
  payload: Record<string, unknown> | null,
  heading: string,
): string | null {
  const rawDetail = asTrimmedString(payload?.detail);
  const detail = rawDetail ? stripTrailingExitCode(rawDetail).output : null;
  const normalizedHeading = normalizePreviewForComparison(heading);
  const normalizedDetail = normalizePreviewForComparison(detail);

  if (detail && normalizedHeading !== normalizedDetail) {
    return detail;
  }

  if (isCommandToolDetail(payload, heading)) {
    return null;
  }

  const rawOutputSummary = summarizeToolRawOutput(payload);
  if (rawOutputSummary) {
    const normalizedRawOutputSummary = normalizePreviewForComparison(rawOutputSummary);
    if (normalizedRawOutputSummary !== normalizedHeading) {
      return rawOutputSummary;
    }
  }

  return null;
}

export function extractWorkLogItemType(
  payload: Record<string, unknown> | null,
): WorkLogEntry["itemType"] | undefined {
  if (typeof payload?.itemType === "string" && isToolLifecycleItemType(payload.itemType)) {
    return payload.itemType;
  }
  return undefined;
}

export function extractWorkLogRequestKind(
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

function collectChangedFiles(value: unknown, target: string[], seen: Set<string>, depth: number) {
  if (depth > 4 || target.length >= 12) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectChangedFiles(entry, target, seen, depth + 1);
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

  for (const nestedKey of [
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
  ]) {
    if (!(nestedKey in record)) {
      continue;
    }
    collectChangedFiles(record[nestedKey], target, seen, depth + 1);
    if (target.length >= 12) {
      return;
    }
  }
}

export function extractChangedFiles(payload: Record<string, unknown> | null): string[] {
  const changedFiles: string[] = [];
  const seen = new Set<string>();
  collectChangedFiles(asRecord(payload?.data), changedFiles, seen, 0);
  return changedFiles;
}

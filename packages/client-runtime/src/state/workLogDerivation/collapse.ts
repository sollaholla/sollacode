import { mergeSollaToolSentMessages, type SollaToolCall } from "@t3tools/shared/sollaToolCall";

import {
  normalizeCompactToolLabel,
  workLogCollapseKey,
  type DerivedWorkLogEntry,
} from "./types.ts";

// A collapsed tool row is a pure function of the two rows it folds, so the
// same pair yields the same object on every derivation. Keeping its identity
// lets per-entry caches and row comparisons skip unchanged tool calls.
const mergedWorkLogEntryByPair = new WeakMap<
  DerivedWorkLogEntry,
  WeakMap<DerivedWorkLogEntry, DerivedWorkLogEntry>
>();

export function collapseDerivedWorkLogEntries(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
): DerivedWorkLogEntry[] {
  const collapsed: DerivedWorkLogEntry[] = [];
  const openIndexByToolCall = new Map<string, number>();
  for (const entry of entries) {
    const lastIndex = collapsed.length - 1;
    const previous = collapsed[lastIndex];
    const callKey = entry.toolCallId !== undefined ? entry[workLogCollapseKey] : undefined;
    let mergeIndex = -1;
    if (previous && shouldCollapseToolLifecycleEntries(previous, entry)) {
      mergeIndex = lastIndex;
    } else if (callKey !== undefined && isToolLifecycleEntry(entry)) {
      const openIndex = openIndexByToolCall.get(callKey);
      if (openIndex !== undefined && collapsed[openIndex]?.sourceActivityKind === "tool.updated") {
        mergeIndex = openIndex;
      }
    }
    if (mergeIndex === -1) {
      collapsed.push(entry);
      mergeIndex = collapsed.length - 1;
    } else {
      collapsed[mergeIndex] = mergeDerivedWorkLogEntriesOnce(collapsed[mergeIndex]!, entry);
    }
    if (callKey !== undefined) {
      if (entry.sourceActivityKind === "tool.updated") openIndexByToolCall.set(callKey, mergeIndex);
      else openIndexByToolCall.delete(callKey);
    }
  }
  return collapsed;
}

function isToolLifecycleEntry(entry: DerivedWorkLogEntry): boolean {
  return (
    entry.sourceActivityKind === "tool.updated" || entry.sourceActivityKind === "tool.completed"
  );
}

function mergeDerivedWorkLogEntriesOnce(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): DerivedWorkLogEntry {
  let mergedByNext = mergedWorkLogEntryByPair.get(previous);
  if (mergedByNext === undefined) {
    mergedByNext = new WeakMap();
    mergedWorkLogEntryByPair.set(previous, mergedByNext);
  }
  let merged = mergedByNext.get(next);
  if (merged === undefined) {
    merged = mergeDerivedWorkLogEntries(previous, next);
    mergedByNext.set(next, merged);
  }
  return merged;
}

function shouldCollapseToolLifecycleEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): boolean {
  if (
    previous.sourceActivityKind !== "tool.updated" &&
    previous.sourceActivityKind !== "tool.completed"
  ) {
    return false;
  }
  if (next.sourceActivityKind !== "tool.updated" && next.sourceActivityKind !== "tool.completed") {
    return false;
  }
  if (previous.sourceActivityKind === "tool.completed") {
    return false;
  }
  if (
    previous[workLogCollapseKey] !== undefined &&
    previous[workLogCollapseKey] === next[workLogCollapseKey]
  ) {
    return true;
  }
  return (
    previous.toolCallId !== undefined &&
    next.toolCallId === undefined &&
    previous.itemType === next.itemType &&
    normalizeCompactToolLabel(previous.toolTitle ?? previous.label) ===
      normalizeCompactToolLabel(next.toolTitle ?? next.label)
  );
}

function mergeDerivedWorkLogEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): DerivedWorkLogEntry {
  const readImagePath = next.readImagePath ?? previous.readImagePath;
  const readImageSourceActivityId = next.readImagePath
    ? next.readImageSourceActivityId
    : previous.readImageSourceActivityId;
  const readImageInlineSrc = next.readImageInlineSrc ?? previous.readImageInlineSrc;
  const readImageAttachmentId = next.readImageAttachmentId ?? previous.readImageAttachmentId;
  const snapshotImageSrc = next.snapshotImageSrc ?? previous.snapshotImageSrc;
  const snapshotAttachmentId = next.snapshotAttachmentId ?? previous.snapshotAttachmentId;
  const changedFiles = readImagePath
    ? []
    : mergeChangedFiles(previous.changedFiles, next.changedFiles);
  const fileChangeDiff = readImagePath
    ? undefined
    : (next.fileChangeDiff ?? previous.fileChangeDiff);
  const detail = readImagePath ? undefined : (next.detail ?? previous.detail);
  const fullOutput = readImagePath ? undefined : (next.fullOutput ?? previous.fullOutput);
  const hasFullOutput = readImagePath
    ? undefined
    : next.hasFullOutput === true || previous.hasFullOutput === true
      ? true
      : undefined;
  const fullOutputSourceActivityId = readImagePath
    ? undefined
    : next.hasFullOutput === true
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
  const collapseKey = next[workLogCollapseKey] ?? previous[workLogCollapseKey];
  const toolCallId = next.toolCallId ?? previous.toolCallId;
  const toolLifecycleStatus = next.toolLifecycleStatus ?? previous.toolLifecycleStatus;
  const toolData = next.toolData ?? previous.toolData;
  const sollaTool = mergeSollaToolCall(previous.sollaTool, next.sollaTool);
  const sollaMessage = mergeSollaToolSentMessages(previous.sollaMessage, next.sollaMessage);
  const merged = {
    ...previous,
    ...next,
    ...(detail ? { detail } : {}),
    ...(fullOutput ? { fullOutput } : {}),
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
    ...(readImagePath ? { readImagePath } : {}),
    ...(readImageSourceActivityId ? { readImageSourceActivityId } : {}),
    ...(readImageInlineSrc ? { readImageInlineSrc } : {}),
    ...(readImageAttachmentId ? { readImageAttachmentId } : {}),
    ...(snapshotImageSrc ? { snapshotImageSrc } : {}),
    ...(snapshotAttachmentId ? { snapshotAttachmentId } : {}),
    ...(collapseKey ? { [workLogCollapseKey]: collapseKey } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolLifecycleStatus !== undefined ? { toolLifecycleStatus } : {}),
    ...(toolData !== undefined ? { toolData } : {}),
    ...(sollaTool !== undefined ? { sollaTool } : {}),
    ...(sollaMessage !== undefined ? { sollaMessage } : {}),
  };
  if (readImagePath) {
    delete merged.detail;
    delete merged.fullOutput;
    delete merged.hasFullOutput;
    delete merged.fullOutputSourceActivityId;
    delete merged.changedFiles;
    delete merged.fileChangeDiff;
  }
  if (next.liveOutput === undefined) {
    delete merged.liveOutput;
  }
  return merged;
}

/** A started call often has no arguments yet; keep whichever frame reported them. */
function mergeSollaToolCall(
  previous: SollaToolCall | undefined,
  next: SollaToolCall | undefined,
): SollaToolCall | undefined {
  const hasArgs = (call: SollaToolCall | undefined) =>
    call?.args != null && Object.keys(call.args).length > 0;
  if (hasArgs(next)) return next;
  if (hasArgs(previous)) return previous;
  return next ?? previous;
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

export function deriveToolLifecycleCollapseKey(entry: DerivedWorkLogEntry): string | undefined {
  if (
    entry.sourceActivityKind !== "tool.updated" &&
    entry.sourceActivityKind !== "tool.completed"
  ) {
    return undefined;
  }
  if (entry.toolCallId) {
    return `tool:${entry.toolCallId}`;
  }
  const normalizedLabel = normalizeCompactToolLabel(entry.toolTitle ?? entry.label);
  const detail = entry.detail?.trim() ?? "";
  const itemType = entry.itemType ?? "";
  if (normalizedLabel.length === 0 && detail.length === 0 && itemType.length === 0) {
    return undefined;
  }
  return [itemType, normalizedLabel, detail].join("\u001f");
}

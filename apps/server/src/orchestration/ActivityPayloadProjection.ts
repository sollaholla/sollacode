import {
  type OrchestrationEvent,
  type OrchestrationThreadActivity,
  type OrchestrationThreadDetailSnapshot,
  type OrchestrationThreadHistoryPage,
} from "@t3tools/contracts";
import { isToolLifecycleItemType } from "@t3tools/shared/providerRuntime";
import { readImageToolOutputPath } from "@t3tools/shared/filePreview";
import { normalizeToolActivityPayload } from "@t3tools/shared/toolActivity";
import {
  extractToolChangeDiff,
  PROJECTED_TOOL_CHANGE_DIFF_OPTIONS,
  toProjectedToolChangeDiff,
} from "@t3tools/shared/toolChangeDiff";
import { unprojectedPayloadHasDroppedText } from "./activityFullOutput.ts";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function pushChangedFile(target: string[], seen: Set<string>, value: unknown): void {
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
): void {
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

function projectCommandData(data: Record<string, unknown>): Record<string, unknown> | undefined {
  const item = asRecord(data.item);
  if (!item) {
    return undefined;
  }

  const projectedItem: Record<string, unknown> = {};
  if ("command" in item) {
    projectedItem.command = item.command;
  }

  const input = asRecord(item.input);
  if (input && "command" in input) {
    projectedItem.input = { command: input.command };
  }

  const result = asRecord(item.result);
  if (result && "command" in result) {
    projectedItem.result = { command: result.command };
  }

  return Object.keys(projectedItem).length > 0 ? projectedItem : undefined;
}

function summarizeToolTextOutput(value: string): string | null {
  const lines: string[] = [];
  for (const rawLine of value.split(/\r?\n/u)) {
    const line = rawLine.replace(/\s+/g, " ").trim();
    if (line.length > 0) {
      lines.push(line);
    }
  }

  const firstLine = lines.find((line) => line !== "```");
  if (firstLine) {
    return firstLine.length <= 84 ? firstLine : `${firstLine.slice(0, 83).trimEnd()}…`;
  }
  if (lines.length > 1) {
    return `${lines.length.toLocaleString()} lines`;
  }
  return null;
}

function projectRawOutput(value: unknown): Record<string, unknown> | undefined {
  const rawOutput = asRecord(value);
  if (!rawOutput) {
    return undefined;
  }

  if (typeof rawOutput.totalFiles === "number" && Number.isFinite(rawOutput.totalFiles)) {
    return {
      totalFiles: rawOutput.totalFiles,
      ...(rawOutput.truncated === true ? { truncated: true } : {}),
    };
  }

  const content = asTrimmedString(rawOutput.content);
  if (content) {
    const summary = summarizeToolTextOutput(content);
    return summary ? { content: summary } : undefined;
  }

  const stdout = asTrimmedString(rawOutput.stdout);
  if (stdout) {
    const summary = summarizeToolTextOutput(stdout);
    return summary ? { content: summary } : undefined;
  }

  return undefined;
}

/**
 * Longest text a client is sent from inside an MCP tool result. The expanded
 * row and Copy show the whole MCP item as JSON, and a person reads the start of
 * a result, not 100 KB of an accessibility tree or a task list. A cut string
 * says how much was left out; the full text stays in persistence.
 */
export const MCP_RESULT_STRING_MAX_CHARS = 8_192;

function capString(value: string): string {
  if (value.length <= MCP_RESULT_STRING_MAX_CHARS) {
    return value;
  }
  let end = MCP_RESULT_STRING_MAX_CHARS;
  // Never cut a surrogate pair in half.
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return `${value.slice(0, end)}… [${value.length - end} more characters not shown]`;
}

/** Same reference back when nothing needed capping, so the common row costs no copy. */
function capStrings(value: unknown): unknown {
  if (typeof value === "string") {
    return capString(value);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const capped = capStrings(entry);
      changed ||= capped !== entry;
      return capped;
    });
    return changed ? next : value;
  }
  const record = asRecord(value);
  if (!record) {
    return value;
  }
  // An image block's `data` is base64 the client renders; cutting it would
  // corrupt the picture rather than shorten a text.
  const isImage = record.type === "image";
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const capped = isImage && key === "data" ? entry : capStrings(entry);
    changed ||= capped !== entry;
    next[key] = capped;
  }
  return changed ? next : value;
}

/**
 * MCP results arrive with the same payload twice: `content` (what a model and
 * the client read) and `structuredContent` (a copy no client reads). Only the
 * copy goes, and only when `content` is there to stand in for it. `arguments`,
 * `server` and `tool` are left exactly as sent: the client inspects them to
 * label computer-control calls.
 */
function projectMcpToolCallActivity(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown>,
  data: Record<string, unknown>,
): OrchestrationThreadActivity {
  const item = asRecord(data.item);
  const result = asRecord(item?.result);
  if (!item || !result) {
    return activity;
  }
  const hasDuplicate =
    "structuredContent" in result && Array.isArray(result.content) && result.content.length > 0;
  const { structuredContent: _duplicate, ...withoutDuplicate } = result;
  const baseResult = hasDuplicate ? withoutDuplicate : result;
  const trimmed = capStrings(baseResult);
  const stringsCapped = trimmed !== baseResult;
  if (!hasDuplicate && !stringsCapped) {
    return activity;
  }
  return {
    ...activity,
    payload: {
      ...payload,
      ...(stringsCapped ? { hasFullOutput: true } : {}),
      data: { ...data, item: { ...item, result: trimmed } },
    },
  };
}

/**
 * The stored copies of the images a tool returned (a Read of a picture), as
 * `{ type: "image", mimeType, attachmentId }` blocks. The host saves each
 * picture as an attachment when the row is written, and clients show that
 * copy before trying the file. Dropping `result` with the rest of the payload
 * left them only the file, which on another computer needs a slower lookup
 * and is gone once a scratch folder is cleaned (2026-11-11).
 */
function projectStoredResultImages(result: unknown): Array<Record<string, unknown>> | null {
  const content = Array.isArray(result) ? result : asRecord(result)?.content;
  if (!Array.isArray(content)) return null;
  const images: Array<Record<string, unknown>> = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record?.type !== "image" || typeof record.attachmentId !== "string") continue;
    images.push({
      type: "image",
      ...(typeof record.mimeType === "string" ? { mimeType: record.mimeType } : {}),
      attachmentId: record.attachmentId,
    });
  }
  return images.length > 0 ? images : null;
}

/**
 * Removes activity payload fields that no current client reads while retaining
 * the full payload in persistence and the event store.
 */
export function projectActivityPayload(
  activity: OrchestrationThreadActivity,
): OrchestrationThreadActivity {
  const rawPayload = asRecord(activity.payload);
  const rawData = asRecord(rawPayload?.data);
  if (!rawPayload || !rawData) {
    return activity;
  }
  // Normalize historical provider rows (such as Antigravity image reads stored
  // as dynamic_tool_call) before pruning drops `data.name` and `data.arguments`,
  // so older threads reach clients with the same fields as newly recorded ones.
  const payload = asRecord(normalizeToolActivityPayload(rawPayload)) ?? rawPayload;
  const data = asRecord(payload.data) ?? rawData;
  if (payload.itemType === "mcp_tool_call") {
    const normalizedActivity = payload === rawPayload ? activity : { ...activity, payload };
    return projectMcpToolCallActivity(normalizedActivity, payload, data);
  }

  const projectedData: Record<string, unknown> = {};
  // Keep the full image path even when the display detail was shortened or the
  // provider uses savedPath/params instead of the generic file-list keys.
  const imagePath = readImageToolOutputPath(payload);
  if (imagePath) projectedData.path = imagePath;
  const item = projectCommandData(data);
  if (item) {
    projectedData.item = item;
  }
  if ("command" in data) {
    projectedData.command = data.command;
  }

  const itemType =
    typeof payload.itemType === "string" && isToolLifecycleItemType(payload.itemType)
      ? payload.itemType
      : undefined;
  const includeToolInputPaths = itemType === "file_change" || payload.requestKind === "file-change";
  const changedFiles: string[] = [];
  collectChangedFiles(data, changedFiles, new Set<string>(), 0, includeToolInputPaths);
  if (changedFiles.length > 0) {
    // Both clients discover file names by walking objects with path-like keys.
    projectedData.files = changedFiles.map((path) => ({ path }));
  }
  const fileChangeDiff = extractToolChangeDiff(
    {
      itemType,
      payloadData: data,
      changedFiles,
    },
    PROJECTED_TOOL_CHANGE_DIFF_OPTIONS,
  );
  if (fileChangeDiff) {
    projectedData.fileChangeDiff = toProjectedToolChangeDiff(fileChangeDiff);
    if (changedFiles.length === 0) {
      projectedData.files = fileChangeDiff.files.map((file) => ({ path: file.path }));
    }
  }

  if ("toolCallId" in data) {
    projectedData.toolCallId = data.toolCallId;
  }
  if ("kind" in data) {
    projectedData.kind = data.kind;
  }

  const rawOutput = projectRawOutput(data.rawOutput);
  if (rawOutput) {
    projectedData.rawOutput = rawOutput;
  }

  const storedImages = projectStoredResultImages(data.result);
  if (storedImages) {
    projectedData.result = { content: storedImages };
  }

  const projectedPayload: Record<string, unknown> = {
    ...payload,
    data: projectedData,
  };
  if (
    projectedPayload.hasFullOutput !== true &&
    unprojectedPayloadHasDroppedText(payload, projectedPayload)
  ) {
    projectedPayload.hasFullOutput = true;
  }

  return {
    ...activity,
    payload: projectedPayload,
  };
}

/**
 * Matches the validity rule in the web client's
 * `deriveLatestContextWindowSnapshot`: rows without a finite, non-negative
 * `usedTokens` are skipped during its backward walk, so they must not shadow
 * an earlier resolvable row here.
 */
function isResolvableContextWindowActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind !== "context-window.updated") {
    return false;
  }
  const payload = asRecord(activity.payload);
  const usedTokens = payload?.usedTokens;
  return typeof usedTokens === "number" && Number.isFinite(usedTokens) && usedTokens >= 0;
}

/**
 * Drops all but the last resolvable context-window activity per turn from a
 * snapshot. Clients only ever read the latest usage value (walking the array
 * backwards), so shipping the full history — often thousands of rows on long
 * threads — buys nothing. Retention is per turn rather than per thread because
 * a live `thread.reverted` makes the client discard whole turns; keeping each
 * turn's latest row means the meter can still resolve a value from the turns
 * that survive. Malformed rows pass through untouched rather than shadowing a
 * valid earlier row. Live `thread.activity-appended` events are untouched:
 * newer updates still stream through and supersede the retained rows on the
 * client.
 */
function dropStaleContextWindowActivities(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyArray<OrchestrationThreadActivity> {
  const latestIndexByTurn = new Map<string | null, number>();
  for (let index = 0; index < activities.length; index += 1) {
    if (isResolvableContextWindowActivity(activities[index]!)) {
      latestIndexByTurn.set(activities[index]!.turnId, index);
    }
  }
  if (latestIndexByTurn.size === 0) {
    return activities;
  }
  return activities.filter(
    (activity, index) =>
      !isResolvableContextWindowActivity(activity) ||
      latestIndexByTurn.get(activity.turnId) === index,
  );
}

/**
 * Identity both clients use to fold a tool lifecycle row into the call it
 * belongs to (`deriveToolLifecycleCollapseKey` in web's `session-logic` and
 * mobile's `threadActivity`): an explicit `data.toolCallId` when the adapter
 * emits one, otherwise the itemType/title/detail triple. Returns null for rows
 * with no identity at all — those never collapse on the client either, so they
 * must not be dropped here.
 */
function toolLifecycleIdentity(activity: OrchestrationThreadActivity): string | null {
  const payload = asRecord(activity.payload);
  if (!payload) {
    return null;
  }

  const toolCallId = asTrimmedString(asRecord(payload.data)?.toolCallId);
  if (toolCallId) {
    return `id:${toolCallId}`;
  }

  const itemType = asTrimmedString(payload.itemType) ?? "";
  // Mirrors the clients' `normalizeCompactToolLabel`: a completion's title may
  // gain a trailing "complete"/"completed" the in-flight updates lack.
  const label = (asTrimmedString(payload.title) ?? activity.summary)
    .replace(/\s+(?:complete|completed)\s*$/iu, "")
    .trim();
  const detail = asTrimmedString(payload.detail) ?? "";
  if (itemType.length === 0 && label.length === 0 && detail.length === 0) {
    return null;
  }
  return [itemType, label, detail].join("");
}

/**
 * Drops `tool.updated` rows a `tool.completed` row already supersedes. An
 * update is the in-flight snapshot of a call; once the call completes, the
 * completion carries the final state and the clients fold every matching
 * update into it, so shipping the updates buys nothing — 47k such rows exist
 * in one real database, and a single thread carries 2,291 of them totalling
 * ~1MB post-slimming.
 *
 * Matching is per turn for the same reason `dropStaleContextWindowActivities`
 * retains per turn: a live `thread.reverted` makes the client discard whole
 * turns, so a completion in a different turn could vanish and leave the
 * dropped update unrepresented. The completion must also come *after* the
 * update within the turn — a later update belongs to a subsequent call that
 * reuses the same identity and is still in flight. Rows without a lifecycle
 * identity pass through, matching the clients, which never collapse them.
 * Live `thread.activity-appended` events are untouched: updates still stream
 * in real time and the completion supersedes them on the client as before.
 */
function dropSupersededToolUpdatedActivities(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyArray<OrchestrationThreadActivity> {
  const completionIndicesByKey = new Map<string, number[]>();
  for (let index = 0; index < activities.length; index += 1) {
    const activity = activities[index]!;
    if (activity.kind !== "tool.completed") {
      continue;
    }
    const identity = toolLifecycleIdentity(activity);
    if (!identity) {
      continue;
    }
    const key = `${activity.turnId ?? ""} ${identity}`;
    const indices = completionIndicesByKey.get(key);
    if (indices) {
      indices.push(index);
    } else {
      completionIndicesByKey.set(key, [index]);
    }
  }
  if (completionIndicesByKey.size === 0) {
    return activities;
  }

  return activities.filter((activity, index) => {
    if (activity.kind !== "tool.updated") {
      return true;
    }
    const identity = toolLifecycleIdentity(activity);
    if (!identity) {
      return true;
    }
    const indices = completionIndicesByKey.get(`${activity.turnId ?? ""} ${identity}`);
    return !indices?.some((completionIndex) => completionIndex > index);
  });
}

export function projectThreadDetailSnapshot(
  snapshot: OrchestrationThreadDetailSnapshot,
): OrchestrationThreadDetailSnapshot {
  return {
    ...snapshot,
    thread: {
      ...snapshot.thread,
      activities: dropSupersededToolUpdatedActivities(
        dropStaleContextWindowActivities(snapshot.thread.activities),
      ).map(projectActivityPayload),
    },
  };
}

export function projectThreadHistoryPage(
  page: OrchestrationThreadHistoryPage,
): OrchestrationThreadHistoryPage {
  return {
    ...page,
    activities: dropSupersededToolUpdatedActivities(
      dropStaleContextWindowActivities(page.activities),
    ).map(projectActivityPayload),
  };
}

export function projectActivityEvent(event: OrchestrationEvent): OrchestrationEvent {
  if (event.type !== "thread.activity-appended") {
    return event;
  }
  return {
    ...event,
    payload: {
      ...event.payload,
      activity: projectActivityPayload(event.payload.activity),
    },
  };
}

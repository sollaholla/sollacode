import type {
  OrchestrationThreadActivity,
  OrchestrationThreadActivityContentFormat,
  ProviderRuntimeEvent,
} from "@t3tools/contracts";

export interface ExtractedActivityFullOutput {
  readonly content: string;
  readonly format: OrchestrationThreadActivityContentFormat;
}

const DEFAULT_DETAIL_LIMIT = 180;
const REASONING_DETAIL_LIMIT = 4_000;
const MCP_RESULT_INLINE_MAX_CHARS = 8_192;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractTextFromContentBlocks(value: unknown): string | null {
  const blocks = Array.isArray(value) ? value : asRecord(value)?.content;
  if (!Array.isArray(blocks)) return null;
  const parts: string[] = [];
  for (const block of blocks) {
    if (typeof block === "string" && block.trim().length > 0) {
      parts.push(block.trimEnd());
      continue;
    }
    const record = asRecord(block);
    if (!record) continue;
    if (
      record.type === "text" &&
      typeof record.text === "string" &&
      record.text.trim().length > 0
    ) {
      parts.push(record.text.trimEnd());
    } else if (typeof record.content === "string" && record.content.trim().length > 0) {
      parts.push(record.content.trimEnd());
    }
  }
  const joined = parts.join("\n\n").trim();
  return joined.length > 0 ? joined : null;
}

function extractRawOutputText(rawOutput: unknown): string | null {
  if (typeof rawOutput === "string") {
    return asTrimmedString(rawOutput);
  }
  const record = asRecord(rawOutput);
  if (!record) return null;
  const parts: string[] = [];
  for (const candidate of [
    record.aggregatedOutput,
    record.output,
    record.content,
    record.stdout,
    asRecord(record.FileContent)?.content,
  ]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      parts.push(candidate.trimEnd());
      break;
    }
  }
  const stderr = record.stderr;
  if (typeof stderr === "string" && stderr.trim().length > 0) {
    const trimmedStderr = stderr.trimEnd();
    if (!parts.includes(trimmedStderr)) {
      parts.push(trimmedStderr);
    }
  }
  const joined = parts.join("\n").trim();
  return joined.length > 0 ? joined : null;
}

function extractToolOutputFromData(
  itemType: unknown,
  data: Record<string, unknown> | null,
  options?: { readonly onlyWhenMcpExceedsInlineCap?: boolean },
): string | null {
  if (!data) return null;

  const item = asRecord(data.item);
  if (itemType === "mcp_tool_call") {
    const itemResult = item?.result;
    if (itemResult !== undefined) {
      const requireCap = options?.onlyWhenMcpExceedsInlineCap === true;
      const textBlocks = extractTextFromContentBlocks(itemResult);
      if (textBlocks) {
        if (!requireCap || textBlocks.length > MCP_RESULT_INLINE_MAX_CHARS) {
          return textBlocks;
        }
        return null;
      }
      try {
        const serialized = JSON.stringify(itemResult, null, 2);
        if (serialized && (!requireCap || serialized.length > MCP_RESULT_INLINE_MAX_CHARS)) {
          return serialized;
        }
      } catch {
        // Ignore unserializable objects.
      }
    }
    return null;
  }

  for (const candidate of [data.output, data.aggregatedOutput, item?.aggregatedOutput]) {
    const text = asTrimmedString(candidate);
    if (text) return text;
  }

  const rawText = extractRawOutputText(data.rawOutput);
  if (rawText) return rawText;

  if (typeof data.result === "string") {
    return asTrimmedString(data.result);
  }
  const resultBlocks = extractTextFromContentBlocks(data.result);
  if (resultBlocks) return resultBlocks;

  if (item && typeof item.result === "string") {
    return asTrimmedString(item.result);
  }
  const itemResultBlocks = extractTextFromContentBlocks(item?.result);
  if (itemResultBlocks) return itemResultBlocks;

  return null;
}

function shouldPersistSeparately(fullText: string, inlinePreview: string | null): boolean {
  if (fullText.length === 0) return false;
  if (inlinePreview === null) return true;
  if (fullText.length > inlinePreview.length) return true;
  if (fullText.includes("\n") && !inlinePreview.includes("\n")) return true;
  return fullText !== inlinePreview;
}

/**
 * Extracts full untruncated content from a live provider runtime event before
 * ingestion trims the activity row for storage and WebSocket broadcast.
 */
export function extractRuntimeEventFullOutput(
  event: ProviderRuntimeEvent,
  activity: OrchestrationThreadActivity,
): ExtractedActivityFullOutput | null {
  const activityPayload = asRecord(activity.payload);
  const inlineDetail = asTrimmedString(activityPayload?.detail);

  switch (event.type) {
    case "task.completed": {
      const fullText =
        asTrimmedString(event.payload.output) ?? asTrimmedString(event.payload.summary);
      if (!fullText) return null;
      if (
        !shouldPersistSeparately(fullText, inlineDetail) &&
        fullText.length <= DEFAULT_DETAIL_LIMIT
      ) {
        return null;
      }
      return {
        content: fullText,
        format: event.payload.outputFormat ?? "markdown",
      };
    }

    case "task.progress": {
      const fullText =
        asTrimmedString(event.payload.output) ?? asTrimmedString(event.payload.summary);
      if (!fullText) return null;
      if (
        !shouldPersistSeparately(fullText, inlineDetail) &&
        fullText.length <= DEFAULT_DETAIL_LIMIT
      ) {
        return null;
      }
      return {
        content: fullText,
        format: event.payload.outputFormat ?? "plain",
      };
    }

    case "item.completed":
    case "item.updated": {
      if (event.payload.itemType === "reasoning") {
        const fullThought = asTrimmedString(event.payload.detail);
        if (!fullThought || fullThought.length <= REASONING_DETAIL_LIMIT) {
          return null;
        }
        return { content: fullThought, format: "markdown" };
      }
      // Avoid writing intermediate in-progress tool frames to disk; capture
      // once the tool finishes (or on a terminal tool.updated frame).
      if (event.type === "item.updated" && event.payload.status === "inProgress") {
        return null;
      }
      const data = asRecord(event.payload.data);
      const fromData = extractToolOutputFromData(event.payload.itemType, data, {
        onlyWhenMcpExceedsInlineCap: true,
      });
      const fromDetail =
        event.payload.itemType === "mcp_tool_call" ? null : asTrimmedString(event.payload.detail);
      const candidate =
        fromData && (!fromDetail || fromData.length >= fromDetail.length) ? fromData : fromDetail;
      if (!candidate) return null;
      if (
        !shouldPersistSeparately(candidate, inlineDetail) &&
        candidate.length <= DEFAULT_DETAIL_LIMIT
      ) {
        return null;
      }
      return { content: candidate, format: "plain" };
    }

    default:
      return null;
  }
}

/**
 * Fallback extractor for historical rows in `projection_thread_activities`
 * whose full tool output lives inside `payload_json` (stripped by
 * `projectActivityPayload` before sending to clients).
 */
export function extractUnprojectedActivityContent(
  activity: OrchestrationThreadActivity,
): ExtractedActivityFullOutput | null {
  const payload = asRecord(activity.payload);
  if (!payload) return null;

  const explicitFormat: OrchestrationThreadActivityContentFormat =
    payload.outputFormat === "markdown"
      ? "markdown"
      : activity.kind === "task.completed" || activity.kind === "reasoning.updated"
        ? "markdown"
        : "plain";

  const data = asRecord(payload.data);
  const fromData = extractToolOutputFromData(payload.itemType, data);
  if (fromData) {
    return { content: fromData, format: explicitFormat };
  }

  const detail = asTrimmedString(payload.detail);
  if (detail) {
    return { content: detail, format: explicitFormat };
  }

  const summary = asTrimmedString(payload.summary);
  if (summary) {
    return { content: summary, format: explicitFormat };
  }

  return null;
}

/**
 * Returns true when an unprojected activity payload contains substantial text
 * that `projectActivityPayload` drops or truncates, so clients know they can
 * fetch the full text on demand from the historical projection row.
 */
export function unprojectedPayloadHasDroppedText(
  rawPayload: Record<string, unknown>,
  projectedPayload: Record<string, unknown>,
): boolean {
  const rawData = asRecord(rawPayload.data);
  if (!rawData) return false;
  const rawText = extractToolOutputFromData(rawPayload.itemType, rawData);
  if (!rawText) return false;

  const projectedData = asRecord(projectedPayload.data);
  const projectedText = extractToolOutputFromData(projectedPayload.itemType, projectedData);
  if (!projectedText) {
    return rawText.length > 84 || rawText.includes("\n");
  }
  return rawText.length > projectedText.length;
}

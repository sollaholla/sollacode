/**
 * Pure translation from external MCP provider bridge frames and tool records
 * into canonical `ProviderRuntimeEvent` payloads.
 *
 * @module mcpBridge/McpBridgeEventMapper
 */
import {
  EventId,
  ProviderDriverKind,
  RuntimeItemId,
  RuntimeRequestId,
  TurnId,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { ProviderAdapterRequestError } from "../Errors.ts";
import { type McpBridgeEvent } from "./McpBridgeProtocol.ts";

export const MCP_BRIDGE_DRIVER_KIND = ProviderDriverKind.make("mcpBridge");

export function nowIsoUnsafe(): string {
  return DateTime.formatIso(DateTime.nowUnsafe());
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function assertSessionResponse(
  response: Readonly<Record<string, unknown>>,
  sessionId: ThreadId,
  operation: string,
): void {
  const received = stringValue(response.sessionId);
  if (received !== String(sessionId)) {
    throw new Error(`${operation} returned session '${received ?? "missing"}' for '${sessionId}'.`);
  }
}

export function adapterError(method: string, cause: unknown): ProviderAdapterRequestError {
  return new ProviderAdapterRequestError({
    provider: MCP_BRIDGE_DRIVER_KIND,
    method,
    detail: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

function requestTypeForTool(
  toolName: unknown,
): "exec_command_approval" | "file_read_approval" | "file_change_approval" | "dynamic_tool_call" {
  switch (toolName) {
    case "exec_command":
      return "exec_command_approval";
    case "read_file":
    case "list_files":
    case "search_text":
      return "file_read_approval";
    case "replace_text":
    case "write_file":
      return "file_change_approval";
    default:
      return "dynamic_tool_call";
  }
}

function itemTypeForTool(
  toolName: unknown,
): "command_execution" | "file_change" | "dynamic_tool_call" {
  if (toolName === "exec_command") return "command_execution";
  if (toolName === "replace_text" || toolName === "write_file") return "file_change";
  return "dynamic_tool_call";
}

const BRIDGE_TOOL_TITLES: Record<string, string> = {
  exec_command: "Ran command",
  replace_text: "File change",
  write_file: "File change",
  read_file: "Read file",
  read_image: "Read image",
  list_files: "Listed files",
  search_text: "Searched text",
};

const BRIDGE_DETAIL_MAX_CHARS = 4_000;

function clipDetail(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > BRIDGE_DETAIL_MAX_CHARS
    ? `${trimmed.slice(0, BRIDGE_DETAIL_MAX_CHARS)}…`
    : trimmed;
}

/**
 * Detail prefix for a value the row already summarizes. A missing value drops
 * the prefix entirely rather than substituting a placeholder word, so the row
 * reads `14 entries` instead of `. · 14 entries`.
 */
function detailPrefix(value: string | undefined): string {
  return value ? `${value} · ` : "";
}

/**
 * `.`, `./` and an empty string all name the workspace root, which carries no
 * information next to the entry count, so treat them as an absent path.
 */
function displayDirectory(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  const trimmed = path.trim();
  return trimmed === "" || trimmed === "." || trimmed === "./" ? undefined : path;
}

/**
 * Rebuild the payload shape the work-log expansion already understands for
 * native providers: `title` as the heading, `detail` as the expandable body,
 * `data.item.command`/`data.item.path` for command and changed-file chips, and
 * `data.rawOutput` for output summaries. The bridge itself only ships raw
 * `arguments`/`result` records, which the client deliberately does not walk.
 */
function describeBridgeToolItem(
  payload: Readonly<Record<string, unknown>>,
  completed: boolean,
): {
  title: string;
  detail?: string;
  item?: Record<string, unknown>;
  rawOutput?: Record<string, unknown>;
} {
  const toolName = stringValue(payload.name) ?? "Tool call";
  const title = BRIDGE_TOOL_TITLES[toolName] ?? toolName;
  const args = record(payload.arguments);
  const result = record(payload.result);
  const value = record(result.value);
  const failure = completed && result.ok === false ? stringValue(result.error) : undefined;
  const path = stringValue(args.path) ?? stringValue(value.path);

  if (toolName === "exec_command") {
    const command = stringValue(args.command) ?? stringValue(value.command);
    const item = command ? { command, ...(path ? { path } : {}) } : path ? { path } : undefined;
    if (!completed) {
      return {
        title,
        ...(command ? { detail: clipDetail(command) } : {}),
        ...(item ? { item } : {}),
      };
    }
    if (failure !== undefined) {
      return { title, detail: clipDetail(failure), ...(item ? { item } : {}) };
    }
    const stdout = stringValue(value.stdout);
    const stderr = stringValue(value.stderr);
    const output = stdout ?? stderr;
    const exitCode = typeof value.exit_code === "number" ? value.exit_code : undefined;
    const flags = [
      value.timed_out === true ? "timed out" : undefined,
      value.cancelled === true ? "cancelled" : undefined,
      value.truncated === true ? "output truncated" : undefined,
    ].filter((flag): flag is string => flag !== undefined);
    const body = [
      output !== undefined ? clipDetail(output) : undefined,
      flags.length > 0 ? `(${flags.join(", ")})` : undefined,
      exitCode !== undefined ? `<exited with exit code ${exitCode}>` : undefined,
    ]
      .filter((part): part is string => part !== undefined)
      .join("\n");
    return {
      title,
      ...(body ? { detail: body } : {}),
      ...(item ? { item } : {}),
      rawOutput: {
        ...(output !== undefined ? { stdout: output } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      },
    };
  }

  const item = path ? { path } : undefined;
  if (failure !== undefined) {
    return { title, detail: clipDetail(failure), ...(item ? { item } : {}) };
  }

  switch (toolName) {
    case "replace_text":
    case "write_file": {
      const summary = completed
        ? typeof value.replacements === "number"
          ? `${detailPrefix(path)}${value.replacements} replacement${value.replacements === 1 ? "" : "s"}`
          : value.created === true
            ? `${detailPrefix(path)}created`
            : path
        : path;
      return {
        title,
        ...(summary ? { detail: clipDetail(summary) } : {}),
        ...(item ? { item } : {}),
      };
    }
    case "read_file": {
      const range =
        typeof value.start_line === "number" && typeof value.end_line === "number"
          ? ` · lines ${value.start_line}-${value.end_line}`
          : "";
      return {
        title,
        ...(path ? { detail: clipDetail(`${path}${range}`) } : {}),
        ...(item ? { item } : {}),
        ...(completed && stringValue(value.content)
          ? { rawOutput: { content: stringValue(value.content) } }
          : {}),
      };
    }
    case "read_image":
      return { title, ...(path ? { detail: clipDetail(path) } : {}), ...(item ? { item } : {}) };
    case "list_files": {
      const entries = Array.isArray(value.entries) ? value.entries.length : undefined;
      const detail =
        completed && entries !== undefined
          ? `${detailPrefix(displayDirectory(path))}${entries} entr${entries === 1 ? "y" : "ies"}${value.truncated === true ? "+" : ""}`
          : (path ?? stringValue(args.path));
      return {
        title,
        ...(detail ? { detail: clipDetail(detail) } : {}),
        ...(item ? { item } : {}),
        ...(entries !== undefined
          ? { rawOutput: { totalFiles: entries, truncated: value.truncated === true } }
          : {}),
      };
    }
    case "search_text": {
      const pattern = stringValue(args.pattern) ?? stringValue(args.query);
      const matches = Array.isArray(value.matches) ? value.matches.length : undefined;
      const detail =
        completed && matches !== undefined
          ? `${detailPrefix(pattern)}${matches} match${matches === 1 ? "" : "es"}${value.truncated === true ? "+" : ""}`
          : pattern;
      return {
        title,
        ...(detail ? { detail: clipDetail(detail) } : {}),
        ...(item ? { item } : {}),
      };
    }
    default: {
      const argsPreview = Object.keys(args).length > 0 ? JSON.stringify(args) : undefined;
      return {
        title,
        ...(argsPreview ? { detail: clipDetail(argsPreview) } : {}),
        ...(item ? { item } : {}),
      };
    }
  }
}

function eventBase(
  event: McpBridgeEvent,
  instanceId: ProviderInstanceId,
  threadId: ThreadId,
): Omit<ProviderRuntimeEvent, "type" | "payload"> {
  return {
    eventId: EventId.make(event.eventId),
    provider: MCP_BRIDGE_DRIVER_KIND,
    providerInstanceId: instanceId,
    threadId,
    createdAt: event.timestamp,
    ...(event.turnId ? { turnId: TurnId.make(event.turnId) } : {}),
    ...(event.itemId ? { itemId: RuntimeItemId.make(event.itemId) } : {}),
    ...(event.requestId ? { requestId: RuntimeRequestId.make(event.requestId) } : {}),
  };
}

export function mapMcpBridgeEvent(
  event: McpBridgeEvent,
  instanceId: ProviderInstanceId,
  threadId: ThreadId,
): ProviderRuntimeEvent {
  const base = eventBase(event, instanceId, threadId);
  const payload = event.payload;
  switch (event.type) {
    case "session.started":
      return {
        ...base,
        type: "session.started",
        payload: {
          message: `External provider session started${
            stringValue(payload.model) ? ` with ${stringValue(payload.model)}` : ""
          }.`,
          resume: payload.resumeCursor,
        },
      };
    case "session.stopped":
      return {
        ...base,
        type: "session.exited",
        payload: {
          reason: "External provider session stopped.",
          recoverable: true,
          exitKind: "graceful",
        },
      };
    case "turn.started":
      return {
        ...base,
        type: "turn.started",
        payload: stringValue(payload.model) ? { model: stringValue(payload.model) } : {},
      };
    case "turn.completed":
      return {
        ...base,
        type: "turn.completed",
        payload: { state: "completed", stopReason: stringValue(payload.finishReason) ?? "stop" },
      };
    case "turn.interrupted":
      return {
        ...base,
        type: "turn.completed",
        payload: { state: "interrupted", stopReason: "interrupted" },
      };
    case "turn.failed":
      return {
        ...base,
        type: "turn.completed",
        payload: {
          state: "failed",
          errorMessage: stringValue(payload.error) ?? "External provider turn failed.",
        },
      };
    case "content.delta":
      return {
        ...base,
        type: "content.delta",
        payload: {
          streamKind:
            payload.kind === "reasoning" || payload.kind === "reasoning_text"
              ? "reasoning_text"
              : "assistant_text",
          // Browser-backed bridges publish one authoritative completed
          // snapshot here. Solla receives it once as a single delta and never
          // sees both fragments and cumulative snapshots.
          delta: typeof payload.text === "string" ? payload.text : "",
        },
      };
    case "reasoning.status":
    case "runtime.status": {
      // Both land as reasoning rows in the work log. A thought keeps the
      // default "Thinking" heading; a runtime status is the bridge narrating
      // its own state ("Delivering your message to the browser"), and now that
      // each reasoning item is its own durable row it must not wear the
      // model's heading — it is titled by its phase instead.
      const phase = stringValue(payload.phase);
      const statusTitle =
        event.type === "runtime.status"
          ? phase && phase.length > 0
            ? `${phase.charAt(0).toUpperCase()}${phase.slice(1)}`
            : "Status"
          : undefined;
      return {
        ...base,
        itemId: base.itemId ?? RuntimeItemId.make(`${event.turnId ?? event.sessionId}:status`),
        type: "item.updated",
        payload: {
          itemType: "reasoning",
          status: "inProgress",
          ...(statusTitle ? { title: statusTitle } : {}),
          detail: stringValue(payload.text) ?? stringValue(payload.phase) ?? "Provider is working.",
          data: payload,
        },
      };
    }
    case "item.started":
    case "item.updated":
    case "item.completed": {
      // A thought is not a tool call either. The bridge publishes each of the
      // browser model's comments as its own reasoning item so it occupies its
      // own row; routed through itemTypeForTool it became an untitled
      // `dynamic_tool_call`, so every bridge thought reached the timeline as
      // a bare "Tool call" row — text buried in a tool expansion, folded into
      // the work dropdown, instead of reasoning (reported 2026-09-03).
      if (payload.itemType === "reasoning" || payload.kind === "reasoning") {
        const detail = stringValue(payload.text);
        return {
          ...base,
          // Reasoning carries no tool lifecycle. Every frame of one thought is
          // the same durable row, keyed by the host on the item id, so all
          // three openings map to the same upsert rather than bracketing the
          // row with a started/completed pair the work log would render.
          type: "item.updated",
          payload: {
            itemType: "reasoning",
            status: event.type === "item.completed" ? "completed" : "inProgress",
            // No title: an untitled reasoning row is the model thinking, which
            // is what the client renders as a thought.
            ...(detail ? { detail } : {}),
          },
        };
      }
      // An assistant-message item is not a tool item. The bridge emits one to
      // close a tool-loop round's prose so the next round's narration starts a
      // new message; without it the host reuses one message for the whole turn
      // and every round's prose lands as a single wall of paragraphs. Mapping
      // it through itemTypeForTool would force it to a tool type and the host
      // would never release the active message.
      if (payload.itemType === "assistant_message") {
        const detail = stringValue(payload.text);
        return {
          ...base,
          type: event.type,
          payload: {
            itemType: "assistant_message",
            status: event.type === "item.completed" ? "completed" : "inProgress",
            title: "Assistant message",
            ...(detail ? { detail } : {}),
          },
        };
      }
      const toolName = payload.name;
      const completed = event.type === "item.completed";
      const described = describeBridgeToolItem(payload, completed);
      return {
        ...base,
        type: event.type,
        payload: {
          itemType: itemTypeForTool(toolName),
          status: completed
            ? record(payload.result).ok === false
              ? "failed"
              : "completed"
            : "inProgress",
          title: described.title,
          ...(described.detail ? { detail: described.detail } : {}),
          data: {
            ...payload,
            ...(event.itemId ? { toolCallId: event.itemId } : {}),
            ...(described.item ? { item: described.item } : {}),
            ...(described.rawOutput ? { rawOutput: described.rawOutput } : {}),
          },
        },
      };
    }
    case "request.opened":
      return {
        ...base,
        type: "request.opened",
        payload: {
          requestType: requestTypeForTool(payload.toolName),
          ...(stringValue(payload.toolName)
            ? { detail: `Approve ${stringValue(payload.toolName)}` }
            : {}),
          args: payload.arguments,
        },
      };
    case "request.resolved":
      return {
        ...base,
        type: "request.resolved",
        payload: {
          requestType: "unknown",
          decision: payload.approved === true ? "accept" : "decline",
          resolution: payload.response,
        },
      };
    case "user-input.requested":
      return {
        ...base,
        type: "user-input.requested",
        payload: { questions: Array.isArray(payload.questions) ? payload.questions : [] },
      } as ProviderRuntimeEvent;
    case "user-input.resolved":
      return {
        ...base,
        type: "user-input.resolved",
        payload: { answers: record(payload.answers ?? payload.response) },
      };
    case "message.delivered":
      return {
        ...base,
        type: "message.delivered",
        payload: { messageId: stringValue(payload.messageId) ?? "unknown" },
      } as ProviderRuntimeEvent;
    case "runtime.warning":
      return {
        ...base,
        type: "runtime.warning",
        payload: {
          message: stringValue(payload.message) ?? "External provider warning.",
          detail: payload,
        },
      };
    case "runtime.error":
      return {
        ...base,
        type: "runtime.error",
        payload: {
          message:
            stringValue(payload.message) ??
            stringValue(payload.error) ??
            "External provider error.",
          class: "provider_error",
          detail: payload,
        },
      };
  }
}

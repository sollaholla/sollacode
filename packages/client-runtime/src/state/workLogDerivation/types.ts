import {
  type OrchestrationThreadActivity,
  type ToolLifecycleItemType,
  type TurnId,
} from "@t3tools/contracts";
import { type SollaToolCall, type SollaToolSentMessage } from "@t3tools/shared/sollaToolCall";
import { type ParsedSollaToolUpdate } from "@t3tools/shared/sollaToolUpdate";
import { type ToolChangeDiffSummary } from "@t3tools/shared/toolChangeDiff";

import { type AutomaticAnswer } from "../automaticAnswers.ts";
import { type PendingApproval } from "../threadActivity.ts";

export const MESSAGE_DELIVERED_ACTIVITY_KIND = "message.delivered";
export const QUEUED_MESSAGES_PROMOTED_ACTIVITY_KIND = "provider.queue.promoted";
export const QUEUED_MESSAGE_STEERED_ACTIVITY_KIND = "provider.queue.steered";
export const QUEUED_MESSAGE_STEER_RETURNED_ACTIVITY_KIND = "provider.queue.steer-returned";

export type WorkLogToolLifecycleStatus =
  | "inProgress"
  | "completed"
  | "failed"
  | "declined"
  | "stopped";

export interface WorkLogEntry {
  id: string;
  createdAt: string;
  turnId?: TurnId | null;
  label: string;
  detail?: string;
  /**
   * Everything the tool printed that this device holds, when that is more
   * than `detail` (which the server stores cut short). Shown when the row is
   * opened.
   */
  fullOutput?: string;
  /** True when the server persists fuller content loadable on demand via HTTP. */
  hasFullOutput?: boolean;
  /** Activity id carrying the off-band full output when merged frames differ in id. */
  fullOutputSourceActivityId?: string;
  /** Preferred display format for the activity's output. */
  outputFormat?: "markdown" | "plain";
  /** The newest lines from a command that is still running. */
  liveOutput?: string;
  command?: string;
  rawCommand?: string;
  changedFiles?: ReadonlyArray<string>;
  /** Extracted or synthesized per-file unified diff for file-editing tool calls. */
  fileChangeDiff?: ToolChangeDiffSummary;
  tone: "thinking" | "tool" | "info" | "error";
  toolTitle?: string;
  toolData?: unknown;
  itemType?: ToolLifecycleItemType;
  requestKind?: PendingApproval["requestKind"];
  /** Structured workspace path targeted by a recognized image-read tool call. */
  readImagePath?: string;
  /**
   * Activity that actually supplied `readImagePath`. Display rows merge tool
   * lifecycle updates, so this can differ from the final row id.
   */
  readImageSourceActivityId?: string;
  /**
   * The image the tool returned to the model, as a `data:` URL. Tools that
   * shoot into a scratch directory routinely rewrite or delete the file
   * behind `readImagePath`, and this copy is then the only one left.
   */
  readImageInlineSrc?: string;
  /** The image the tool returned, stored by the host as an attachment (0.1.852+). */
  readImageAttachmentId?: string;
  /** The page a `preview_snapshot` call captured, as a `data:` URL (rows saved before 0.1.708). */
  snapshotImageSrc?: string;
  /** The attachment persisted by a successful `display_image` MCP tool call. */
  displayedImageAttachmentId?: string;
  /** Optional caption/alt/filename label for a `display_image` MCP tool call. */
  displayedImageName?: string;
  /** The attachment the server stored a `preview_snapshot` call's page in. */
  snapshotAttachmentId?: string;
  /** From runtime item / task payload `status` when present (e.g. tool.updated). */
  toolLifecycleStatus?: WorkLogToolLifecycleStatus;
  pausedForQueuedMessage?: true;
  /** Originating orchestration activity kind (e.g. `user-input.requested`) for row chrome. */
  sourceActivityKind?: OrchestrationThreadActivity["kind"];
  /** A thought that is the model's own working: drawn folded to one line. */
  folded?: boolean;
  /** Parsed Solla MCP tool delta notice delivered to the provider session. */
  sollaToolUpdate?: ParsedSollaToolUpdate;
  /** A question card Agent mode answered by itself. */
  automaticAnswer?: AutomaticAnswer;
  /** A call to one of Solla's own MCP tools, drawn with its own icon and sentence. */
  sollaTool?: SollaToolCall;
  /** Structured message/task sent to another chat, rendered cleanly with a navigation button. */
  sollaMessage?: SollaToolSentMessage;
  tokenOptimizer?: {
    readonly model?: string;
    readonly compressedChars: number;
    readonly pageCount: number;
    readonly estimatedTextTokens?: number;
    readonly estimatedImageTokens?: number;
    readonly estimatedNativeTokens?: number;
    readonly estimatedTokensSaved?: number;
    readonly attachments: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
    }>;
  };
}

export const workLogCollapseKey = Symbol();

export interface DerivedWorkLogEntry extends WorkLogEntry {
  sourceActivityKind: OrchestrationThreadActivity["kind"];
  [workLogCollapseKey]?: string;
  toolCallId?: string;
}

export function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

export function stripTrailingExitCode(value: string): {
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

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

export function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

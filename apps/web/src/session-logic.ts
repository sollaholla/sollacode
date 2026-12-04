import { isClaudeNoResponseLine } from "@t3tools/shared/resumePrompt";
import { isStaleUserInputFailureDetail } from "@t3tools/shared/userQuestionPrompt";
import { parseCredentialRequest, type CredentialRequest } from "@t3tools/shared/credentialRequest";
import {
  parseContactChangeRequest,
  type ContactChangeRequest,
} from "@t3tools/shared/contactChangeRequest";
import {
  parseResponseApprovalPrompt,
  type ResponseApprovalPrompt,
} from "@t3tools/shared/responseApprovalPrompt";
import {
  isReasoningStatusPlaceholder,
  isRoutineMusePollingNotice,
  isPausedProviderFailureActivity,
  isProviderInterruptionErrorActivity,
  withoutRedundantAutoAnswerResolutions,
} from "@t3tools/client-runtime/state/thread-activity";
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import {
  ApprovalRequestId,
  isToolLifecycleItemType,
  type OrchestrationLatestTurn,
  type OrchestrationThreadActivity,
  ProviderDriverKind,
  SHIP_IT_CTA_ACTIVITY_KIND,
  type ToolLifecycleItemType,
  type UserInputQuestion,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import {
  inlineToolImageDataUrl,
  previewSnapshotImage,
  toolResultImageAttachmentId,
  isWorkspaceImagePreviewPath,
  readImageToolOutputPath,
} from "@t3tools/shared/filePreview";
import {
  MESSAGE_DELIVERED_ACTIVITY_KIND,
  QUEUED_MESSAGES_PROMOTED_ACTIVITY_KIND,
  QUEUED_MESSAGE_STEERED_ACTIVITY_KIND,
  QUEUED_MESSAGE_STEER_RETURNED_ACTIVITY_KIND,
} from "./messageDelivery";
import { normalizeEmbeddedWindowsAbsolutePath } from "@t3tools/shared/path";
import { normalizeToolActivityPayload } from "@t3tools/shared/toolActivity";
import {
  newestProposedPlan,
  proposedPlanStatus,
  waitingProposedPlan,
  type ProposedPlanStatus,
} from "@t3tools/shared/proposedPlans";
import { selectCurrentTaskList, TASK_LIST_ACTIVITY_KIND } from "@t3tools/shared/taskLists";
import { MESSAGE_ERASED_ACTIVITY_KIND } from "@t3tools/shared/messageErase";
import {
  parseSollaToolUpdateActivity,
  SOLLA_TOOLS_UPDATED_ACTIVITY_KIND,
  type ParsedSollaToolUpdate,
} from "@t3tools/shared/sollaToolUpdate";
import {
  mergeSollaToolSentMessages,
  recognizeSollaToolCall,
  sollaToolSentMessage,
  type SollaToolCall,
  type SollaToolSentMessage,
} from "@t3tools/shared/sollaToolCall";
import { TURN_USAGE_ACTIVITY_KIND } from "@t3tools/shared/turnUsage";
import { extractToolChangeDiff, type ToolChangeDiffSummary } from "./lib/toolChangeDiff";

import type {
  ChatMessage,
  ProposedPlan,
  SessionPhase,
  Thread,
  ThreadSession,
  TurnDiffSummary,
} from "./types";

export type ProviderPickerKind = ProviderDriverKind;

export const PROVIDER_OPTIONS: Array<{
  value: ProviderPickerKind;
  label: string;
  available: boolean;
  /** Shown on the model picker sidebar when relevant */
  pickerSidebarBadge?: "new" | "soon";
}> = [
  { value: ProviderDriverKind.make("codex"), label: "Codex", available: true },
  { value: ProviderDriverKind.make("claudeAgent"), label: "Claude", available: true },
  {
    value: ProviderDriverKind.make("opencode"),
    label: "OpenCode",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("cursor"),
    label: "Cursor",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("grok"),
    label: "Grok",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("deepcode"),
    label: "Deep Code",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("muse"),
    label: "Muse Code",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("kimi"),
    label: "Kimi Code",
    available: true,
    pickerSidebarBadge: "new",
  },
  {
    value: ProviderDriverKind.make("mcpBridge"),
    label: "MCP Bridge",
    available: true,
    pickerSidebarBadge: "new",
  },
];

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

const workLogCollapseKey = Symbol();

interface DerivedWorkLogEntry extends WorkLogEntry {
  sourceActivityKind: OrchestrationThreadActivity["kind"];
  [workLogCollapseKey]?: string;
  toolCallId?: string;
}

// Activities are immutable, so a row derived once is reused on every later
// derivation; streaming a turn re-derives the whole log per new activity.
const derivedWorkLogEntryByActivity = new WeakMap<
  OrchestrationThreadActivity,
  DerivedWorkLogEntry
>();
// A collapsed tool row is a pure function of the two rows it folds, so the
// same pair yields the same object on every derivation. Keeping its identity
// lets per-entry caches and row comparisons skip unchanged tool calls.
const mergedWorkLogEntryByPair = new WeakMap<
  DerivedWorkLogEntry,
  WeakMap<DerivedWorkLogEntry, DerivedWorkLogEntry>
>();
// Entries never change after derivation; the failure heuristic scans the
// whole detail text, and the timeline asks it of every work row per render.
const toolFailureByWorkLogEntry = new WeakMap<WorkLogEntry, boolean>();

export interface PendingApproval {
  requestId: ApprovalRequestId;
  requestKind: "command" | "file-read" | "file-change";
  createdAt: string;
  detail?: string;
}

export interface PendingUserInput {
  requestId: ApprovalRequestId;
  createdAt: string;
  questions: ReadonlyArray<UserInputQuestion>;
  /** The turn that raised it; null when the activity carried none. */
  turnId: TurnId | null;
  /** Set when an agent asked the person to sign in: the card collects it instead. */
  credentialRequest?: CredentialRequest;
  /** Set when an agent recommended adding or updating a contact in Contacts. */
  contactChangeRequest?: ContactChangeRequest;
  /** Set when a settled response asked the person a question needing approval/reply. */
  responseApproval?: ResponseApprovalPrompt;
}

/**
 * The agent's progress checklist (TodoWrite, Claude Tasks, Codex update_plan,
 * Cursor todos, a refresh) - carried by `turn.plan.updated` despite the name.
 * Not a proposed plan; see {@link PanelProposedPlan}.
 */
export interface TaskListState {
  createdAt: string;
  turnId: TurnId | null;
  explanation?: string | null;
  steps: Array<{
    step: string;
    status: "pending" | "inProgress" | "completed";
  }>;
}

/** A proposed plan with what became of it; see `@t3tools/shared/proposedPlans`. */
export interface PanelProposedPlan {
  plan: ProposedPlan;
  status: ProposedPlanStatus;
}

export type TimelineEntry =
  | {
      id: string;
      kind: "message";
      createdAt: string;
      message: ChatMessage;
    }
  | {
      id: string;
      kind: "proposed-plan";
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      id: string;
      kind: "work";
      createdAt: string;
      entry: WorkLogEntry;
    };

export function workLogEntryIsToolLike(entry: WorkLogEntry): boolean {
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

/**
 * A thought the model wrote for the reader: an untitled reasoning row whose
 * text is the thought itself.
 *
 * Titled reasoning is something else wearing the same activity kind — a bridge
 * narrating its own state ("Delivering your message to the browser"), or a
 * provider's summary heading — so it stays an ordinary work row. A thought is
 * pulled out of the work group entirely and drawn in the timeline, because
 * reasoning folded behind the work disclosure is reasoning nobody reads.
 *
 * The test is the absence of a provider title, not the row's heading text. The
 * host defaults an untitled reasoning row's summary to "Thinking", so reading
 * the heading also matched a row that carried the literal title "Thinking"
 * over a placeholder body — which drew a paragraph in the transcript saying
 * only "Thinking" (seen live 2026-09-03).
 */
export function workLogEntryIsThought(entry: WorkLogEntry): boolean {
  if (entry.sourceActivityKind !== "reasoning.updated") {
    return false;
  }
  if (entry.toolTitle !== undefined) {
    return false;
  }
  return (entry.detail?.trim().length ?? 0) > 0;
}

/** Heuristic: providers often emit successful lifecycle status while error text lives in `detail` / `command`. */
function toolDetailTextLooksLikeFailure(text: string): boolean {
  const t = text.toLowerCase();
  if (t.includes("file not found")) {
    return true;
  }
  if (t.includes("no files found")) {
    return true;
  }
  if (
    t.includes("enoent") ||
    t.includes("no such file or directory") ||
    t.includes("no such file")
  ) {
    return true;
  }
  if (t.includes("cannot find path") && t.includes("because it does not exist")) {
    return true;
  }
  if (t.includes("commandnotfoundexception")) {
    return true;
  }
  if (t.includes("is not recognized as the name of a cmdlet")) {
    return true;
  }
  if (t.includes("is not recognized") && t.includes("the term '")) {
    return true;
  }
  if (t.includes("a parameter cannot be found that matches parameter name")) {
    return true;
  }
  if (t.includes("command not found")) {
    return true;
  }
  if (/<exited with exit code\s+[1-9]\d*\s*>/i.test(text)) {
    return true;
  }
  if (/exit(?:ed)? with exit code\s+[1-9]\d*/i.test(text)) {
    return true;
  }
  if (/exit code\s*[:\s]\s*[1-9]\d*\b/i.test(text)) {
    return true;
  }
  return false;
}

/** True when the row should show a failure affordance (explicit status/tone or error-shaped tool output). */
export function workEntryIndicatesToolFailure(entry: WorkLogEntry): boolean {
  const cached = toolFailureByWorkLogEntry.get(entry);
  if (cached !== undefined) {
    return cached;
  }
  const failed = deriveWorkEntryIndicatesToolFailure(entry);
  toolFailureByWorkLogEntry.set(entry, failed);
  return failed;
}

function deriveWorkEntryIndicatesToolFailure(entry: WorkLogEntry): boolean {
  if (entry.tone === "error") {
    return true;
  }
  const ls = entry.toolLifecycleStatus;
  if (ls === "failed" || ls === "declined") {
    return true;
  }
  if (!workLogEntryIsToolLike(entry)) {
    return false;
  }
  const parts: string[] = [];
  if (entry.detail) {
    parts.push(entry.detail);
  }
  if (entry.command) {
    parts.push(entry.command);
  }
  const blob = parts.join("\n");
  if (blob.length === 0) {
    return false;
  }
  return toolDetailTextLooksLikeFailure(blob);
}

/** Tool/command row completed without failure (blue check affordance). */
export function workEntryIndicatesToolSuccess(entry: WorkLogEntry): boolean {
  if (!workLogEntryIsToolLike(entry)) {
    return false;
  }
  if (workEntryIndicatesToolFailure(entry)) {
    return false;
  }
  if (entry.tone === "thinking") {
    return false;
  }
  const ls = entry.toolLifecycleStatus;
  if (ls === "failed" || ls === "declined") {
    return false;
  }
  if (ls === "inProgress") {
    return false;
  }
  if (ls === "stopped") {
    return false;
  }
  return true;
}

/** Tool-like row with neither clear success nor failure (empty, incomplete, in progress, etc.). */
export function workEntryIndicatesToolNeutralStatus(entry: WorkLogEntry): boolean {
  if (!workLogEntryIsToolLike(entry)) {
    return false;
  }
  // A thought has no lifecycle to be neutral about. It is tool-like only so
  // it sits in the work log next to the calls it narrates; treating it as an
  // incomplete tool dropped every reasoning row from grouped timelines, so a
  // browser model's comments were stored but never shown (reported 2026-09-01).
  if (entry.tone === "thinking") {
    return false;
  }
  if (workEntryIndicatesToolFailure(entry)) {
    return false;
  }
  if (workEntryIndicatesToolSuccess(entry)) {
    return false;
  }
  return true;
}

export { formatDuration, formatElapsed } from "@t3tools/shared/orchestrationTiming";

type LatestTurnTiming = Pick<OrchestrationLatestTurn, "turnId" | "startedAt" | "completedAt">;
type SessionActivityState = Pick<NonNullable<Thread["session"]>, "status" | "activeTurnId">;

export function isLatestTurnSettled(
  latestTurn: LatestTurnTiming | null,
  session: SessionActivityState | null,
): boolean {
  if (!latestTurn?.startedAt) return false;
  if (!latestTurn.completedAt) return false;
  if (!session) return true;
  if (session.status === "running") return false;
  return true;
}

export function deriveActiveWorkStartedAt(
  latestTurn: LatestTurnTiming | null,
  session: SessionActivityState | null,
  sendStartedAt: string | null,
): string | null {
  const runningTurnId = session?.status === "running" ? session.activeTurnId : null;
  if (runningTurnId !== null) {
    if (latestTurn?.turnId === runningTurnId) {
      return latestTurn.startedAt ?? sendStartedAt;
    }
    // Agent auto-resume starts a new turn without a local send; fall back to
    // the previous turn's start so the timer keeps counting instead of
    // rendering "Working" with no elapsed time.
    return sendStartedAt ?? latestTurn?.startedAt ?? null;
  }
  if (!isLatestTurnSettled(latestTurn, session)) {
    return latestTurn?.startedAt ?? sendStartedAt;
  }
  return sendStartedAt;
}

function requestKindFromRequestType(requestType: unknown): PendingApproval["requestKind"] | null {
  switch (requestType) {
    case "command_execution_approval":
    case "exec_command_approval":
    case "dynamic_tool_call":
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

export function derivePendingApprovals(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): PendingApproval[] {
  const openByRequestId = new Map<ApprovalRequestId, PendingApproval>();
  const ordered = activities
    .filter(
      (activity) =>
        activity.kind === "approval.requested" ||
        activity.kind === "approval.resolved" ||
        activity.kind === "provider.approval.respond.failed",
    )
    .toSorted(compareActivitiesByOrder);

  for (const activity of ordered) {
    const payload =
      activity.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : null;
    const requestId =
      payload && typeof payload.requestId === "string"
        ? ApprovalRequestId.make(payload.requestId)
        : null;
    const requestKind =
      payload &&
      (payload.requestKind === "command" ||
        payload.requestKind === "file-read" ||
        payload.requestKind === "file-change")
        ? payload.requestKind
        : payload
          ? requestKindFromRequestType(payload.requestType)
          : null;
    const detail = payload && typeof payload.detail === "string" ? payload.detail : undefined;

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
      continue;
    }
  }

  return [...openByRequestId.values()].toSorted((left, right) =>
    left.createdAt.localeCompare(right.createdAt),
  );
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
          const optionRecord = option as Record<string, unknown>;
          if (
            typeof optionRecord.label !== "string" ||
            typeof optionRecord.description !== "string"
          ) {
            return null;
          }
          return {
            label: optionRecord.label,
            description: optionRecord.description,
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

/**
 * Questions still waiting on the person, oldest first.
 *
 * A question outlives the turn that asked it: after a restart, an interrupt or
 * a follow-up message, the provider callback is gone, but the server delivers
 * the answer as the person's next message (ProviderCommandReactor's
 * deliverUnroutableUserInputAnswers). So every unresolved question stays
 * answerable, matching the sidebar's "Input" state and the phone. Hiding the
 * ones from earlier turns left a thread marked as asking with nowhere to answer.
 */
export function derivePendingUserInputs(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  /**
   * The turn in play. Its questions come first: the agent is waiting on them,
   * and answering an older one starts a new message that could end that wait.
   */
  currentTurnId?: TurnId | null,
): PendingUserInput[] {
  const openByRequestId = new Map<ApprovalRequestId, PendingUserInput>();
  const ordered = activities
    .filter(
      (activity) =>
        activity.kind === "user-input.requested" ||
        activity.kind === "user-input.resolved" ||
        activity.kind === "provider.user-input.respond.failed",
    )
    .toSorted(compareActivitiesByOrder);

  for (const activity of ordered) {
    const payload =
      activity.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : null;
    const requestId =
      payload && typeof payload.requestId === "string"
        ? ApprovalRequestId.make(payload.requestId)
        : null;
    const detail = payload && typeof payload.detail === "string" ? payload.detail : undefined;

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
        turnId: activity.turnId ?? null,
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

  const isCurrent = (pending: PendingUserInput) =>
    currentTurnId != null && pending.turnId === currentTurnId;
  return [...openByRequestId.values()].toSorted(
    (left, right) =>
      Number(isCurrent(right)) - Number(isCurrent(left)) ||
      left.createdAt.localeCompare(right.createdAt),
  );
}

export function deriveTaskListState(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  proposedPlans: ReadonlyArray<Pick<ProposedPlan, "id" | "createdAt">> = [],
): TaskListState | null {
  // Only task-list activities can be selected, so only they need ordering.
  const taskListActivities = activities
    .filter((activity) => activity.kind === TASK_LIST_ACTIVITY_KIND)
    .toSorted(compareActivitiesByOrder);
  const latest = selectCurrentTaskList(taskListActivities, {
    newestProposedPlanCreatedAt: newestProposedPlan(proposedPlans)?.createdAt ?? null,
  });
  if (!latest) {
    return null;
  }
  const payload =
    latest.payload && typeof latest.payload === "object"
      ? (latest.payload as Record<string, unknown>)
      : null;
  const rawPlan = payload?.plan;
  if (!Array.isArray(rawPlan)) {
    return null;
  }
  const steps: Array<{
    step: string;
    status: "pending" | "inProgress" | "completed";
  }> = [];
  for (const entry of rawPlan) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.step !== "string") {
      continue;
    }
    const status =
      record.status === "completed" || record.status === "inProgress" ? record.status : "pending";
    steps.push({
      step: record.step,
      status,
    });
  }
  if (steps.length === 0) {
    return null;
  }
  return {
    createdAt: latest.createdAt,
    turnId: latest.turnId,
    ...(payload && "explanation" in payload
      ? { explanation: payload.explanation as string | null }
      : {}),
    steps,
  };
}

/** The plan the thread is waiting on: its newest plan while still open. */
export function findWaitingProposedPlan(
  proposedPlans: ReadonlyArray<ProposedPlan>,
): ProposedPlan | null {
  return waitingProposedPlan(proposedPlans);
}

/**
 * The plan the plan panel shows: the one the thread is waiting on, else the one
 * its work implements (possibly another thread's, kept after the turn that
 * started the work), else its newest plan as history. Always with its status,
 * so an implemented or superseded plan never reads as the one to approve.
 */
export function findPanelProposedPlan(input: {
  threads: ReadonlyArray<Pick<Thread, "id" | "proposedPlans">>;
  threadId: ThreadId | string | null | undefined;
  sourceProposedPlan: { readonly threadId: ThreadId; readonly planId: string } | undefined;
}): PanelProposedPlan | null {
  const plansOf = (threadId: ThreadId | string | null | undefined) =>
    input.threads.find((thread) => thread.id === threadId)?.proposedPlans ?? [];
  const ownPlans = plansOf(input.threadId);
  const withStatus = (
    plan: ProposedPlan | null | undefined,
    siblings: ReadonlyArray<ProposedPlan>,
  ): PanelProposedPlan | null =>
    plan ? { plan, status: proposedPlanStatus(plan, siblings) } : null;

  const waiting = waitingProposedPlan(ownPlans);
  if (waiting) return { plan: waiting, status: "waiting" };

  const source = input.sourceProposedPlan;
  if (source) {
    const sourcePlans = plansOf(source.threadId);
    const sourcePlan = withStatus(
      sourcePlans.find((plan) => plan.id === source.planId),
      sourcePlans,
    );
    if (sourcePlan) return sourcePlan;
  }

  return withStatus(newestProposedPlan(ownPlans), ownPlans);
}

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
  if (handoffByTurn.size === 0) return entries;
  return entries.map((entry) => {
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
  // Optimizer summaries are background-only telemetry now; skip persisted ones too.
  if (activity.kind === "token-optimizer.applied") return false;
  // A delivery receipt drives the message checkmarks, nothing else. Rendered
  // here it would add a line per message — the same noise that got the
  // optimizer summary pulled out of the log.
  if (
    activity.kind === MESSAGE_DELIVERED_ACTIVITY_KIND ||
    activity.kind === QUEUED_MESSAGES_PROMOTED_ACTIVITY_KIND ||
    activity.kind === QUEUED_MESSAGE_STEERED_ACTIVITY_KIND ||
    activity.kind === QUEUED_MESSAGE_STEER_RETURNED_ACTIVITY_KIND
  ) {
    return false;
  }
  if (activity.kind === "provider.usage.updated") return false;
  // An answered approval: the pending card already went away and the tool's
  // own row shows how it ended. Full access answers one for every MCP call a
  // Codex turn makes, so these were hundreds of "Approval resolved" lines.
  if (activity.kind === "approval.resolved") return false;
  // Token accounting for Settings → Projects, not something that happened.
  if (activity.kind === TURN_USAGE_ACTIVITY_KIND) return false;
  // The message it names is gone from the chat; that is all there is to see.
  if (activity.kind === MESSAGE_ERASED_ACTIVITY_KIND) return false;
  // The glowing Ship it CTA bar above the composer already presents this; no log noise row.
  if (activity.kind === SHIP_IT_CTA_ACTIVITY_KIND) return false;
  // Drop malformed or empty tool-update rows instead of leaking them into work cards.
  if (
    activity.kind === SOLLA_TOOLS_UPDATED_ACTIVITY_KIND &&
    parseSollaToolUpdateActivity(activity) === null
  ) {
    return false;
  }
  // The retry marker already drives the Working row's "provider slow" label;
  // a second line in the log for the same fact was reported as noise.
  if (activity.kind === "provider.overload.retrying") return false;
  if (isRoutineMusePollingNotice(activity)) return false;
  // Filter before grouping/folding: hiding only the inner content leaves
  // a bordered, padded work card behind for persisted Thinking receipts.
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

function extractWorkLogToolLifecycleStatus(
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
    // A task checklist update, whatever older builds stored as its summary.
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
    const snapshotImage = previewSnapshotImage(payload, activity.summary);
    if (snapshotImage?.kind === "attachment") {
      entry.snapshotAttachmentId = snapshotImage.attachmentId;
    } else if (snapshotImage?.kind === "inline") {
      entry.snapshotImageSrc = snapshotImage.src;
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

function collapseDerivedWorkLogEntries(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
): DerivedWorkLogEntry[] {
  const collapsed: DerivedWorkLogEntry[] = [];
  // Where each still-open tool call sits, by its call id. Tools that run side
  // by side interleave their frames (start A, start B, end A, end B), so a
  // call's end is not always next to its start; without this the start stayed
  // behind as a second row that never finished.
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
  // Live output belongs to the frame that carried it: a finished command
  // shows its result, not the last lines it was caught printing.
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

function deriveToolLifecycleCollapseKey(entry: DerivedWorkLogEntry): string | undefined {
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

function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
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

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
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

function extractToolCallId(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  return asTrimmedString(data?.toolCallId);
}

const INLINE_READ_IMAGE_EXTENSIONS = [".avif", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".webp"];
// `savedPath` is where Codex writes an image it GENERATED (item.type
// "imageGeneration"), as opposed to `path` for one it merely viewed. Both
// arrive as itemType `image_view`, so leaving it out meant a generated image
// rendered as a bare "Image view" row with nothing to look at, while a viewed
// one rendered fine.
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

function extractReadImagePath(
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

/** Most output a row keeps for the opened view; the server stores no more. */
const TOOL_FULL_OUTPUT_MAX_CHARS = 16_384;

/**
 * The text a tool printed, from wherever its provider put it: Antigravity's
 * `output`, Codex's `aggregatedOutput`, or the `stdout`/`stderr`/`content` of
 * an ACP `rawOutput`. Null when the payload holds none.
 */
function extractToolFullOutput(payload: Record<string, unknown> | null): string | null {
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

function extractToolDetail(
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

function extractChangedFiles(payload: Record<string, unknown> | null): string[] {
  const changedFiles: string[] = [];
  const seen = new Set<string>();
  collectChangedFiles(asRecord(payload?.data), changedFiles, seen, 0);
  return changedFiles;
}

/**
 * Display order for activities. Callers filter to the kinds they read before
 * sorting: the sort is stable, so the kept activities land in the same order
 * they would have inside the full list, and a long thread has far fewer of any
 * one kind than activities overall.
 */
function compareActivitiesByOrder(
  left: OrchestrationThreadActivity,
  right: OrchestrationThreadActivity,
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    if (left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
  } else if (left.sequence !== undefined) {
    return 1;
  } else if (right.sequence !== undefined) {
    return -1;
  }

  const createdAtComparison = left.createdAt.localeCompare(right.createdAt);
  if (createdAtComparison !== 0) {
    return createdAtComparison;
  }

  const lifecycleRankComparison =
    compareActivityLifecycleRank(left.kind) - compareActivityLifecycleRank(right.kind);
  if (lifecycleRankComparison !== 0) {
    return lifecycleRankComparison;
  }

  return left.id.localeCompare(right.id);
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

export function deriveTimelineEntries(
  messages: ReadonlyArray<ChatMessage>,
  proposedPlans: ReadonlyArray<ProposedPlan>,
  workEntries: ReadonlyArray<WorkLogEntry>,
): TimelineEntry[] {
  const messageRows: TimelineEntry[] = messages
    .filter((message) => !isClaudeNoResponseLine(message))
    .map((message) => ({
      id: message.id,
      kind: "message",
      createdAt: message.createdAt,
      message,
    }));
  const proposedPlanRows: TimelineEntry[] = proposedPlans.map((proposedPlan) => ({
    id: proposedPlan.id,
    kind: "proposed-plan",
    createdAt: proposedPlan.createdAt,
    proposedPlan,
  }));
  const workRows: TimelineEntry[] = workEntries.map((entry) => ({
    id: entry.id,
    kind: "work",
    createdAt: entry.createdAt,
    entry,
  }));
  return [...messageRows, ...proposedPlanRows, ...workRows].toSorted((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
}

export function inferCheckpointTurnCountByTurnId(
  summaries: ReadonlyArray<TurnDiffSummary>,
): Record<TurnId, number> {
  const sorted = [...summaries].toSorted((a, b) => a.completedAt.localeCompare(b.completedAt));
  const result: Record<TurnId, number> = {};
  for (let index = 0; index < sorted.length; index += 1) {
    const summary = sorted[index];
    if (!summary) continue;
    result[summary.turnId] = index + 1;
  }
  return result;
}

export function derivePhase(session: ThreadSession | null): SessionPhase {
  if (
    !session ||
    session.status === "stopped" ||
    session.status === "interrupted" ||
    session.status === "error"
  ) {
    return "disconnected";
  }
  if (session.status === "starting") return "connecting";
  if (session.status === "running") return "running";
  return "ready";
}

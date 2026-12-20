import {
  ApprovalRequestId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderApprovalDecision,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
  RuntimeMode,
  ThreadId,
  UsageLimitErrorCode,
  UsageLimitPauseInfo,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * A number that also accepts its decimal string form.
 *
 * Models do not always emit JSON numbers for numeric tool arguments: on
 * 2026-09-17 OpenCode's union-alpha passed `waitMs: "5000.0"`, and the strict
 * `Schema.Number` rejected the whole call ("Expected number | undefined, got
 * \"5000.0\""). The string branch decodes through `Number()`, so "5000.0"
 * becomes 5000; non-numeric strings still fail (`FiniteFromString`, so "soon"
 * does not slip through as NaN).
 */
const LenientNumber = Schema.Union([Schema.Number, Schema.FiniteFromString]);

/**
 * One flat multi-action input for the `workspace_consult` tool. Flat rather than
 * a discriminated union at the schema root because a raw `Schema.Union` root
 * breaks the whole MCP `tools/list`; the handler validates per-action fields.
 */
export const WorkspaceConsultInput = Schema.Struct({
  action: Schema.Literals([
    "list_projects",
    "list_threads",
    "ask",
    "read_thread",
    "search_threads",
    "set_runtime_mode",
    "respond_approval",
    "respond_user_input",
  ]).annotate({
    description:
      "What to do. `list_projects` and `list_threads` discover what exists; `ask` puts a question to a project or an existing thread and waits for the reply; `read_thread` reads a conversation's messages and open approvals/questions; `search_threads` finds text across every conversation; `set_runtime_mode`, `respond_approval`, and `respond_user_input` (Full Access owner chats only) change a thread's access mode, approve/decline pending approval prompts, or answer open question cards on this computer or a connected computer.",
  }),
  projectId: Schema.optional(ProjectId).annotate({
    description:
      "Project to scope to. For `ask`, the question opens a NEW thread in this project so the conversation is self-contained. Required for `ask` unless `threadId` is given.",
  }),
  threadId: Schema.optional(ThreadId).annotate({
    description:
      "An existing conversation. For `ask`, the question continues this thread instead of opening a new one. Required for `read_thread`.",
  }),
  environmentId: Schema.optional(EnvironmentId).annotate({
    description:
      "The connected computer a thread or project is on, from the `environmentId` on its `list_threads` or `list_projects` row. Omit for this computer. On `list_threads` and `list_projects` it limits the list to that computer; without it they cover this computer and every connected one.",
  }),
  retryKey: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  ).annotate({
    description:
      "For ask on an existing thread, reuse the same key on retry. Use a new key for a separate intentional repeat. By default identical asks in one caller turn share a delivery.",
  }),
  question: Schema.optional(Schema.String.check(Schema.isMaxLength(32_000))).annotate({
    description:
      'What to ask or reply back. Include the context the other conversation needs — it cannot see your screen or your chat. It is told which chat sent this, so start with the point, not "From the … chat". Required for `ask`.',
  }),
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(120))).annotate({
    description: "Title for the thread `ask` creates. Defaults to a summary of the question.",
  }),
  waitMs: Schema.optional(LenientNumber).annotate({
    description:
      "How long `ask` waits for an answer before returning early, in milliseconds (at most 120000; 0 sends without waiting — and when the target chat is currently waiting on your answer, waitMs 0 delivers your reply straight to its live wait). If it returns still working, poll `read_thread` for the reply.",
  }),
  limit: Schema.optional(LenientNumber).annotate({
    description: "How many recent messages `read_thread` returns. Defaults to 10.",
  }),
  messageId: Schema.optional(MessageId).annotate({
    description:
      "With `read_thread`: read one specific message by its `messageId` (for example `answerMessageId` from a truncated `ask` reply or a `messageId` from `read_thread`), starting at `charOffset`.",
  }),
  charOffset: Schema.optional(LenientNumber).annotate({
    description:
      "With `read_thread` (especially with `messageId`): 0-based character offset to continue reading a truncated message from. Defaults to 0.",
  }),
  maxChars: Schema.optional(LenientNumber).annotate({
    description:
      "Maximum characters returned per message for `read_thread` or `ask` `answer`. Defaults to 16000; up to 120000.",
  }),
  query: Schema.optional(Schema.String.check(Schema.isMaxLength(500))).annotate({
    description:
      "Text to find. Required for `search_threads`; with `read_thread`, returns only that conversation's matching messages.",
  }),
  paged: Schema.optional(Schema.Boolean).annotate({
    description:
      "With `read_thread`: return messages newest first with a `nextCursor` for older ones. Implied by `query` and `cursor`.",
  }),
  cursor: Schema.optional(Schema.String.check(Schema.isMaxLength(4_096))).annotate({
    description: "`nextCursor` from the previous page of `read_thread` or `search_threads`.",
  }),
  runtimeMode: Schema.optional(RuntimeMode).annotate({
    description:
      "For `set_runtime_mode`: target access mode (`full-access`, `auto`, `auto-accept-edits`, or `approval-required`). Switching to `full-access` also auto-approves any open approval requests on that thread.",
  }),
  requestId: Schema.optional(ApprovalRequestId).annotate({
    description:
      "For `respond_approval` or `respond_user_input`: specific open requestId to resolve (omit to resolve all pending approvals or the sole open question card on `threadId`).",
  }),
  decision: Schema.optional(ProviderApprovalDecision).annotate({
    description:
      "For `respond_approval`: `accept`, `acceptForSession` (default), `decline`, or `cancel`.",
  }),
  answers: Schema.optional(ProviderUserInputAnswers).annotate({
    description:
      "For `respond_user_input`: explicit questionId -> answer map (string or string[]) matching the card's question ids.",
  }),
  answerText: Schema.optional(Schema.String.check(Schema.isMaxLength(8_000))).annotate({
    description:
      "For `respond_user_input`: answer text (or exact option label) for a single-question card.",
  }),
  optionIndex: Schema.optional(LenientNumber).annotate({
    description:
      "For `respond_user_input`: 1-based option index (1, 2, 3, …) to select on a single-question multiple-choice card.",
  }),
});
export type WorkspaceConsultInput = typeof WorkspaceConsultInput.Type;

/** Where a row lives when it is not on this computer; pass `environmentId` back to reach it. */
const ConsultRemoteLocation = {
  environmentId: Schema.optional(EnvironmentId),
  /** The connected computer's name. */
  computer: Schema.optional(Schema.String),
};

export const ConsultProjectSummary = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  workspaceRoot: Schema.String,
  threadCount: Schema.Int,
  ...ConsultRemoteLocation,
});

export const ConsultThreadSummary = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** Previous titles before renames, newest first (retains at least the previous two aliases and the original title). Present when the chat has been renamed. */
  previousTitles: Schema.optional(Schema.Array(Schema.String)),
  /** Original title before the chat was renamed. Present when the chat has been renamed. */
  originalTitle: Schema.optional(Schema.String),
  projectId: ProjectId,
  projectTitle: Schema.optional(Schema.String),
  /** Latest turn state: running, completed, error, … */
  state: Schema.optional(Schema.String),
  isWorking: Schema.Boolean,
  /** True for a custom agent's own chat: ask it to reach that agent. */
  isAgent: Schema.Boolean,
  /** Thread's current access mode (`full-access`, `auto`, `auto-accept-edits`, `approval-required`). */
  runtimeMode: Schema.optional(RuntimeMode),
  /** Present and true when the thread has open approval prompts. */
  hasPendingApprovals: Schema.optional(Schema.Boolean),
  /** Present and true when the thread has an open question card waiting for input. */
  hasPendingUserInput: Schema.optional(Schema.Boolean),
  /** Present and true when the chat is currently paused on a usage limit. */
  pausedOnUsageLimit: Schema.optional(Schema.Boolean),
  /** Present when the chat is paused on a usage limit or its provider/model is out of usage. */
  usageLimit: Schema.optional(UsageLimitPauseInfo),
  lastActivityAt: Schema.optional(IsoDateTime),
  ...ConsultRemoteLocation,
});

/** One connected computer a list looked at, so an empty row set is not mistaken for no chats. */
export const ConsultComputer = Schema.Struct({
  environmentId: EnvironmentId,
  computer: Schema.String,
  reachable: Schema.Boolean,
  detail: Schema.optional(Schema.String),
});

export const ConsultMessage = Schema.Struct({
  messageId: Schema.optional(MessageId),
  role: Schema.String,
  text: Schema.String,
  textChars: Schema.optional(Schema.Int),
  truncated: Schema.optional(Schema.Boolean),
  nextCharOffset: Schema.optional(Schema.Int),
  createdAt: IsoDateTime,
});

/** One message `search_threads` found, and where. */
export const ConsultSearchMatch = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  previousTitles: Schema.optional(Schema.Array(Schema.String)),
  originalTitle: Schema.optional(Schema.String),
  role: Schema.String,
  text: Schema.String,
  createdAt: IsoDateTime,
  ...ConsultRemoteLocation,
});

export const ConsultPendingApproval = Schema.Struct({
  requestId: ApprovalRequestId,
  requestKind: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  createdAt: IsoDateTime,
});
export type ConsultPendingApproval = typeof ConsultPendingApproval.Type;

export const ConsultPendingUserInputQuestion = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  options: Schema.optional(Schema.Array(Schema.String)),
});
export type ConsultPendingUserInputQuestion = typeof ConsultPendingUserInputQuestion.Type;

export const ConsultPendingUserInput = Schema.Struct({
  requestId: ApprovalRequestId,
  questions: Schema.Array(ConsultPendingUserInputQuestion),
  createdAt: IsoDateTime,
});
export type ConsultPendingUserInput = typeof ConsultPendingUserInput.Type;

export const WorkspaceConsultResult = Schema.Struct({
  action: Schema.String,
  /** Short human-readable summary of what happened. */
  status: Schema.String,
  projects: Schema.optional(Schema.Array(ConsultProjectSummary)),
  threads: Schema.optional(Schema.Array(ConsultThreadSummary)),
  /** The connected computers a list covered. Absent when there are none. */
  computers: Schema.optional(Schema.Array(ConsultComputer)),
  messages: Schema.optional(Schema.Array(ConsultMessage)),
  matches: Schema.optional(Schema.Array(ConsultSearchMatch)),
  /** Pass back as `cursor` for the next page. Absent on the last one. */
  nextCursor: Schema.optional(Schema.String),
  /** The conversation `ask` used, so a follow-up can continue or poll it. */
  threadId: Schema.optional(ThreadId),
  /** Current or updated access mode for `threadId`. */
  runtimeMode: Schema.optional(RuntimeMode),
  /** Open approval prompts currently waiting on `threadId` (returned by `read_thread`). */
  pendingApprovals: Schema.optional(Schema.Array(ConsultPendingApproval)),
  /** Open question cards currently waiting on `threadId` (returned by `read_thread`). */
  pendingUserInputs: Schema.optional(Schema.Array(ConsultPendingUserInput)),
  /** Approval or user-input request ids resolved by a control action. */
  resolvedRequestIds: Schema.optional(Schema.Array(ApprovalRequestId)),
  /** The reply, when one arrived before the wait elapsed. */
  answer: Schema.optional(Schema.String),
  /** Message id of `answer` in `threadId`, so `read_thread` can read the full text if truncated. */
  answerMessageId: Schema.optional(MessageId),
  answerTotalChars: Schema.optional(Schema.Int),
  answerTruncated: Schema.optional(Schema.Boolean),
  answerNextCharOffset: Schema.optional(Schema.Int),
  answered: Schema.optional(Schema.Boolean),
  /** The outgoing question, distinct from the assistant's answerMessageId. */
  messageId: Schema.optional(MessageId),
  delivery: Schema.optional(Schema.Literals(["queued", "accepted", "answered", "failed"])),
  /** Present and true when the target chat is paused on a usage limit. */
  pausedOnUsageLimit: Schema.optional(Schema.Boolean),
  /** Present when the target chat is paused on a usage limit or its provider/model is out of usage. */
  usageLimit: Schema.optional(UsageLimitPauseInfo),
  /** Set when `threadId` is on a connected computer: pass it back to continue or poll. */
  environmentId: Schema.optional(EnvironmentId),
  computer: Schema.optional(Schema.String),
});
export type WorkspaceConsultResult = typeof WorkspaceConsultResult.Type;

// ── Errors ──────────────────────────────────────────────────────────

export class WorkspaceConsultUnavailableError extends Schema.TaggedErrorClass<WorkspaceConsultUnavailableError>()(
  "WorkspaceConsultUnavailableError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The workspace_consult tool is not available to this chat.";
  }
}

/** A guard declined the request; `reason` tells the calling chat what to do instead. */
export class WorkspaceConsultRefusedError extends Schema.TaggedErrorClass<WorkspaceConsultRefusedError>()(
  "WorkspaceConsultRefusedError",
  {
    reason: Schema.String,
    code: Schema.optional(UsageLimitErrorCode),
    usageLimit: Schema.optional(UsageLimitPauseInfo),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class WorkspaceConsultInvalidInputError extends Schema.TaggedErrorClass<WorkspaceConsultInvalidInputError>()(
  "WorkspaceConsultInvalidInputError",
  { action: Schema.String, missing: Schema.String },
) {
  override get message(): string {
    return `workspace_consult action "${this.action}" requires "${this.missing}".`;
  }
}

export class WorkspaceConsultNotFoundError extends Schema.TaggedErrorClass<WorkspaceConsultNotFoundError>()(
  "WorkspaceConsultNotFoundError",
  { kind: Schema.String, id: Schema.String },
) {
  override get message(): string {
    return `No such ${this.kind}: ${this.id}.`;
  }
}

export class WorkspaceConsultFailedError extends Schema.TaggedErrorClass<WorkspaceConsultFailedError>()(
  "WorkspaceConsultFailedError",
  { operation: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `workspace_consult failed while ${this.operation}: ${this.detail}`;
  }
}

export const WorkspaceConsultError = Schema.Union([
  WorkspaceConsultUnavailableError,
  WorkspaceConsultRefusedError,
  WorkspaceConsultInvalidInputError,
  WorkspaceConsultNotFoundError,
  WorkspaceConsultFailedError,
]);
export type WorkspaceConsultError = typeof WorkspaceConsultError.Type;

// ── Between computers ───────────────────────────────────────────────

/** Where one server sends another a `workspace_consult` call. */
export const REMOTE_CONSULT_PATH = "/api/consult";

/** A chat on another computer calling this one. Its server vouches for these. */
export const RemoteConsultCaller = Schema.Struct({
  environmentId: EnvironmentId,
  /** That computer's name, shown beside the sender on this one. */
  computer: Schema.String,
  threadId: ThreadId,
  /** The name the asked chat shows: the calling chat's title or its agent's name. */
  label: Schema.String,
  /** How many chats were still blocked waiting on this request when it left. */
  upstreamDepth: Schema.Int,
  /** Chats on this computer still waiting on the caller, so asking one back would loop. */
  waitingThreadIds: Schema.Array(ThreadId),
  /** Whether delegated work reached the caller, which may not open new conversations. */
  delegated: Schema.Boolean,
  /**
   * Whether the caller manages agents on its computer: the orchestrator, or a
   * chat holding agent_builder. Only these may reach this computer's
   * orchestrator. Older computers leave it out, which reads as no.
   */
  managesAgents: Schema.optional(Schema.Boolean),
  /**
   * Caller's access ceiling on its own computer so remote asks cannot widen
   * permissions past the originating thread. Older computers leave this out,
   * which fails closed to `"approval-required"`.
   */
  runtimeMode: Schema.optional(RuntimeMode),
  /**
   * Caller's interaction mode on its own computer (`plan` / `default` / `agent`).
   * Older computers leave this out, which defaults to `"default"`.
   */
  interactionMode: Schema.optional(ProviderInteractionMode),
});
export type RemoteConsultCaller = typeof RemoteConsultCaller.Type;

export const RemoteConsultRequest = Schema.Struct({
  input: WorkspaceConsultInput,
  caller: RemoteConsultCaller,
});
export type RemoteConsultRequest = typeof RemoteConsultRequest.Type;

export const RemoteConsultResponse = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), result: WorkspaceConsultResult }),
  Schema.Struct({ ok: Schema.Literal(false), error: WorkspaceConsultError }),
]);
export type RemoteConsultResponse = typeof RemoteConsultResponse.Type;

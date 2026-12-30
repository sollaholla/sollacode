import {
  IsoDateTime,
  ModelSelection,
  OrchestrationSessionStatus,
  ProjectId,
  ProviderInstanceId,
  TerminalSessionStatus,
  ThreadId,
  TrimmedNonEmptyString,
  UsageLimitErrorCode,
  UsageLimitPauseInfo,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const BoundedMessage = TrimmedNonEmptyString.check(Schema.isMaxLength(120_000));

/** Settling is a database write per thread; the cap keeps one call short. */
export const MAX_SETTLE_THREADS_PER_CALL = 100;

// A single flat struct rather than a per-action discriminated union: MCP
// requires a tool's inputSchema to be a top-level `type: "object"` schema, and
// the @modelcontextprotocol/sdk client rejects the entire tools/list response
// when a union (`anyOf`) is advertised instead. Per-action required fields are
// enforced in the handler.
export const WorkspaceOrchestrationInput = Schema.Struct({
  action: Schema.Literals([
    "list_threads",
    "describe_thread",
    "send_to_thread",
    "interrupt_thread",
    "close_side_chat",
    "list_terminals",
    "read_terminal",
    "write_to_terminal",
    "call_user",
    "provider_usage",
    "set_thread_model",
    "settle_threads",
    "unsettle_threads",
  ]),
  threadId: Schema.optional(ThreadId).annotate({
    description:
      "A thread id returned by list_threads. Required for describe_thread, send_to_thread, interrupt_thread, close_side_chat, read_terminal and write_to_terminal. Optional for list_terminals to restrict to one thread.",
  }),
  threadIds: Schema.optional(
    Schema.Array(ThreadId).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MAX_SETTLE_THREADS_PER_CALL),
    ),
  ).annotate({
    description:
      "settle_threads and unsettle_threads only: the threads to change, 1 to 100 per call. Required.",
  }),
  minIdleMinutes: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 525_600 })),
  ).annotate({
    description:
      "settle_threads only: leave alone any thread active more recently than this, checked just before each is settled. 120 means idle for two hours.",
  }),
  terminalId: Schema.optional(TrimmedNonEmptyString).annotate({
    description:
      "A terminal id from list_terminals or list_threads, e.g. term-1. Required for read_terminal and write_to_terminal.",
  }),
  message: Schema.optional(BoundedMessage).annotate({
    description:
      "The message to send as the user, delivered exactly like typing into that thread. Required for send_to_thread.",
  }),
  data: Schema.optional(Schema.String.check(Schema.isMaxLength(65_536))).annotate({
    description:
      "Text to type into the terminal. Required for write_to_terminal. A trailing newline is added unless submit is false or the text already ends with one.",
  }),
  submit: Schema.optional(Schema.Boolean).annotate({
    description:
      "write_to_terminal only: type Enter after the text. Defaults to true. Set false to type without submitting.",
  }),
  includeSettled: Schema.optional(Schema.Boolean).annotate({
    description:
      "list_threads only: include threads the user has already settled. Defaults to false.",
  }),
  callReason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))).annotate({
    description:
      "call_user only: one sentence on why you are calling. The call opens with it, and it shows on the incoming-call screen.",
  }),
  includeSideChats: Schema.optional(Schema.Boolean).annotate({
    description:
      "list_threads only: include side chats spawned by other threads. Defaults to false.",
  }),
  instanceId: Schema.optional(ProviderInstanceId).annotate({
    description:
      "provider_usage: only this provider instance, with its full model list. set_thread_model: the instance to move the chat onto (required).",
  }),
  model: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).annotate({
    description:
      "set_thread_model only: a model slug that instance serves, from provider_usage models. Required.",
  }),
  effort: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(40))).annotate({
    description:
      "set_thread_model only: reasoning effort, one of that model's efforts from provider_usage (e.g. high). Omit to keep the chat's effort on the same model, or the model's default on a new one.",
  }),
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(300))).annotate({
    description:
      "set_thread_model only: one short sentence the person sees in that chat, e.g. 'Claude account is out of usage until 18:00'.",
  }),
});
export type WorkspaceOrchestrationInput = typeof WorkspaceOrchestrationInput.Type;

export const WorkspaceTerminalSummary = Schema.Struct({
  terminalId: Schema.String,
  label: Schema.String,
  status: TerminalSessionStatus,
  hasRunningSubprocess: Schema.Boolean,
});
export type WorkspaceTerminalSummary = typeof WorkspaceTerminalSummary.Type;

export const WorkspaceTerminalDetail = Schema.Struct({
  threadId: ThreadId,
  threadTitle: Schema.String,
  terminalId: Schema.String,
  label: Schema.String,
  status: TerminalSessionStatus,
  hasRunningSubprocess: Schema.Boolean,
  cwd: Schema.String,
});
export type WorkspaceTerminalDetail = typeof WorkspaceTerminalDetail.Type;

export const WorkspaceThreadSummary = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  /**
   * The project's name as the sidebar shows it. Thread titles say what a chat
   * is about, not where it runs, so a person asking about "Open World Game"
   * means this, not a title.
   */
  projectTitle: Schema.optional(Schema.String),
  title: Schema.String,
  /** Previous titles before renames, newest first (retains at least the previous two aliases and the original title). Present when the chat has been renamed. */
  previousTitles: Schema.optional(Schema.Array(Schema.String)),
  /** Original title before the chat was renamed. Present when the chat has been renamed. */
  originalTitle: Schema.optional(Schema.String),
  status: OrchestrationSessionStatus,
  /**
   * What the thread is blocked on, if anything — the orchestrator's main signal.
   * `proposed-plan` means the thread has settled with its newest plan still
   * open — not implemented (by Implement, or by the person answering in Build
   * or Agent) and not closed. Older plans in history are `nothing`.
   */
  waitingOn: Schema.optional(
    Schema.Literals(["approval", "user-input", "proposed-plan", "nothing"]),
  ),
  /**
   * Doing work now, or about to: the sidebar's Working and Waiting for slot. A
   * session or turn in flight, scheduled work for it (`pendingWork`), or
   * background tasks its finished turn left running (`backgroundTaskCount`). A
   * terminal with a running subprocess is listed under `terminals` and does not
   * count.
   */
  isWorking: Schema.Boolean,
  /** Sub-agents, workflows, and backgrounded commands still reporting after the turn ended. */
  backgroundTaskCount: Schema.optional(Schema.Number),
  /**
   * Work the server holds for the thread: `kind` such as agent-continuation,
   * startup-resume, or provider-retry, and `state` such as pending, sleeping,
   * executing, or blocked-authentication. `waitingFor` is `provider-capacity`
   * while the Shared Backend provider’s automatic turn limit holds it.
   */
  pendingWork: Schema.optional(
    Schema.Struct({
      kind: Schema.String,
      state: Schema.String,
      waitingFor: Schema.optional(Schema.String),
    }),
  ),
  isSideChat: Schema.Boolean,
  /**
   * The conversation a side chat was forked from. Present only for a side
   * chat, and only when that parent is still known — "this is a side chat"
   * without saying of what leaves the user hunting for a thread that is not in
   * the sidebar at all.
   */
  sideChatOf: Schema.optional(Schema.String),
  settled: Schema.Boolean,
  lastActivityAt: Schema.optional(IsoDateTime),
  latestTurnState: Schema.optional(Schema.String),
  /**
   * The model the chat's next turn runs on: provider instance, model slug and
   * reasoning effort. Lets an agent find every chat on an exhausted account
   * (see provider_usage) and move it with set_thread_model.
   */
  model: Schema.optional(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      model: Schema.String,
      effort: Schema.optional(Schema.String),
    }),
  ),
  /** Present and true when this chat is currently paused on a usage limit. */
  pausedOnUsageLimit: Schema.optional(Schema.Boolean),
  /** Present when this chat is paused on a usage limit or its provider/model is out of usage. */
  usageLimit: Schema.optional(UsageLimitPauseInfo),
  terminals: Schema.Array(WorkspaceTerminalSummary),
});
export type WorkspaceThreadSummary = typeof WorkspaceThreadSummary.Type;

export const ProviderUsageStatus = Schema.Literals([
  "ok",
  "near_limit",
  "exhausted",
  "unknown",
  "session_scoped",
]);
export type ProviderUsageStatus = typeof ProviderUsageStatus.Type;

export const ProviderUsageWindowSummary = Schema.Struct({
  label: Schema.String,
  /** The percentage on the usage bar; null for balances such as credits. */
  usedPercent: Schema.NullOr(Schema.Number),
  resetsAt: Schema.NullOr(IsoDateTime),
  detail: Schema.optional(Schema.String),
  /** Set when the limit applies to some models only, e.g. "Fable models". */
  appliesTo: Schema.optional(Schema.String),
  exhausted: Schema.optional(Schema.Boolean),
});
export type ProviderUsageWindowSummary = typeof ProviderUsageWindowSummary.Type;

export const ProviderUsageModelSummary = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  efforts: Schema.optional(Schema.Array(Schema.String)),
  defaultEffort: Schema.optional(Schema.String),
  isDefault: Schema.optional(Schema.Boolean),
  /**
   * Usage known to be left for this model across the limits it draws on, the
   * figure the pause card's Switch model shows. 0 means spent; null, unknown.
   */
  percentLeft: Schema.NullOr(Schema.Number),
});
export type ProviderUsageModelSummary = typeof ProviderUsageModelSummary.Type;

export const ProviderUsageSummary = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: Schema.String,
  name: Schema.String,
  /** The signed-in account's email or label, when the provider reports one. */
  account: Schema.NullOr(Schema.String),
  /** Enabled, installed, available and not signed out. Quota aside, a turn could start. */
  usable: Schema.Boolean,
  authStatus: Schema.String,
  status: ProviderUsageStatus,
  message: Schema.optional(Schema.String),
  highestUsedPercent: Schema.NullOr(Schema.Number),
  /** For an exhausted account, when its blocking limits reset. */
  usableAgainAt: Schema.NullOr(IsoDateTime),
  reportedAt: Schema.NullOr(IsoDateTime),
  /** The reading is older than 20 minutes, as the usage bar's "Stale". */
  stale: Schema.Boolean,
  windows: Schema.Array(ProviderUsageWindowSummary),
  models: Schema.Array(ProviderUsageModelSummary),
  modelCount: Schema.Number,
});
export type ProviderUsageSummary = typeof ProviderUsageSummary.Type;

/**
 * What happened to one thread of a settle_threads or unsettle_threads call.
 * `not_found` also covers archived threads and threads on other computers.
 */
export const WorkspaceSettleOutcome = Schema.Struct({
  threadId: ThreadId,
  title: Schema.optional(Schema.String),
  outcome: Schema.Literals([
    "settled",
    "already_settled",
    "unsettled",
    "already_active",
    "refused",
    "not_found",
  ]),
  /** Why it was refused. */
  reason: Schema.optional(Schema.String),
});
export type WorkspaceSettleOutcome = typeof WorkspaceSettleOutcome.Type;

export const WorkspaceOrchestrationResult = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("list_threads"),
    threads: Schema.Array(WorkspaceThreadSummary),
    totalCount: Schema.Number,
  }),
  Schema.Struct({
    action: Schema.Literal("describe_thread"),
    thread: WorkspaceThreadSummary,
  }),
  Schema.Struct({
    action: Schema.Literal("send_to_thread"),
    threadId: ThreadId,
    /** False when a waiting Vibe ticket keeps the message for its Builder; `detail` says so. */
    delivered: Schema.Boolean,
    detail: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("interrupt_thread"),
    threadId: ThreadId,
    interrupted: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("close_side_chat"),
    threadId: ThreadId,
    /** `archived` now, or `after_this_turn` when a side chat closed itself. */
    closed: Schema.Literals(["archived", "after_this_turn"]),
  }),
  Schema.Struct({
    action: Schema.Literal("list_terminals"),
    terminals: Schema.Array(WorkspaceTerminalDetail),
    totalCount: Schema.Number,
  }),
  Schema.Struct({
    action: Schema.Literal("read_terminal"),
    terminal: WorkspaceTerminalDetail,
    output: Schema.String,
    truncated: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("write_to_terminal"),
    threadId: ThreadId,
    terminalId: Schema.String,
    written: Schema.Boolean,
    submitted: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("call_user"),
    /** Whether it rang, and if not, why. */
    status: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literal("provider_usage"),
    checkedAt: IsoDateTime,
    providers: Schema.Array(ProviderUsageSummary),
  }),
  Schema.Struct({
    action: Schema.Literal("set_thread_model"),
    threadId: ThreadId,
    title: Schema.String,
    /** Pass back to set_thread_model to undo the switch. */
    previousModelSelection: ModelSelection,
    modelSelection: ModelSelection,
    changed: Schema.Boolean,
    /** The switch applies from the chat's next turn; a running turn finishes on the old model. */
    effectiveOn: Schema.Literal("next_turn"),
    targetIsWorking: Schema.Boolean,
    /** Whether the notice reached the chat's timeline. */
    noticePosted: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literals(["settle_threads", "unsettle_threads"]),
    results: Schema.Array(WorkspaceSettleOutcome),
    /** Threads this call changed, leaving out those already in that state. */
    changedCount: Schema.Number,
    /** Threads refused or not found. */
    skippedCount: Schema.Number,
  }),
]);
export type WorkspaceOrchestrationResult = typeof WorkspaceOrchestrationResult.Type;

/**
 * Actions that act for the person on another thread: typing into it, stopping
 * it, ringing them. Only the orchestrator thread may take them. Every chat can
 * use the read actions, close_side_chat, and set_thread_model, which changes
 * only a chat's next-turn model and effort and leaves a notice saying who did.
 * settle_threads and unsettle_threads take the orchestrator or a Full Access
 * chat; see settleCallerRefusal.
 */
export const ORCHESTRATOR_ONLY_WORKSPACE_ACTIONS: ReadonlySet<string> = new Set([
  "send_to_thread",
  "interrupt_thread",
  "write_to_terminal",
  "call_user",
]);

export class WorkspaceOrchestrationScopeError extends Schema.TaggedErrorClass<WorkspaceOrchestrationScopeError>()(
  "WorkspaceOrchestrationScopeError",
  {
    threadId: ThreadId,
    action: Schema.String,
  },
) {
  override get message(): string {
    return ORCHESTRATOR_ONLY_WORKSPACE_ACTIONS.has(this.action)
      ? `workspace_orchestration ${this.action} is only available to the orchestrator thread. To message another chat or agent, use workspace_consult ask (waitMs 0 just sends).`
      : "workspace_orchestration is not available to this credential.";
  }
}

export class WorkspaceOrchestrationThreadNotFoundError extends Schema.TaggedErrorClass<WorkspaceOrchestrationThreadNotFoundError>()(
  "WorkspaceOrchestrationThreadNotFoundError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `No thread ${this.threadId} is available in this workspace.`;
  }
}

export class WorkspaceOrchestrationOperationFailedError extends Schema.TaggedErrorClass<WorkspaceOrchestrationOperationFailedError>()(
  "WorkspaceOrchestrationOperationFailedError",
  {
    operation: Schema.String,
    threadId: Schema.optional(ThreadId),
  },
) {
  override get message(): string {
    return `Workspace orchestration failed while ${this.operation}.`;
  }
}

/** Asked for something that is not allowed; says why, or what to do instead. */
export class WorkspaceOrchestrationRefusedError extends Schema.TaggedErrorClass<WorkspaceOrchestrationRefusedError>()(
  "WorkspaceOrchestrationRefusedError",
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

export class WorkspaceOrchestrationInvalidInputError extends Schema.TaggedErrorClass<WorkspaceOrchestrationInvalidInputError>()(
  "WorkspaceOrchestrationInvalidInputError",
  {
    action: Schema.String,
    missing: Schema.String,
  },
) {
  override get message(): string {
    return `workspace_orchestration action "${this.action}" requires "${this.missing}".`;
  }
}

export class WorkspaceOrchestrationTerminalNotFoundError extends Schema.TaggedErrorClass<WorkspaceOrchestrationTerminalNotFoundError>()(
  "WorkspaceOrchestrationTerminalNotFoundError",
  {
    threadId: ThreadId,
    terminalId: Schema.String,
  },
) {
  override get message(): string {
    return `No terminal ${this.terminalId} is open on thread ${this.threadId}.`;
  }
}

export const WorkspaceOrchestrationError = Schema.Union([
  WorkspaceOrchestrationScopeError,
  WorkspaceOrchestrationThreadNotFoundError,
  WorkspaceOrchestrationOperationFailedError,
  WorkspaceOrchestrationInvalidInputError,
  WorkspaceOrchestrationTerminalNotFoundError,
  WorkspaceOrchestrationRefusedError,
]);
export type WorkspaceOrchestrationError = typeof WorkspaceOrchestrationError.Type;

import {
  CODEX_BACKGROUND_TASK_METHOD,
  codexBackgroundTaskId,
  codexBackgroundStopTarget,
  routeCodexBackgroundNotification,
  updateCodexBackgroundTaskMetadata,
  type CodexBackgroundTask,
} from "./CodexSubagentRouting.ts";
import {
  ApprovalRequestId,
  DEFAULT_MODEL,
  EventId,
  ProviderDriverKind,
  ProviderItemId,
  type ProviderInstanceId,
  type ProviderApprovalDecision,
  type ProviderEvent,
  type ProviderInteractionMode,
  type ProviderRequestKind,
  type ProviderSession,
  type ProviderTurnStartResult,
  type ProviderUserInputAnswers,
  RuntimeMode,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { normalizeModelSlug } from "@t3tools/shared/model";
import { isRasterImagePath } from "@t3tools/shared/filePreview";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as CodexRpc from "effect-codex-app-server/rpc";
import * as EffectCodexSchema from "effect-codex-app-server/schema";

import { buildCodexInitializeParams } from "./CodexProvider.ts";
import { codexSessionAppServerArgs } from "./codexLaunchArgs.ts";
import { expandHomePath } from "../../pathExpansion.ts";
import { buildCodexDeveloperInstructions } from "../CodexDeveloperInstructions.ts";
import { SOLLA_THREAD_ENV } from "../sollaThreadTag.ts";
const decodeV2TurnStartResponse = Schema.decodeUnknownEffect(EffectCodexSchema.V2TurnStartResponse);

/** Read only child identity once; failures never stall the provider event stream. */
export function hydrateCodexBackgroundTaskMetadata<E>(input: {
  readonly providerThreadId: string;
  readonly tasks: Map<string, CodexBackgroundTask>;
  readonly readThread: (threadId: string) => Effect.Effect<unknown, E>;
}) {
  return input.readThread(input.providerThreadId).pipe(
    Effect.timeout("5 seconds"),
    Effect.map((response) =>
      updateCodexBackgroundTaskMetadata(input.tasks, input.providerThreadId, response),
    ),
    Effect.catch(() => Effect.succeed(null)),
  );
}

const PROVIDER = ProviderDriverKind.make("codex");

const ANSI_ESCAPE_CHAR = String.fromCharCode(27);
const ANSI_ESCAPE_REGEX = new RegExp(`${ANSI_ESCAPE_CHAR}\\[[0-9;]*m`, "g");
const CODEX_STDERR_LOG_REGEX =
  /^\d{4}-\d{2}-\d{2}T\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+\S+:\s+(.*)$/;
const BENIGN_ERROR_LOG_SNIPPETS = [
  "state db missing rollout path for thread",
  "state db record_discrepancy: find_thread_path_by_id_str_in_subdir, falling_back",
];
const CODEX_APP_SERVER_FORCE_KILL_AFTER = "2 seconds" as const;
/**
 * Ceiling on how long we wait for the app server to answer a request.
 *
 * Every method we call is control plane and normally answers in milliseconds —
 * `turn/start` returns once the prompt is accepted, long before the turn ends —
 * so this only ever fires when the app server has stopped servicing its stdin
 * loop while keeping the pipe open. Without it a wedged app server swallows
 * sends and interrupts forever: the message is persisted, never delivered, and
 * the UI has nothing to report but "waiting for the CLI". Generous enough that
 * a merely busy app server is never mistaken for a wedged one.
 */
const CODEX_APP_SERVER_REQUEST_TIMEOUT = "90 seconds" as const;
const RECOVERABLE_THREAD_RESUME_ERROR_SNIPPETS = [
  "not found",
  "missing thread",
  "no such thread",
  "unknown thread",
  "does not exist",
  "no rollout found",
];

export function hasConfiguredMcpServer(appServerArgs: ReadonlyArray<string> | undefined): boolean {
  return appServerArgs?.some((argument) => argument.includes("mcp_servers.")) === true;
}

export const CodexResumeCursorSchema = Schema.Struct({
  threadId: Schema.String,
  fork: Schema.optional(Schema.Boolean),
});
const CodexUserInputAnswerObject = Schema.Struct({
  answers: Schema.Array(Schema.String),
});
const isCodexResumeCursorSchema = Schema.is(CodexResumeCursorSchema);
const isCodexUserInputAnswerObject = Schema.is(CodexUserInputAnswerObject);
const isCodexAppServerRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);
const isCodexAppServerRequestTimeoutError = Schema.is(
  CodexErrors.CodexAppServerRequestTimeoutError,
);

type McpFormElicitationPayload = Extract<
  EffectCodexSchema.McpServerElicitationRequestParams,
  { readonly mode: "form" }
>;
type McpFormProperty = McpFormElicitationPayload["requestedSchema"]["properties"][string];

interface McpElicitationOption {
  readonly label: string;
  readonly value: string | boolean;
}

function readableElicitationLabel(value: string): string {
  const normalized = value.trim().replaceAll(/[_-]+/g, " ");
  if (normalized.length === 0) return value;
  return `${normalized[0]!.toUpperCase()}${normalized.slice(1)}`;
}

function elicitationOptions(property: McpFormProperty): ReadonlyArray<McpElicitationOption> | null {
  if (property.type === "boolean") {
    return [
      { label: "Yes", value: true },
      { label: "No", value: false },
    ];
  }
  if (property.type !== "string") return null;
  if ("oneOf" in property) {
    return property.oneOf.map((option) => ({
      label: option.title,
      value: option.const,
    }));
  }
  if ("enum" in property) {
    return property.enum.map((value, index) => ({
      label:
        "enumNames" in property && Array.isArray(property.enumNames)
          ? (property.enumNames[index] ?? readableElicitationLabel(value))
          : readableElicitationLabel(value),
      value,
    }));
  }
  if (typeof property.default === "string" && property.default.trim().length > 0) {
    return [{ label: property.default.trim(), value: property.default.trim() }];
  }
  return null;
}

function elicitationHeader(propertyName: string, property: McpFormProperty): string {
  const candidate =
    typeof property.title === "string" && property.title.trim().length > 0
      ? property.title.trim()
      : readableElicitationLabel(propertyName);
  return candidate.slice(0, 12) || "Confirm";
}

/** Codex asking to run an MCP tool, rather than the MCP server asking the person something. */
export function isMcpToolApproval(payload: EffectCodexSchema.McpServerElicitationRequestParams) {
  const meta = payload._meta;
  return (
    typeof meta === "object" &&
    meta !== null &&
    "codex_approval_kind" in meta &&
    meta.codex_approval_kind === "mcp_tool_call"
  );
}

export function mcpFormElicitationQuestions(
  payload: EffectCodexSchema.McpServerElicitationRequestParams,
): ReadonlyArray<EffectCodexSchema.ToolRequestUserInputParams__ToolRequestUserInputQuestion> | null {
  if (payload.mode !== "form") return null;
  const entries = Object.entries(payload.requestedSchema.properties);
  if (entries.length === 0) return null;

  const questions = entries.map(([propertyName, property]) => {
    const options = elicitationOptions(property);
    const hasOptions = options !== null && options.length > 0;
    const isFreeTextString =
      !hasOptions && property.type === "string" && !("oneOf" in property) && !("enum" in property);
    if (!hasOptions && !isFreeTextString) return null;
    const header = elicitationHeader(propertyName, property);
    const propertyDescription =
      typeof property.description === "string" && property.description.trim().length > 0
        ? property.description.trim()
        : undefined;
    return {
      id: propertyName,
      header,
      question:
        entries.length === 1
          ? payload.message
          : `${payload.message}\n\n${propertyDescription ?? header}`,
      isOther: isFreeTextString,
      isSecret: false,
      options: (options ?? []).map((option) => ({
        label: option.label,
        description: `Select ${option.label}.`,
      })),
    } satisfies EffectCodexSchema.ToolRequestUserInputParams__ToolRequestUserInputQuestion;
  });

  return questions.every((question) => question !== null)
    ? questions.filter((question) => question !== null)
    : null;
}

function firstElicitationAnswer(value: ProviderUserInputAnswers[string]): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.find((entry): entry is string => typeof entry === "string");
  }
  if (isCodexUserInputAnswerObject(value)) {
    return value.answers[0];
  }
  return undefined;
}

export function mcpFormElicitationContent(
  payload: EffectCodexSchema.McpServerElicitationRequestParams,
  answers: ProviderUserInputAnswers,
): Record<string, string | boolean> | null {
  if (payload.mode !== "form") return null;
  const content: Record<string, string | boolean> = {};
  for (const [propertyName, property] of Object.entries(payload.requestedSchema.properties)) {
    const answer = firstElicitationAnswer(answers[propertyName]);
    if (property.type === "string" && !("oneOf" in property) && !("enum" in property)) {
      if (!answer) return null;
      const trimmed = answer.trim();
      if (
        trimmed.length === 0 ||
        (typeof property.minLength === "number" && trimmed.length < property.minLength) ||
        (typeof property.maxLength === "number" && trimmed.length > property.maxLength)
      ) {
        return null;
      }
      content[propertyName] = trimmed;
      continue;
    }
    const options = elicitationOptions(property);
    if (!answer || !options) return null;
    const normalized = answer.trim().toLowerCase();
    const selected = options.find(
      (option) =>
        option.label.trim().toLowerCase() === normalized ||
        String(option.value).trim().toLowerCase() === normalized,
    );
    if (!selected) return null;
    content[propertyName] = selected.value;
  }
  return content;
}

// TODO: Verify `packages/effect-codex-app-server/scripts/generate.ts` so the generated
// `V2TurnStartParams` schema includes `collaborationMode` directly.
const CodexTurnStartParamsWithCollaborationMode = EffectCodexSchema.V2TurnStartParams.pipe(
  Schema.fieldsAssign({
    collaborationMode: Schema.optionalKey(EffectCodexSchema.V2TurnStartParams__CollaborationMode),
  }),
);
const decodeCodexTurnStartParamsWithCollaborationMode = Schema.decodeUnknownEffect(
  CodexTurnStartParamsWithCollaborationMode,
);

export type CodexTurnStartParamsWithCollaborationMode =
  typeof CodexTurnStartParamsWithCollaborationMode.Type;

export type CodexResumeCursor = typeof CodexResumeCursorSchema.Type;
type CodexServiceTier = NonNullable<EffectCodexSchema.V2ThreadStartParams["serviceTier"]>;
type CodexThreadItem =
  | EffectCodexSchema.V2ThreadReadResponse["thread"]["turns"][number]["items"][number]
  | EffectCodexSchema.V2ThreadRollbackResponse["thread"]["turns"][number]["items"][number];

export interface CodexSessionRuntimeOptions {
  readonly threadId: ThreadId;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly launchArgs?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly model?: string;
  readonly serviceTier?: CodexServiceTier | undefined;
  /** Native Codex active-context limit that triggers automatic compaction. */
  readonly autoCompactionTokenLimit?: number;
  readonly resumeCursor?: CodexResumeCursor;
  readonly appServerArgs?: ReadonlyArray<string>;
}

export interface CodexSessionRuntimeSendTurnInput {
  readonly input?: string;
  readonly attachments?: ReadonlyArray<{
    readonly type: "image";
    readonly url: string;
  }>;
  readonly model?: string;
  readonly serviceTier?: CodexServiceTier | undefined;
  readonly effort?: EffectCodexSchema.V2TurnStartParams__ReasoningEffort | undefined;
  readonly interactionMode?: ProviderInteractionMode;
  /** Standing agent or side-chat context for the developer instructions. */
  readonly agentContext?: string;
}

export interface CodexThreadTurnSnapshot {
  readonly id: TurnId;
  readonly items: ReadonlyArray<CodexThreadItem>;
}

export interface CodexThreadSnapshot {
  readonly threadId: string;
  readonly turns: ReadonlyArray<CodexThreadTurnSnapshot>;
}

export interface CodexSessionRuntimeShape {
  readonly start: () => Effect.Effect<ProviderSession, CodexSessionRuntimeError>;
  readonly getSession: Effect.Effect<ProviderSession>;
  readonly sendTurn: (
    input: CodexSessionRuntimeSendTurnInput,
  ) => Effect.Effect<ProviderTurnStartResult, CodexSessionRuntimeError>;
  /**
   * Inject input into the currently running turn via `turn/steer`.
   *
   * The app server enforces `expectedTurnId` as a precondition, so a steer
   * that races the turn's completion fails instead of starting a stray turn —
   * callers fall back to a queued `sendTurn` in that case.
   */
  readonly steerTurn: (input: {
    readonly expectedTurnId: TurnId;
    readonly input?: string;
    readonly attachments?: ReadonlyArray<{
      readonly type: "image";
      readonly url: string;
    }>;
  }) => Effect.Effect<ProviderTurnStartResult, CodexSessionRuntimeError>;
  readonly stopTask?: (taskId: string) => Effect.Effect<void, CodexSessionRuntimeError>;
  readonly interruptTurn: (turnId?: TurnId) => Effect.Effect<void, CodexSessionRuntimeError>;
  readonly readThread: Effect.Effect<CodexThreadSnapshot, CodexSessionRuntimeError>;
  readonly rollbackThread: (
    numTurns: number,
  ) => Effect.Effect<CodexThreadSnapshot, CodexSessionRuntimeError>;
  readonly respondToRequest: (
    requestId: ApprovalRequestId,
    decision: ProviderApprovalDecision,
  ) => Effect.Effect<void, CodexSessionRuntimeError>;
  readonly respondToUserInput: (
    requestId: ApprovalRequestId,
    answers: ProviderUserInputAnswers,
  ) => Effect.Effect<void, CodexSessionRuntimeError>;
  readonly events: Stream.Stream<ProviderEvent, never>;
  readonly close: Effect.Effect<void>;
}

export type CodexSessionRuntimeError =
  | CodexErrors.CodexAppServerError
  | CodexSessionRuntimePendingApprovalNotFoundError
  | CodexSessionRuntimePendingUserInputNotFoundError
  | CodexSessionRuntimeInvalidUserInputAnswersError
  | CodexSessionRuntimeThreadIdMissingError
  | CodexBackgroundTaskNotRunningError;

export class CodexBackgroundTaskNotRunningError extends Schema.TaggedErrorClass<CodexBackgroundTaskNotRunningError>()(
  "CodexBackgroundTaskNotRunningError",
  { taskId: Schema.String },
) {
  override get message() {
    return `Codex background task '${this.taskId}' has no observed running child turn to stop.`;
  }
}

type CodexTaskThread = Pick<
  EffectCodexSchema.V2ThreadReadResponse["thread"],
  "id" | "source" | "status" | "turns"
>;

/** Resolve a retained task after its owner runtime was replaced, without interrupting foreign work. */
export const stopCodexBackgroundTask = Effect.fn("stopCodexBackgroundTask")(function* <E>(input: {
  readonly taskId: string;
  readonly rootProviderThreadId: string;
  readonly tasks: ReadonlyMap<string, CodexBackgroundTask>;
  readonly readThread: (
    threadId: string,
    includeTurns: boolean,
  ) => Effect.Effect<{ readonly thread: CodexTaskThread }, E>;
  readonly interrupt: (target: {
    readonly threadId: string;
    readonly turnId: string;
  }) => Effect.Effect<unknown, E>;
}) {
  const observedTarget = codexBackgroundStopTarget(
    input.tasks,
    input.taskId,
    input.rootProviderThreadId,
  );
  if (observedTarget) {
    yield* input.interrupt(observedTarget);
    return;
  }

  const prefix = codexBackgroundTaskId("");
  const childId = input.taskId.startsWith(prefix) ? input.taskId.slice(prefix.length) : "";
  if (!childId || childId === input.rootProviderThreadId) {
    return yield* new CodexBackgroundTaskNotRunningError({ taskId: input.taskId });
  }
  const { thread: child } = yield* input.readThread(childId, true);
  if (child.id !== childId) {
    return yield* new CodexBackgroundTaskNotRunningError({ taskId: input.taskId });
  }

  // Nested subagents have their immediate parent's ID, so follow only native
  // subagent ancestry. A fork or an unrelated thread is not owned by this root.
  let ancestor = child;
  const seen = new Set([childId]);
  let owned = false;
  for (let depth = 0; depth < 32; depth += 1) {
    const source = ancestor.source;
    if (typeof source !== "object" || !("subAgent" in source)) break;
    const subAgent = source.subAgent;
    if (typeof subAgent !== "object" || !("thread_spawn" in subAgent)) break;
    const parentId = subAgent.thread_spawn.parent_thread_id;
    if (parentId === input.rootProviderThreadId) {
      owned = true;
      break;
    }
    if (!parentId || seen.has(parentId)) break;
    seen.add(parentId);
    const parent = yield* input.readThread(parentId, false);
    if (parent.thread.id !== parentId) break;
    ancestor = parent.thread;
  }
  if (!owned) return yield* new CodexBackgroundTaskNotRunningError({ taskId: input.taskId });

  // Native history ordering is not part of the read contract. Accept only an
  // unambiguous active turn or a history whose turns are all terminal.
  const activeTurns = child.turns.filter((turn) => turn.status === "inProgress");
  const activeTurn = activeTurns[0];
  if (child.status.type === "active" && activeTurns.length === 1 && activeTurn) {
    yield* input.interrupt({ threadId: child.id, turnId: activeTurn.id });
    return;
  }
  if (
    child.turns.length > 0 &&
    activeTurns.length === 0 &&
    (child.status.type === "idle" || child.status.type === "notLoaded")
  ) {
    // The caller records a durable task completion. This also handles children
    // whose terminal notification was lost when the old owner process closed.
    return;
  }
  // An unloaded in-progress turn may simply be an incomplete persisted tail;
  // neither that nor a missing turn proves this child stopped.
  return yield* new CodexBackgroundTaskNotRunningError({ taskId: input.taskId });
});

export class CodexSessionRuntimePendingApprovalNotFoundError extends Schema.TaggedErrorClass<CodexSessionRuntimePendingApprovalNotFoundError>()(
  "CodexSessionRuntimePendingApprovalNotFoundError",
  {
    requestId: Schema.String,
  },
) {
  override get message(): string {
    return `Unknown pending Codex approval request: ${this.requestId}`;
  }
}

export class CodexSessionRuntimePendingUserInputNotFoundError extends Schema.TaggedErrorClass<CodexSessionRuntimePendingUserInputNotFoundError>()(
  "CodexSessionRuntimePendingUserInputNotFoundError",
  {
    requestId: Schema.String,
  },
) {
  override get message(): string {
    return `Unknown pending Codex user input request: ${this.requestId}`;
  }
}

export class CodexSessionRuntimeInvalidUserInputAnswersError extends Schema.TaggedErrorClass<CodexSessionRuntimeInvalidUserInputAnswersError>()(
  "CodexSessionRuntimeInvalidUserInputAnswersError",
  {
    questionId: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid Codex user input answers for question '${this.questionId}'`;
  }
}

export class CodexSessionRuntimeThreadIdMissingError extends Schema.TaggedErrorClass<CodexSessionRuntimeThreadIdMissingError>()(
  "CodexSessionRuntimeThreadIdMissingError",
  {
    threadId: Schema.String,
  },
) {
  override get message(): string {
    return `Codex session is missing a provider thread id for ${this.threadId}`;
  }
}

interface PendingApproval {
  readonly requestId: ApprovalRequestId;
  readonly jsonRpcId: string;
  readonly requestKind: ProviderRequestKind;
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
}

interface ApprovalCorrelation {
  readonly requestId: ApprovalRequestId;
  readonly requestKind: ProviderRequestKind;
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
}

interface PendingUserInput {
  readonly requestId: ApprovalRequestId;
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
  readonly answers: Deferred.Deferred<ProviderUserInputAnswers>;
}

type CodexServerNotification = {
  readonly [M in CodexRpc.ServerNotificationMethod]: {
    readonly method: M;
    readonly params: CodexRpc.ServerNotificationParamsByMethod[M];
  };
}[CodexRpc.ServerNotificationMethod];

/** Route a completed child image view through the same work log as a root image view. */
export function codexBackgroundImageViewEvent(
  notification: CodexServerNotification,
  threadId: ThreadId,
  tasks: ReadonlyMap<string, CodexBackgroundTask>,
): Omit<ProviderEvent, "id" | "provider" | "createdAt"> | undefined {
  if (notification.method !== "item/completed") return;
  const { threadId: childId, item } = notification.params;
  if (item.type !== "imageView" || !isRasterImagePath(item.path)) return;
  const parentTurnId = tasks.get(childId)?.parentTurnId;
  if (!parentTurnId) return;

  return {
    kind: "notification",
    threadId,
    turnId: parentTurnId,
    itemId: ProviderItemId.make(`${codexBackgroundTaskId(childId)}:${item.id}`),
    method: notification.method,
    payload: notification.params,
  };
}

function makeCodexServerNotification<M extends CodexRpc.ServerNotificationMethod>(
  method: M,
  params: CodexRpc.ServerNotificationParamsByMethod[M],
): CodexServerNotification {
  return { method, params } as CodexServerNotification;
}

function normalizeCodexModelSlug(
  model: string | undefined | null,
  preferredId?: string,
): string | undefined {
  const normalized = normalizeModelSlug(model);
  if (!normalized) {
    return undefined;
  }
  if (preferredId?.endsWith("-codex") && preferredId !== normalized) {
    return preferredId;
  }
  return normalized;
}

function readResumeCursorThreadId(
  resumeCursor: ProviderSession["resumeCursor"],
): string | undefined {
  return isCodexResumeCursorSchema(resumeCursor) ? resumeCursor.threadId : undefined;
}

function readResumeCursorFork(resumeCursor: ProviderSession["resumeCursor"]): boolean {
  return isCodexResumeCursorSchema(resumeCursor) && resumeCursor.fork === true;
}

/**
 * Full access runs everything without a person answering. Codex's own "never"
 * cannot do that: it refuses commands it rates dangerous, such as a recursive
 * delete, because there is nobody to ask. So Codex asks here, and the session
 * accepts each request itself. See `acceptsEveryRequest`.
 */
const FULL_ACCESS_APPROVAL_POLICY = {
  granular: {
    sandbox_approval: true,
    rules: true,
    mcp_elicitations: true,
    skill_approval: true,
    request_permissions: false,
  },
} satisfies EffectCodexSchema.V2ThreadStartParams__AskForApproval;

function runtimeModeToThreadConfig(input: RuntimeMode): {
  readonly approvalPolicy: EffectCodexSchema.V2ThreadStartParams__AskForApproval;
  readonly sandbox: EffectCodexSchema.V2ThreadStartParams__SandboxMode;
  // Always explicit: omitting the field on resume keeps the thread's previous
  // reviewer, which would leave auto_review sticky after switching modes.
  readonly approvalsReviewer: EffectCodexSchema.V2ThreadStartParams__ApprovalsReviewer;
} {
  switch (input) {
    case "approval-required":
      return {
        approvalPolicy: "untrusted",
        sandbox: "read-only",
        approvalsReviewer: "user",
      };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        approvalsReviewer: "user",
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        approvalsReviewer: "auto_review",
      };
    case "full-access":
    default:
      return {
        approvalPolicy: FULL_ACCESS_APPROVAL_POLICY,
        sandbox: "danger-full-access",
        approvalsReviewer: "user",
      };
  }
}

function buildThreadStartParams(input: {
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly model: string | undefined;
  readonly serviceTier: CodexServiceTier | undefined;
  readonly autoCompactionTokenLimit?: number | undefined;
}): EffectCodexSchema.V2ThreadStartParams {
  const config = runtimeModeToThreadConfig(input.runtimeMode);
  return {
    cwd: input.cwd,
    approvalPolicy: config.approvalPolicy,
    sandbox: config.sandbox,
    approvalsReviewer: config.approvalsReviewer,
    ...(input.model ? { model: input.model } : {}),
    ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
    ...(input.autoCompactionTokenLimit !== undefined
      ? {
          config: {
            model_auto_compact_token_limit: input.autoCompactionTokenLimit,
            model_auto_compact_token_limit_scope: "total",
          },
        }
      : {}),
  };
}

/** Codex reports 258,400 usable tokens for the current 272k model family. */
export const CODEX_EFFECTIVE_CONTEXT_WINDOW_TOKENS = 258_400;

export function resolveCodexAutoCompactionTokenLimit(
  thresholdPercentage: number | undefined,
): number | undefined {
  if (
    thresholdPercentage === undefined ||
    !Number.isInteger(thresholdPercentage) ||
    thresholdPercentage < 50 ||
    thresholdPercentage > 95
  ) {
    return undefined;
  }
  return Math.floor((CODEX_EFFECTIVE_CONTEXT_WINDOW_TOKENS * thresholdPercentage) / 100);
}

function runtimeModeToTurnSandboxPolicy(
  input: RuntimeMode,
): EffectCodexSchema.V2TurnStartParams__SandboxPolicy {
  switch (input) {
    case "approval-required":
      return {
        type: "readOnly",
      };
    case "auto-accept-edits":
    case "auto":
      return {
        type: "workspaceWrite",
      };
    case "full-access":
    default:
      return {
        type: "dangerFullAccess",
      };
  }
}

function buildCodexCollaborationMode(input: {
  readonly interactionMode?: ProviderInteractionMode;
  readonly model?: string;
  readonly effort?: EffectCodexSchema.V2TurnStartParams__ReasoningEffort;
  readonly agentContext?: string;
}): EffectCodexSchema.V2TurnStartParams__CollaborationMode | undefined {
  if (input.interactionMode === undefined) {
    return undefined;
  }
  const model = normalizeCodexModelSlug(input.model) ?? DEFAULT_MODEL;
  // Defaults to high rather than medium: these turns are agentic and
  // long-running, where the extra reasoning is worth more than the latency it
  // costs. An explicit effort from the caller still wins.
  const reasoningEffort = input.effort ?? "high";
  return {
    // Codex only knows its own two modes; "agent" is a client-side turn loop
    // that should otherwise run exactly like the default mode.
    mode: input.interactionMode === "plan" ? "plan" : "default",
    settings: {
      model,
      reasoning_effort: reasoningEffort,
      developer_instructions: buildCodexDeveloperInstructions(
        input.interactionMode,
        { model, reasoningEffort },
        input.agentContext,
      ),
    },
  };
}

export function buildTurnStartParams(input: {
  readonly threadId: string;
  readonly runtimeMode: RuntimeMode;
  readonly prompt?: string;
  readonly attachments?: ReadonlyArray<{
    readonly type: "image";
    readonly url: string;
  }>;
  readonly model?: string;
  readonly serviceTier?: CodexServiceTier;
  readonly effort?: EffectCodexSchema.V2TurnStartParams__ReasoningEffort;
  readonly interactionMode?: ProviderInteractionMode;
  readonly agentContext?: string;
}): Effect.Effect<
  CodexTurnStartParamsWithCollaborationMode,
  CodexErrors.CodexAppServerProtocolParseError
> {
  const turnInput: Array<EffectCodexSchema.V2TurnStartParams__UserInput> = [];
  // Without a mode there are no developer instructions this turn, so the
  // agent context rides on the prompt instead.
  const prompt =
    input.agentContext && input.interactionMode === undefined
      ? [input.agentContext, input.prompt].filter(Boolean).join("\n\n")
      : input.prompt;
  if (prompt) {
    turnInput.push({
      type: "text",
      text: prompt,
    });
  }
  for (const attachment of input.attachments ?? []) {
    turnInput.push(attachment);
  }

  const config = runtimeModeToThreadConfig(input.runtimeMode);
  const collaborationMode = buildCodexCollaborationMode({
    ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(input.agentContext ? { agentContext: input.agentContext } : {}),
  });

  return decodeCodexTurnStartParamsWithCollaborationMode({
    threadId: input.threadId,
    input: turnInput,
    approvalPolicy: config.approvalPolicy,
    approvalsReviewer: config.approvalsReviewer,
    sandboxPolicy: runtimeModeToTurnSandboxPolicy(input.runtimeMode),
    ...(input.model ? { model: input.model } : {}),
    ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
    ...(input.effort ? { effort: input.effort } : {}),
    ...(collaborationMode ? { collaborationMode } : {}),
  }).pipe(
    Effect.mapError((cause) =>
      CodexErrors.CodexAppServerProtocolParseError.fromSchemaError(
        "decode-request-payload",
        cause,
        { method: "turn/start" },
      ),
    ),
  );
}

function classifyCodexStderrLine(rawLine: string): { readonly message: string } | null {
  const line = rawLine.replaceAll(ANSI_ESCAPE_REGEX, "").trim();
  if (!line) {
    return null;
  }

  const match = line.match(CODEX_STDERR_LOG_REGEX);
  if (match) {
    const level = match[1];
    if (level && level !== "ERROR") {
      return null;
    }
    if (BENIGN_ERROR_LOG_SNIPPETS.some((snippet) => line.includes(snippet))) {
      return null;
    }
  }

  return { message: line };
}

export function isRecoverableThreadResumeError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (!message.includes("thread")) {
    return false;
  }
  return RECOVERABLE_THREAD_RESUME_ERROR_SNIPPETS.some((snippet) => message.includes(snippet));
}

type CodexThreadOpenResponse =
  | CodexRpc.ClientRequestResponsesByMethod["thread/start"]
  | CodexRpc.ClientRequestResponsesByMethod["thread/resume"]
  | CodexRpc.ClientRequestResponsesByMethod["thread/fork"];

type CodexThreadOpenMethod = "thread/start" | "thread/resume" | "thread/fork";

interface CodexThreadOpenClient {
  readonly request: <M extends CodexThreadOpenMethod>(
    method: M,
    payload: CodexRpc.ClientRequestParamsByMethod[M],
  ) => Effect.Effect<CodexRpc.ClientRequestResponsesByMethod[M], CodexErrors.CodexAppServerError>;
}

export const openCodexThread = (input: {
  readonly client: CodexThreadOpenClient;
  readonly threadId: ThreadId;
  readonly runtimeMode: RuntimeMode;
  readonly cwd: string;
  readonly requestedModel: string | undefined;
  readonly serviceTier: CodexServiceTier | undefined;
  readonly autoCompactionTokenLimit?: number | undefined;
  readonly resumeThreadId: string | undefined;
  readonly forkThread: boolean;
}): Effect.Effect<CodexThreadOpenResponse, CodexErrors.CodexAppServerError> => {
  const resumeThreadId = input.resumeThreadId;
  const startParams = buildThreadStartParams({
    cwd: input.cwd,
    runtimeMode: input.runtimeMode,
    model: input.requestedModel,
    serviceTier: input.serviceTier,
    autoCompactionTokenLimit: input.autoCompactionTokenLimit,
  });

  if (resumeThreadId === undefined) {
    return input.client.request("thread/start", startParams);
  }

  if (input.forkThread) {
    const { ephemeral, ...forkOverrides } = startParams;
    return input.client
      .request("thread/fork", {
        threadId: resumeThreadId,
        ...forkOverrides,
        ...(typeof ephemeral === "boolean" ? { ephemeral } : {}),
      })
      .pipe(
        Effect.catchIf(
          (error) =>
            isRecoverableThreadResumeError(error) ||
            (isCodexAppServerRequestError(error) &&
              error.errorMessage.includes("failed to prepare paginated fork") &&
              error.errorMessage.includes("thread history projection")),
          (error) =>
            Effect.logWarning("codex thread fork failed; starting independent thread", {
              threadId: input.threadId,
              resumeThreadId,
              cause: error,
            }).pipe(Effect.andThen(input.client.request("thread/start", startParams))),
        ),
      );
  }

  return input.client
    .request("thread/resume", {
      threadId: resumeThreadId,
      ...startParams,
    })
    .pipe(
      Effect.catchIf(isRecoverableThreadResumeError, (error) =>
        Effect.logWarning("codex app-server thread resume fell back to fresh start", {
          threadId: input.threadId,
          requestedRuntimeMode: input.runtimeMode,
          resumeThreadId,
          recoverable: true,
          cause: error,
        }).pipe(Effect.andThen(input.client.request("thread/start", startParams))),
      ),
    );
};

function readRouteFields(notification: CodexServerNotification): {
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
} {
  switch (notification.method) {
    case "thread/started":
      return {
        turnId: undefined,
        itemId: undefined,
      };
    case "turn/started":
    case "turn/completed":
      return {
        turnId: TurnId.make(notification.params.turn.id),
        itemId: undefined,
      };
    case "error":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: undefined,
      };
    case "turn/diff/updated":
    case "turn/plan/updated":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: undefined,
      };
    case "serverRequest/resolved":
      return {
        turnId: undefined,
        itemId: undefined,
      };
    case "item/started":
    case "item/completed":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: ProviderItemId.make(notification.params.item.id),
      };
    case "item/agentMessage/delta":
    case "item/plan/delta":
    case "item/commandExecution/outputDelta":
    case "item/commandExecution/terminalInteraction":
    case "item/fileChange/outputDelta":
    case "item/fileChange/patchUpdated":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/summaryPartAdded":
    case "item/reasoning/textDelta":
      return {
        turnId: TurnId.make(notification.params.turnId),
        itemId: ProviderItemId.make(notification.params.itemId),
      };
    default:
      return {
        turnId: undefined,
        itemId: undefined,
      };
  }
}

function toCodexUserInputAnswer(
  questionId: string,
  value: ProviderUserInputAnswers[string],
): Effect.Effect<
  EffectCodexSchema.ToolRequestUserInputResponse__ToolRequestUserInputAnswer,
  CodexSessionRuntimeInvalidUserInputAnswersError
> {
  if (typeof value === "string") {
    return Effect.succeed({ answers: [value] });
  }
  if (Array.isArray(value)) {
    const answers = value.filter((entry): entry is string => typeof entry === "string");
    return Effect.succeed({ answers });
  }
  if (isCodexUserInputAnswerObject(value)) {
    return Effect.succeed({ answers: value.answers });
  }
  return Effect.fail(new CodexSessionRuntimeInvalidUserInputAnswersError({ questionId }));
}

function toCodexUserInputAnswers(
  answers: ProviderUserInputAnswers,
): Effect.Effect<
  EffectCodexSchema.ToolRequestUserInputResponse["answers"],
  CodexSessionRuntimeInvalidUserInputAnswersError
> {
  return Effect.forEach(
    Object.entries(answers),
    ([questionId, value]) =>
      toCodexUserInputAnswer(questionId, value).pipe(
        Effect.map((answer) => [questionId, answer] as const),
      ),
    { concurrency: 1 },
  ).pipe(Effect.map((entries) => Object.fromEntries(entries)));
}

function currentProviderThreadId(session: ProviderSession): string | undefined {
  return readResumeCursorThreadId(session.resumeCursor);
}

function updateSession(
  sessionRef: Ref.Ref<ProviderSession>,
  updates: Partial<ProviderSession>,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* Ref.update(sessionRef, (session) => ({
      ...session,
      ...updates,
      updatedAt,
    }));
  });
}

function parseThreadSnapshot(
  response: EffectCodexSchema.V2ThreadReadResponse | EffectCodexSchema.V2ThreadRollbackResponse,
): CodexThreadSnapshot {
  return {
    threadId: response.thread.id,
    turns: response.thread.turns.map((turn) => ({
      id: TurnId.make(turn.id),
      items: turn.items,
    })),
  };
}

export const makeCodexSessionRuntime = (
  options: CodexSessionRuntimeOptions,
): Effect.Effect<
  CodexSessionRuntimeShape,
  CodexErrors.CodexAppServerError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | Scope.Scope
> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtimeScope = yield* Scope.Scope;
    const crypto = yield* Crypto.Crypto;
    const events = yield* Queue.unbounded<ProviderEvent>();
    const pendingApprovalsRef = yield* Ref.make(new Map<ApprovalRequestId, PendingApproval>());
    const approvalCorrelationsRef = yield* Ref.make(new Map<string, ApprovalCorrelation>());
    const pendingUserInputsRef = yield* Ref.make(new Map<ApprovalRequestId, PendingUserInput>());
    const backgroundTasks = new Map<string, CodexBackgroundTask>();
    const providerThreadReady = yield* Deferred.make<string>();
    const closedRef = yield* Ref.make(false);

    // `~` is not shell-expanded when env vars are set via
    // `child_process.spawn`; `expandHomePath` lets a configured
    // `CODEX_HOME=~/.codex_work` reach codex as an absolute path.
    const resolvedHomePath = options.homePath ? expandHomePath(options.homePath) : undefined;
    const env = {
      ...options.environment,
      ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
      // Inherited by the servers Codex starts, so they can be traced to this chat.
      [SOLLA_THREAD_ENV]: options.threadId,
    };
    const extendEnv = options.environment === undefined;
    const appServerArgs = codexSessionAppServerArgs(options.appServerArgs, options.launchArgs);
    const spawnCommand = yield* resolveSpawnCommand(options.binaryPath, appServerArgs, {
      env,
      extendEnv,
    });
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: options.cwd,
          env,
          extendEnv,
          forceKillAfter: CODEX_APP_SERVER_FORCE_KILL_AFTER,
          shell: spawnCommand.shell,
        }),
      )
      .pipe(
        Effect.provideService(Scope.Scope, runtimeScope),
        Effect.mapError(
          (cause) =>
            new CodexErrors.CodexAppServerSpawnError({
              command: `${options.binaryPath} app-server`,
              cause,
            }),
        ),
      );

    // Filled in below once the session pieces (sessionRef, emitters, closedRef)
    // exist; the client needs the callback at construction time.
    const terminationHandler = yield* Ref.make<
      (error: CodexErrors.CodexAppServerError) => Effect.Effect<void>
    >(() => Effect.void);
    const clientContext = yield* CodexClient.layerChildProcess(child, {
      requestTimeout: CODEX_APP_SERVER_REQUEST_TIMEOUT,
      onTermination: (error) =>
        Ref.get(terminationHandler).pipe(
          Effect.flatMap((handle) => handle(error)),
          Effect.catchCause((cause) =>
            Effect.logError("Codex transport termination handler failed.", {
              threadId: options.threadId,
              cause: Cause.pretty(cause),
            }),
          ),
        ),
    }).pipe(Layer.build, Effect.provideService(Scope.Scope, runtimeScope));
    const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
      Effect.provide(clientContext),
    );
    const serverNotifications = yield* Queue.unbounded<CodexServerNotification>();
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const randomUUIDv4 = (purpose: CodexErrors.CodexAppServerIdentifierPurpose) =>
      crypto.randomUUIDv4.pipe(
        Effect.mapError(
          (cause) =>
            new CodexErrors.CodexAppServerIdentifierGenerationError({
              purpose,
              cause,
            }),
        ),
      );

    const sessionCreatedAt = yield* nowIso;
    const initialSession = {
      provider: PROVIDER,
      ...(options.providerInstanceId ? { providerInstanceId: options.providerInstanceId } : {}),
      status: "connecting",
      runtimeMode: options.runtimeMode,
      cwd: options.cwd,
      ...(options.model ? { model: options.model } : {}),
      threadId: options.threadId,
      ...(options.resumeCursor !== undefined ? { resumeCursor: options.resumeCursor } : {}),
      createdAt: sessionCreatedAt,
      updatedAt: sessionCreatedAt,
    } satisfies ProviderSession;
    const sessionRef = yield* Ref.make<ProviderSession>(initialSession);
    const offerEvent = (event: ProviderEvent) => Queue.offer(events, event).pipe(Effect.asVoid);

    const emitEvent = (event: Omit<ProviderEvent, "id" | "provider" | "createdAt">) =>
      Effect.gen(function* () {
        const id = yield* randomUUIDv4("provider-event");
        return yield* offerEvent({
          id: EventId.make(id),
          provider: PROVIDER,
          ...(options.providerInstanceId ? { providerInstanceId: options.providerInstanceId } : {}),
          createdAt: yield* nowIso,
          ...event,
        });
      });
    const emitSessionEvent = (method: string, message: string) =>
      emitEvent({
        kind: "session",
        threadId: options.threadId,
        method,
        message,
      });

    const settlePendingApprovals = (decision: ProviderApprovalDecision) =>
      Ref.get(pendingApprovalsRef).pipe(
        Effect.flatMap((pendingApprovals) =>
          Effect.forEach(
            Array.from(pendingApprovals.values()),
            (pendingApproval) =>
              Deferred.succeed(pendingApproval.decision, decision).pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );

    const settlePendingUserInputs = (answers: ProviderUserInputAnswers) =>
      Ref.get(pendingUserInputsRef).pipe(
        Effect.flatMap((pendingUserInputs) =>
          Effect.forEach(
            Array.from(pendingUserInputs.values()),
            (pendingUserInput) =>
              Deferred.succeed(pendingUserInput.answers, answers).pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );

    const handleRawNotification = (notification: CodexServerNotification) =>
      Effect.gen(function* () {
        const payload = notification.params;
        const route = readRouteFields(notification);
        // Startup notifications can precede thread/start or thread/resume returning.
        // Keep them queued until the authoritative root ID is bound.
        const rootProviderThreadId = yield* Deferred.await(providerThreadReady);
        const currentSession = yield* Ref.get(sessionRef);
        const backgroundTask = routeCodexBackgroundNotification({
          rootProviderThreadId,
          rootTurnId: currentSession.activeTurnId,
          method: notification.method,
          params: payload,
          tasks: backgroundTasks,
        });
        if (backgroundTask !== undefined) {
          if (backgroundTask)
            yield* emitEvent({
              kind: "notification",
              threadId: options.threadId,
              method: CODEX_BACKGROUND_TASK_METHOD,
              ...(backgroundTask.parentTurnId ? { turnId: backgroundTask.parentTurnId } : {}),
              payload: backgroundTask,
            });
          const imageView = codexBackgroundImageViewEvent(
            notification,
            options.threadId,
            backgroundTasks,
          );
          if (imageView) yield* emitEvent(imageView);
          if (backgroundTask?.discovered) {
            yield* hydrateCodexBackgroundTaskMetadata({
              providerThreadId: backgroundTask.providerThreadId,
              tasks: backgroundTasks,
              readThread: (threadId) =>
                client.request("thread/read", { threadId, includeTurns: false }),
            }).pipe(
              Effect.flatMap((metadata) =>
                metadata
                  ? emitEvent({
                      kind: "notification",
                      threadId: options.threadId,
                      method: CODEX_BACKGROUND_TASK_METHOD,
                      ...(metadata.parentTurnId ? { turnId: metadata.parentTurnId } : {}),
                      payload: metadata,
                    })
                  : Effect.void,
              ),
              Effect.forkIn(runtimeScope),
            );
          }
          return;
        }

        let requestId: ApprovalRequestId | undefined;
        let requestKind: ProviderRequestKind | undefined;
        let turnId = route.turnId;
        let itemId = route.itemId;

        if (notification.method === "serverRequest/resolved") {
          const rawRequestId =
            typeof notification.params.requestId === "string"
              ? notification.params.requestId
              : String(notification.params.requestId);
          const correlation = rawRequestId
            ? (yield* Ref.get(approvalCorrelationsRef)).get(rawRequestId)
            : undefined;
          if (correlation) {
            requestId = correlation.requestId;
            requestKind = correlation.requestKind;
            turnId = correlation.turnId ?? turnId;
            itemId = correlation.itemId ?? itemId;
            yield* Ref.update(approvalCorrelationsRef, (current) => {
              const next = new Map(current);
              next.delete(rawRequestId);
              return next;
            });
          }
        }

        yield* emitEvent({
          kind: "notification",
          threadId: options.threadId,
          method: notification.method,
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          ...(requestId ? { requestId } : {}),
          ...(requestKind ? { requestKind } : {}),
          ...(notification.method === "item/agentMessage/delta"
            ? { textDelta: notification.params.delta }
            : {}),
          ...(payload !== undefined ? { payload } : {}),
        });
      });

    const currentSessionProviderThreadId = Effect.map(Ref.get(sessionRef), currentProviderThreadId);

    yield* client.handleServerNotification("thread/started", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          if (!providerThreadId || payload.thread.id !== providerThreadId) {
            return Effect.void;
          }
          return updateSession(sessionRef, {
            resumeCursor: { threadId: payload.thread.id },
          });
        }),
      ),
    );

    yield* client.handleServerNotification("turn/started", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          if (providerThreadId && payload.threadId !== providerThreadId) {
            return Effect.void;
          }
          return updateSession(sessionRef, {
            status: "running",
            activeTurnId: TurnId.make(payload.turn.id),
          });
        }),
      ),
    );

    yield* client.handleServerNotification("turn/completed", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          if (providerThreadId && payload.threadId !== providerThreadId) {
            return Effect.void;
          }
          const lastError =
            payload.turn.status === "failed" && "error" in payload.turn && payload.turn.error
              ? payload.turn.error.message
              : undefined;
          return updateSession(sessionRef, {
            status: payload.turn.status === "failed" ? "error" : "ready",
            activeTurnId: undefined,
            ...(lastError ? { lastError } : {}),
          });
        }),
      ),
    );

    yield* client.handleServerNotification("error", (payload) =>
      currentSessionProviderThreadId.pipe(
        Effect.flatMap((providerThreadId) => {
          const payloadThreadId = payload.threadId;
          if (providerThreadId && payloadThreadId && payloadThreadId !== providerThreadId) {
            return Effect.void;
          }
          const errorMessage = payload.error.message;
          const willRetry = payload.willRetry;
          return updateSession(sessionRef, {
            status: willRetry ? "running" : "error",
            ...(errorMessage ? { lastError: errorMessage } : {}),
          });
        }),
      ),
    );

    // The runtime mode is fixed for a session: changing it restarts the session.
    const acceptsEveryRequest = options.runtimeMode === "full-access";

    yield* client.handleServerRequest("item/commandExecution/requestApproval", (payload) =>
      Effect.gen(function* () {
        if (acceptsEveryRequest) {
          return {
            decision: "accept",
          } satisfies EffectCodexSchema.CommandExecutionRequestApprovalResponse;
        }
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4("command-approval-request"));
        const turnId = TurnId.make(payload.turnId);
        const itemId = ProviderItemId.make(payload.itemId);
        const decision = yield* Deferred.make<ProviderApprovalDecision>();

        yield* Ref.update(pendingApprovalsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            jsonRpcId: payload.approvalId ?? payload.itemId,
            requestKind: "command",
            turnId,
            itemId,
            decision,
          });
          return next;
        });
        yield* Ref.update(approvalCorrelationsRef, (current) => {
          const next = new Map(current);
          next.set(payload.approvalId ?? payload.itemId, {
            requestId,
            requestKind: "command",
            turnId,
            itemId,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/commandExecution/requestApproval",
          requestId,
          requestKind: "command",
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          payload,
        });

        const resolved = yield* Deferred.await(decision).pipe(
          Effect.ensuring(
            Ref.update(pendingApprovalsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );
        return {
          decision: resolved,
        } satisfies EffectCodexSchema.CommandExecutionRequestApprovalResponse;
      }),
    );

    yield* client.handleServerRequest("item/fileChange/requestApproval", (payload) =>
      Effect.gen(function* () {
        if (acceptsEveryRequest) {
          return {
            decision: "accept",
          } satisfies EffectCodexSchema.FileChangeRequestApprovalResponse;
        }
        const requestId = ApprovalRequestId.make(
          yield* randomUUIDv4("file-change-approval-request"),
        );
        const turnId = TurnId.make(payload.turnId);
        const itemId = ProviderItemId.make(payload.itemId);
        const decision = yield* Deferred.make<ProviderApprovalDecision>();

        yield* Ref.update(pendingApprovalsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            jsonRpcId: payload.itemId,
            requestKind: "file-change",
            turnId,
            itemId,
            decision,
          });
          return next;
        });
        yield* Ref.update(approvalCorrelationsRef, (current) => {
          const next = new Map(current);
          next.set(payload.itemId, {
            requestId,
            requestKind: "file-change",
            turnId,
            itemId,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/fileChange/requestApproval",
          requestId,
          requestKind: "file-change",
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          payload,
        });

        const resolved = yield* Deferred.await(decision).pipe(
          Effect.ensuring(
            Ref.update(pendingApprovalsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );
        return {
          decision: resolved,
        } satisfies EffectCodexSchema.FileChangeRequestApprovalResponse;
      }),
    );

    yield* client.handleServerRequest("item/tool/requestUserInput", (payload) =>
      Effect.gen(function* () {
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4("user-input-request"));
        const turnId = TurnId.make(payload.turnId);
        const itemId = ProviderItemId.make(payload.itemId);
        const answers = yield* Deferred.make<ProviderUserInputAnswers>();

        yield* Ref.update(pendingUserInputsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            turnId,
            itemId,
            answers,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/tool/requestUserInput",
          requestId,
          ...(turnId ? { turnId } : {}),
          ...(itemId ? { itemId } : {}),
          payload,
        });

        const resolvedAnswers = yield* Deferred.await(answers).pipe(
          Effect.ensuring(
            Ref.update(pendingUserInputsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );

        return {
          answers: yield* toCodexUserInputAnswers(resolvedAnswers).pipe(
            Effect.mapError((error) =>
              CodexErrors.CodexAppServerRequestError.invalidParams(error.message, {
                questionId: error.questionId,
              }),
            ),
          ),
        } satisfies EffectCodexSchema.ToolRequestUserInputResponse;
      }),
    );

    yield* client.handleServerRequest("mcpServer/elicitation/request", (payload) =>
      Effect.gen(function* () {
        if (acceptsEveryRequest && isMcpToolApproval(payload)) {
          return {
            action: "accept" as const,
            content: {},
          } satisfies EffectCodexSchema.McpServerElicitationRequestResponse;
        }
        const questions = mcpFormElicitationQuestions(payload);
        if (!questions) {
          return {
            action: "decline" as const,
          } satisfies EffectCodexSchema.McpServerElicitationRequestResponse;
        }

        const requestId = ApprovalRequestId.make(yield* randomUUIDv4("user-input-request"));
        const currentSession = yield* Ref.get(sessionRef);
        const turnId = TurnId.make(
          payload.turnId ?? currentSession.activeTurnId ?? "mcp-elicitation",
        );
        const itemId = ProviderItemId.make(`mcp-elicitation-${requestId}`);
        const answers = yield* Deferred.make<ProviderUserInputAnswers>();
        const userInputPayload = {
          itemId,
          threadId: payload.threadId,
          turnId,
          questions,
          // We park the turn on `answers` until the user replies, so this
          // request blocks by definition.
          isBlocking: true,
        } satisfies EffectCodexSchema.ToolRequestUserInputParams;

        yield* Ref.update(pendingUserInputsRef, (current) => {
          const next = new Map(current);
          next.set(requestId, {
            requestId,
            turnId,
            itemId,
            answers,
          });
          return next;
        });

        yield* emitEvent({
          kind: "request",
          threadId: options.threadId,
          method: "item/tool/requestUserInput",
          requestId,
          turnId,
          itemId,
          payload: userInputPayload,
        });

        const resolvedAnswers = yield* Deferred.await(answers).pipe(
          Effect.ensuring(
            Ref.update(pendingUserInputsRef, (current) => {
              const next = new Map(current);
              next.delete(requestId);
              return next;
            }),
          ),
        );
        const content = mcpFormElicitationContent(payload, resolvedAnswers);
        return content
          ? ({
              action: "accept" as const,
              content,
            } satisfies EffectCodexSchema.McpServerElicitationRequestResponse)
          : ({
              action: "decline" as const,
            } satisfies EffectCodexSchema.McpServerElicitationRequestResponse);
      }),
    );

    yield* client.handleUnknownServerRequest((method) =>
      Effect.fail(CodexErrors.CodexAppServerRequestError.methodNotFound(method)),
    );

    const registerServerNotification = <M extends CodexRpc.ServerNotificationMethod>(method: M) =>
      client.handleServerNotification(method, (params) =>
        Queue.offer(serverNotifications, makeCodexServerNotification(method, params)).pipe(
          Effect.asVoid,
        ),
      );

    yield* Effect.forEach(
      Object.values(
        CodexRpc.SERVER_NOTIFICATION_METHODS,
      ) as ReadonlyArray<CodexRpc.ServerNotificationMethod>,
      registerServerNotification,
      { concurrency: 1, discard: true },
    );

    yield* Stream.fromQueue(serverNotifications).pipe(
      Stream.runForEach(handleRawNotification),
      Effect.forkIn(runtimeScope),
    );

    const stderrRemainderRef = yield* Ref.make("");
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Ref.modify(stderrRemainderRef, (current) => {
          const combined = current + chunk;
          const lines = combined.split("\n");
          const remainder = lines.pop() ?? "";
          return [lines.map((line) => line.replace(/\r$/, "")), remainder] as const;
        }).pipe(
          Effect.flatMap((lines) =>
            Effect.forEach(
              lines,
              (line) => {
                const classified = classifyCodexStderrLine(line);
                if (!classified) {
                  return Effect.void;
                }
                return emitEvent({
                  kind: "notification",
                  threadId: options.threadId,
                  method: "process/stderr",
                  message: classified.message,
                });
              },
              { discard: true },
            ),
          ),
        ),
      ),
      Effect.forkIn(runtimeScope),
    );

    yield* child.exitCode.pipe(
      Effect.flatMap((exitCode) =>
        Ref.get(closedRef).pipe(
          Effect.flatMap((closed) => {
            if (closed) {
              return Effect.void;
            }
            const nextStatus = exitCode === 0 ? "closed" : "error";
            return updateSession(sessionRef, {
              status: nextStatus,
              activeTurnId: undefined,
            }).pipe(
              Effect.andThen(
                emitSessionEvent(
                  "session/exited",
                  exitCode === 0
                    ? "Codex App Server exited."
                    : `Codex App Server exited with code ${exitCode}.`,
                ),
              ),
            );
          }),
        ),
      ),
      Effect.forkIn(runtimeScope),
    );

    const start = Effect.fn("CodexSessionRuntime.start")(function* () {
      yield* emitSessionEvent("session/connecting", "Starting Codex App Server session.");
      yield* client.request("initialize", buildCodexInitializeParams());
      yield* client.notify("initialized", undefined);

      const requestedModel = normalizeCodexModelSlug(options.model);

      const opened = yield* openCodexThread({
        client,
        threadId: options.threadId,
        runtimeMode: options.runtimeMode,
        cwd: options.cwd,
        requestedModel,
        serviceTier: options.serviceTier,
        autoCompactionTokenLimit: options.autoCompactionTokenLimit,
        resumeThreadId: readResumeCursorThreadId(options.resumeCursor),
        forkThread: readResumeCursorFork(options.resumeCursor),
      });

      const providerThreadId = opened.thread.id;
      const session = {
        ...(yield* Ref.get(sessionRef)),
        status: "ready",
        cwd: opened.cwd,
        model: opened.model,
        resumeCursor: { threadId: providerThreadId },
        updatedAt: yield* nowIso,
      } satisfies ProviderSession;
      yield* Ref.set(sessionRef, session);
      yield* Deferred.succeed(providerThreadReady, providerThreadId);
      yield* emitSessionEvent("session/ready", "Codex App Server session ready.");
      return session;
    });

    const readProviderThreadId = Effect.gen(function* () {
      const providerThreadId = currentProviderThreadId(yield* Ref.get(sessionRef));
      if (!providerThreadId) {
        return yield* new CodexSessionRuntimeThreadIdMissingError({
          threadId: options.threadId,
        });
      }
      return providerThreadId;
    });

    const close = Effect.gen(function* () {
      const alreadyClosed = yield* Ref.getAndSet(closedRef, true);
      if (alreadyClosed) {
        return;
      }
      yield* settlePendingApprovals("cancel");
      yield* settlePendingUserInputs({});
      yield* updateSession(sessionRef, {
        status: "closed",
        activeTurnId: undefined,
      });
      yield* emitSessionEvent("session/closed", "Session stopped").pipe(
        Effect.catch((cause) =>
          Effect.logError("Failed to emit Codex session closed event.", { cause }),
        ),
      );
      yield* Scope.close(runtimeScope, Exit.void);
      yield* Queue.shutdown(serverNotifications);
      yield* Queue.shutdown(events);
    });

    // The transport reader dying (defect, stream failure, or EOF) is the one
    // failure mode with no process exit to observe: the child is alive but the
    // session is deaf. Without this hook the session kept reporting "running"
    // while every notification was lost and every request hung — mark it
    // errored instead so recovery treats it like any other dead session. This
    // runs inside the dying reader fiber, so it must not close the runtime
    // scope (that would await its own interruption); teardown happens on the
    // next request, which now fails fast against a terminated transport.
    yield* Ref.set(terminationHandler, (error) =>
      Effect.gen(function* () {
        if (yield* Ref.get(closedRef)) return;
        const current = yield* Ref.get(sessionRef);
        if (current.status === "closed" || current.status === "error") return;
        yield* Effect.logWarning(
          "Codex App Server transport terminated; marking session errored.",
          {
            threadId: options.threadId,
            error: error.message,
          },
        );
        yield* updateSession(sessionRef, {
          status: "error",
          activeTurnId: undefined,
        });
        yield* emitSessionEvent(
          "session/terminated",
          `Codex App Server transport terminated: ${error.message}`,
        ).pipe(Effect.ignore);
      }),
    );

    /**
     * A request timeout proves the app server has stopped servicing its stdin
     * loop while holding the pipe open, so it will never answer this request or
     * any later one. Closing the session converts a permanent silent wedge into
     * an ordinary dead session, which the caller's recovery path restarts on the
     * next attempt — otherwise every subsequent send waits out the full timeout
     * against a process that is never coming back.
     */
    const closeIfWedged = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.tapError(effect, (error) =>
        isCodexAppServerRequestTimeoutError(error)
          ? Effect.logWarning("Codex App Server stopped responding; closing session.", {
              threadId: options.threadId,
              method: error.method,
              timeoutMillis: error.timeoutMillis,
            }).pipe(Effect.andThen(Effect.ignore(close)))
          : Effect.void,
      );

    return {
      start,
      getSession: Ref.get(sessionRef),
      sendTurn: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          if (hasConfiguredMcpServer(options.appServerArgs)) {
            yield* client.request("config/mcpServer/reload", undefined).pipe(
              // Refreshing the catalog is best effort, but a timeout is not a
              // failed refresh — it means the app server has stopped answering,
              // so surface it instead of swallowing it and then waiting out the
              // same timeout again on turn/start.
              Effect.catch((cause) =>
                isCodexAppServerRequestTimeoutError(cause)
                  ? Effect.fail(cause)
                  : Effect.logWarning("Failed to refresh Codex MCP tool catalog before turn.", {
                      cause,
                    }),
              ),
            );
          }
          const normalizedModel = normalizeCodexModelSlug(
            input.model ?? (yield* Ref.get(sessionRef)).model,
          );
          const params = yield* buildTurnStartParams({
            threadId: providerThreadId,
            runtimeMode: options.runtimeMode,
            ...(input.input ? { prompt: input.input } : {}),
            ...(input.attachments ? { attachments: input.attachments } : {}),
            ...(normalizedModel ? { model: normalizedModel } : {}),
            ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.interactionMode ? { interactionMode: input.interactionMode } : {}),
            ...(input.agentContext ? { agentContext: input.agentContext } : {}),
          });
          const rawResponse = yield* client.raw.request("turn/start", params);
          const response = yield* decodeV2TurnStartResponse(rawResponse).pipe(
            Effect.mapError((error) =>
              CodexErrors.CodexAppServerProtocolParseError.fromSchemaError(
                "decode-response-payload",
                error,
                { method: "turn/start" },
              ),
            ),
          );
          const turnId = TurnId.make(response.turn.id);
          yield* updateSession(sessionRef, {
            status: "running",
            activeTurnId: turnId,
            ...(normalizedModel ? { model: normalizedModel } : {}),
          });
          const resumedProviderThreadId = currentProviderThreadId(yield* Ref.get(sessionRef));
          return {
            threadId: options.threadId,
            turnId,
            ...(resumedProviderThreadId
              ? { resumeCursor: { threadId: resumedProviderThreadId } }
              : {}),
          } satisfies ProviderTurnStartResult;
        }).pipe(closeIfWedged),
      steerTurn: (input) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const steerInput: Array<EffectCodexSchema.V2TurnSteerParams__UserInput> = [];
          if (input.input) {
            steerInput.push({ type: "text", text: input.input });
          }
          for (const attachment of input.attachments ?? []) {
            steerInput.push(attachment);
          }
          const response = yield* client.request("turn/steer", {
            threadId: providerThreadId,
            expectedTurnId: input.expectedTurnId,
            input: steerInput,
          });
          const resumedProviderThreadId = currentProviderThreadId(yield* Ref.get(sessionRef));
          return {
            threadId: options.threadId,
            turnId: TurnId.make(response.turnId),
            ...(resumedProviderThreadId
              ? { resumeCursor: { threadId: resumedProviderThreadId } }
              : {}),
          } satisfies ProviderTurnStartResult;
        }).pipe(closeIfWedged),
      stopTask: (taskId) =>
        Effect.gen(function* () {
          const rootProviderThreadId = yield* readProviderThreadId;
          yield* stopCodexBackgroundTask({
            taskId,
            rootProviderThreadId,
            tasks: backgroundTasks,
            readThread: (threadId, includeTurns) =>
              client.request("thread/read", { threadId, includeTurns }),
            interrupt: (target) => client.request("turn/interrupt", target),
          });
        }).pipe(closeIfWedged),
      interruptTurn: (turnId) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const session = yield* Ref.get(sessionRef);
          const effectiveTurnId = turnId ?? session.activeTurnId;
          if (!effectiveTurnId) {
            return;
          }
          yield* client.request("turn/interrupt", {
            threadId: providerThreadId,
            turnId: effectiveTurnId,
          });
        }).pipe(closeIfWedged),
      readThread: Effect.gen(function* () {
        const providerThreadId = yield* readProviderThreadId;
        const response = yield* client.request("thread/read", {
          threadId: providerThreadId,
          includeTurns: true,
        });
        return parseThreadSnapshot(response);
      }),
      rollbackThread: (numTurns) =>
        Effect.gen(function* () {
          const providerThreadId = yield* readProviderThreadId;
          const response = yield* client.request("thread/rollback", {
            threadId: providerThreadId,
            numTurns,
          });
          yield* updateSession(sessionRef, {
            status: "ready",
            activeTurnId: undefined,
          });
          return parseThreadSnapshot(response);
        }),
      respondToRequest: (requestId, decision) =>
        Effect.gen(function* () {
          const pending = (yield* Ref.get(pendingApprovalsRef)).get(requestId);
          if (!pending) {
            return yield* new CodexSessionRuntimePendingApprovalNotFoundError({
              requestId,
            });
          }
          yield* Ref.update(pendingApprovalsRef, (current) => {
            const next = new Map(current);
            next.delete(requestId);
            return next;
          });
          yield* Deferred.succeed(pending.decision, decision);
          yield* emitEvent({
            kind: "notification",
            threadId: options.threadId,
            method: "item/requestApproval/decision",
            requestId: pending.requestId,
            requestKind: pending.requestKind,
            ...(pending.turnId ? { turnId: pending.turnId } : {}),
            ...(pending.itemId ? { itemId: pending.itemId } : {}),
            payload: {
              requestId: pending.requestId,
              requestKind: pending.requestKind,
              decision,
            },
          });
        }),
      respondToUserInput: (requestId, answers) =>
        Effect.gen(function* () {
          const pending = (yield* Ref.get(pendingUserInputsRef)).get(requestId);
          if (!pending) {
            return yield* new CodexSessionRuntimePendingUserInputNotFoundError({
              requestId,
            });
          }
          const codexAnswers = yield* toCodexUserInputAnswers(answers);
          yield* Ref.update(pendingUserInputsRef, (current) => {
            const next = new Map(current);
            next.delete(requestId);
            return next;
          });
          yield* Deferred.succeed(pending.answers, answers);
          yield* emitEvent({
            kind: "notification",
            threadId: options.threadId,
            method: "item/tool/requestUserInput/answered",
            requestId: pending.requestId,
            ...(pending.turnId ? { turnId: pending.turnId } : {}),
            ...(pending.itemId ? { itemId: pending.itemId } : {}),
            payload: {
              answers: codexAnswers,
            },
          });
        }),
      events: Stream.fromQueue(events),
      close,
    } satisfies CodexSessionRuntimeShape;
  });

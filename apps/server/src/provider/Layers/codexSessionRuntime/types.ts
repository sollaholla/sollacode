import {
  type ApprovalRequestId,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  type ProviderEvent,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderItemId,
  type ProviderRequestKind,
  type ProviderSession,
  type ProviderTurnStartResult,
  type ProviderUserInputAnswers,
  type RuntimeMode,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import type * as Deferred from "effect/Deferred";
import type * as Effect from "effect/Effect";
import type * as Queue from "effect/Queue";
import type * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type { ChildProcessSpawner } from "effect/unstable/process";
import type * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexRpc from "effect-codex-app-server/rpc";
import * as EffectCodexSchema from "effect-codex-app-server/schema";

import type { CodexBackgroundTask } from "../CodexSubagentRouting.ts";

export const PROVIDER = ProviderDriverKind.make("codex");

/** Codex reports 258,400 usable tokens for the current 272k model family. */
export const CODEX_EFFECTIVE_CONTEXT_WINDOW_TOKENS = 258_400;

export const decodeV2TurnStartResponse = Schema.decodeUnknownEffect(
  EffectCodexSchema.V2TurnStartResponse,
);

export const CodexResumeCursorSchema = Schema.Struct({
  threadId: Schema.String,
  fork: Schema.optional(Schema.Boolean),
});

export const CodexUserInputAnswerObject = Schema.Struct({
  answers: Schema.Array(Schema.String),
});

export const isCodexResumeCursorSchema = Schema.is(CodexResumeCursorSchema);
export const isCodexUserInputAnswerObject = Schema.is(CodexUserInputAnswerObject);
export const isCodexAppServerRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);
export const isCodexAppServerRequestTimeoutError = Schema.is(
  CodexErrors.CodexAppServerRequestTimeoutError,
);

// TODO: Verify `packages/effect-codex-app-server/scripts/generate.ts` so the generated
// `V2TurnStartParams` schema includes `collaborationMode` directly.
const CodexTurnStartParamsWithCollaborationModeSchema = EffectCodexSchema.V2TurnStartParams.pipe(
  Schema.fieldsAssign({
    collaborationMode: Schema.optionalKey(EffectCodexSchema.V2TurnStartParams__CollaborationMode),
  }),
);
export const decodeCodexTurnStartParamsWithCollaborationMode = Schema.decodeUnknownEffect(
  CodexTurnStartParamsWithCollaborationModeSchema,
);

export type CodexTurnStartParamsWithCollaborationMode =
  typeof CodexTurnStartParamsWithCollaborationModeSchema.Type;

export type CodexResumeCursor = typeof CodexResumeCursorSchema.Type;
export type CodexServiceTier = NonNullable<EffectCodexSchema.V2ThreadStartParams["serviceTier"]>;
export type CodexThreadItem =
  | EffectCodexSchema.V2ThreadReadResponse["thread"]["turns"][number]["items"][number]
  | EffectCodexSchema.V2ThreadRollbackResponse["thread"]["turns"][number]["items"][number];

export type CodexTaskThread = Pick<
  EffectCodexSchema.V2ThreadReadResponse["thread"],
  "id" | "source" | "status" | "turns"
>;

export interface CodexSessionRuntimeOptions {
  readonly threadId: ThreadId;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly binaryPath: string;
  readonly homePath?: string;
  readonly launchArgs?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly cwd: string;
  /**
   * Directory Codex itself runs in and resolves project configuration from.
   * Defaults to `cwd`, which is still reported as the session directory.
   */
  readonly codexCwd?: string;
  /** Models a review session may run: the slugs of its reviewer model catalog. */
  readonly reviewerModels?: ReadonlyArray<string>;
  /** Whether the reviewer catalog file still holds what Solla wrote. */
  readonly reviewerCatalogIntact?: () => boolean;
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

export class CodexBackgroundTaskNotRunningError extends Schema.TaggedErrorClass<CodexBackgroundTaskNotRunningError>()(
  "CodexBackgroundTaskNotRunningError",
  { taskId: Schema.String },
) {
  override get message() {
    return `Codex background task '${this.taskId}' has no observed running child turn to stop.`;
  }
}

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

export class ReviewerIsolationError extends Schema.TaggedErrorClass<ReviewerIsolationError>()(
  "ReviewerIsolationError",
  { message: Schema.String },
) {}

export type CodexSessionRuntimeError =
  | ReviewerIsolationError
  | CodexErrors.CodexAppServerError
  | CodexSessionRuntimePendingApprovalNotFoundError
  | CodexSessionRuntimePendingUserInputNotFoundError
  | CodexSessionRuntimeInvalidUserInputAnswersError
  | CodexSessionRuntimeThreadIdMissingError
  | CodexBackgroundTaskNotRunningError;

export interface PendingApproval {
  readonly requestId: ApprovalRequestId;
  readonly jsonRpcId: string;
  readonly requestKind: ProviderRequestKind;
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
}

export interface ApprovalCorrelation {
  readonly requestId: ApprovalRequestId;
  readonly requestKind: ProviderRequestKind;
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
}

export interface PendingUserInput {
  readonly requestId: ApprovalRequestId;
  readonly turnId: TurnId | undefined;
  readonly itemId: ProviderItemId | undefined;
  readonly answers: Deferred.Deferred<ProviderUserInputAnswers>;
}

export type CodexServerNotification = {
  readonly [M in CodexRpc.ServerNotificationMethod]: {
    readonly method: M;
    readonly params: CodexRpc.ServerNotificationParamsByMethod[M];
  };
}[CodexRpc.ServerNotificationMethod];

export interface CodexSessionRuntimeState {
  readonly reviewerLogin:
    | ((
        client: CodexClient.CodexAppServerClient["Service"],
        reportedHome: string,
      ) => Effect.Effect<void, ReviewerIsolationError>)
    | undefined;
  readonly options: CodexSessionRuntimeOptions;
  readonly runtimeScope: Scope.Scope;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly client: CodexClient.CodexAppServerClient["Service"];
  readonly events: Queue.Queue<ProviderEvent>;
  readonly serverNotifications: Queue.Queue<CodexServerNotification>;
  readonly sessionRef: Ref.Ref<ProviderSession>;
  readonly pendingApprovalsRef: Ref.Ref<Map<ApprovalRequestId, PendingApproval>>;
  readonly approvalCorrelationsRef: Ref.Ref<Map<string, ApprovalCorrelation>>;
  readonly pendingUserInputsRef: Ref.Ref<Map<ApprovalRequestId, PendingUserInput>>;
  readonly backgroundTasks: Map<string, CodexBackgroundTask>;
  readonly providerThreadReady: Deferred.Deferred<string>;
  readonly closedRef: Ref.Ref<boolean>;
  readonly terminationHandler: Ref.Ref<
    (error: CodexErrors.CodexAppServerError) => Effect.Effect<void>
  >;
  readonly nowIso: Effect.Effect<string>;
  readonly randomUUIDv4: (
    purpose: CodexErrors.CodexAppServerIdentifierPurpose,
  ) => Effect.Effect<string, CodexErrors.CodexAppServerIdentifierGenerationError>;
  readonly emitEvent: (
    event: Omit<ProviderEvent, "id" | "provider" | "createdAt">,
  ) => Effect.Effect<void, CodexErrors.CodexAppServerIdentifierGenerationError>;
  readonly emitSessionEvent: (
    method: string,
    message: string,
  ) => Effect.Effect<void, CodexErrors.CodexAppServerIdentifierGenerationError>;
  readonly settlePendingApprovals: (decision: ProviderApprovalDecision) => Effect.Effect<void>;
  readonly settlePendingUserInputs: (answers: ProviderUserInputAnswers) => Effect.Effect<void>;
}

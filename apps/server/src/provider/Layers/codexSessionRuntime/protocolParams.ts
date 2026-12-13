import {
  DEFAULT_MODEL,
  type ProviderInteractionMode,
  type ProviderSession,
  type RuntimeMode,
  type ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { normalizeModelSlug } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexRpc from "effect-codex-app-server/rpc";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import { REVIEWER_POLICY } from "../../../vibe/reviewerPolicy.ts";
import { buildCodexDeveloperInstructions } from "../../CodexDeveloperInstructions.ts";
import {
  CODEX_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
  type CodexServiceTier,
  type CodexThreadSnapshot,
  type CodexTurnStartParamsWithCollaborationMode,
  decodeCodexTurnStartParamsWithCollaborationMode,
  isCodexAppServerRequestError,
  isCodexResumeCursorSchema,
} from "./types.ts";

const ANSI_ESCAPE_CHAR = String.fromCharCode(27);
const ANSI_ESCAPE_REGEX = new RegExp(`${ANSI_ESCAPE_CHAR}\\[[0-9;]*m`, "g");
const CODEX_STDERR_LOG_REGEX =
  /^\d{4}-\d{2}-\d{2}T\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+\S+:\s+(.*)$/;
const BENIGN_ERROR_LOG_SNIPPETS = [
  "state db missing rollout path for thread",
  "state db record_discrepancy: find_thread_path_by_id_str_in_subdir, falling_back",
];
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

export function normalizeCodexModelSlug(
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

export function readResumeCursorThreadId(
  resumeCursor: ProviderSession["resumeCursor"],
): string | undefined {
  return isCodexResumeCursorSchema(resumeCursor) ? resumeCursor.threadId : undefined;
}

export function readResumeCursorFork(resumeCursor: ProviderSession["resumeCursor"]): boolean {
  return isCodexResumeCursorSchema(resumeCursor) && resumeCursor.fork === true;
}

export function currentProviderThreadId(session: ProviderSession): string | undefined {
  return readResumeCursorThreadId(session.resumeCursor);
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
  readonly configOverrides?: Readonly<Record<string, boolean>> | undefined;
}): EffectCodexSchema.V2ThreadStartParams {
  const config = runtimeModeToThreadConfig(input.runtimeMode);
  const threadConfig = {
    ...(input.autoCompactionTokenLimit !== undefined
      ? {
          model_auto_compact_token_limit: input.autoCompactionTokenLimit,
          model_auto_compact_token_limit_scope: "total",
        }
      : {}),
    ...input.configOverrides,
  };
  return {
    cwd: input.cwd,
    approvalPolicy: config.approvalPolicy,
    sandbox: config.sandbox,
    approvalsReviewer: config.approvalsReviewer,
    ...(input.model ? { model: input.model } : {}),
    ...(input.serviceTier ? { serviceTier: input.serviceTier } : {}),
    ...(Object.keys(threadConfig).length > 0 ? { config: threadConfig } : {}),
  };
}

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
  readonly reviewer?: boolean;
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
      developer_instructions: input.reviewer
        ? REVIEWER_POLICY
        : buildCodexDeveloperInstructions(
            input.interactionMode,
            { model, reasoningEffort },
            input.agentContext,
          ),
    },
  };
}

export function buildTurnStartParams(input: {
  readonly reviewer?: boolean;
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
    reviewer: input.reviewer === true,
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

export function classifyCodexStderrLine(rawLine: string): { readonly message: string } | null {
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

export const openCodexThread = <E = never>(input: {
  readonly client: CodexThreadOpenClient;
  readonly threadId: ThreadId;
  readonly runtimeMode: RuntimeMode;
  readonly cwd: string;
  readonly requestedModel: string | undefined;
  readonly serviceTier: CodexServiceTier | undefined;
  readonly autoCompactionTokenLimit?: number | undefined;
  readonly resumeThreadId: string | undefined;
  readonly forkThread: boolean;
  /** Thread-scoped config paths; applied identically on start, resume and fork. */
  readonly configOverrides?: Readonly<Record<string, boolean>> | undefined;
  /** Runs immediately before every start, resume or fork request, including fallbacks. */
  readonly beforeOpen?: Effect.Effect<void, E> | undefined;
}): Effect.Effect<CodexThreadOpenResponse, CodexErrors.CodexAppServerError | E> => {
  const resumeThreadId = input.resumeThreadId;
  const client = {
    request: <M extends CodexThreadOpenMethod>(
      method: M,
      payload: CodexRpc.ClientRequestParamsByMethod[M],
    ) =>
      input.beforeOpen
        ? Effect.andThen(input.beforeOpen, () => input.client.request(method, payload))
        : input.client.request(method, payload),
  };
  const startParams = buildThreadStartParams({
    cwd: input.cwd,
    runtimeMode: input.runtimeMode,
    model: input.requestedModel,
    serviceTier: input.serviceTier,
    autoCompactionTokenLimit: input.autoCompactionTokenLimit,
    configOverrides: input.configOverrides,
  });

  if (resumeThreadId === undefined) {
    return client.request("thread/start", startParams);
  }

  if (input.forkThread) {
    const { ephemeral, ...forkOverrides } = startParams;
    return client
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
              ...(input.beforeOpen ? {} : { cause: error }),
            }).pipe(Effect.andThen(client.request("thread/start", startParams))),
        ),
      );
  }

  return client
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
          ...(input.beforeOpen ? {} : { cause: error }),
        }).pipe(Effect.andThen(client.request("thread/start", startParams))),
      ),
    );
};

export function updateSession(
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

export function parseThreadSnapshot(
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

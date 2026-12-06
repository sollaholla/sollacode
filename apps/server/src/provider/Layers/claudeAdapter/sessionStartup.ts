/**
 * Session startup, interactive permission/elicitation callbacks, prompt stream
 * wiring, and fork materialization for the Claude Agent adapter.
 *
 * @module claudeAdapter/sessionStartup
 */
import {
  type CanUseTool,
  type ElicitationRequest,
  type ElicitationResult,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type PermissionResult,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ApprovalRequestId,
  type ProviderApprovalDecision,
  type ProviderSession,
  type ProviderUserInputAnswers,
  type UserInputQuestion,
} from "@t3tools/contracts";
import { ACTION_APPROVAL_QUESTION_ID } from "@t3tools/shared/actionApproval";
import { AGENT_MODE_RULES } from "@t3tools/shared/agentMode";
import { autoEffortSystemPrompt } from "@t3tools/shared/autoEffort";
import { claudeSessionProxyEnvironment } from "@t3tools/shared/claudeEnvironment";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import packageJson from "../../../../package.json" with { type: "json" };
import * as McpProviderSession from "../../../mcp/McpProviderSession.ts";
import {
  CLAUDE_AUTO_EFFORT_REQUEST_LEVEL,
  CLAUDE_SET_EFFORT_TOOL,
  CLAUDE_SET_EFFORT_TOOL_DEFINITION,
  claudeSetEffortReply,
  makeClaudeAutoEffortState,
  readClaudeSetEffortRequest,
} from "../../claudeAutoEffort.ts";
import { EMPTY_CLAUDE_USAGE_LEDGER } from "../../claudeTurnUsage.ts";
import { isMissingClaudeSdkExecutable } from "../../Drivers/ClaudeExecutable.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
} from "../../Errors.ts";
import { projectCheckHooks } from "../../projectCheckHook.ts";
import {
  CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
  mapKnownProviderFailure,
} from "../../providerFailureMessage.ts";
import { providerOverloadRetryReason } from "../../providerOverloadRetry.ts";
import { type ClaudeAdapterShape } from "../../Services/ClaudeAdapter.ts";
import * as SessionAgentContext from "../../sessionAgentContext.ts";
import { SOLLA_MCP_AGENT_CONTEXT } from "../../sideChatContext.ts";
import { ensureSollaSkillsPlugin, resolveBundledSkillsDir } from "../../sollaSkills.ts";
import { LOCAL_SERVER_POLICY, SOLLA_THREAD_ENV } from "../../sollaThreadTag.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "../../workspaceStoragePolicy.ts";
import { type ClaudeMcpLocalTool } from "../ClaudeMcpSdkProxy.ts";
import {
  isClaudeAutoEffort,
  isClaudeUltracodeEffort,
  resolveClaudeApiModelId,
  resolveClaudeEffort,
} from "../ClaudeProvider.ts";
import {
  CLAUDE_PROXY_API_TIMEOUT_MS,
  CLAUDE_PROXY_FIRST_BYTE_TIMEOUT_MS,
  shouldReportTokenOptimizerSummary,
  startClaudeTokenOptimizerProxy,
  type ClaudeTokenOptimizerState,
} from "../ClaudeTokenOptimizerProxy.ts";
import {
  resolveAutoCompactionTokenThreshold,
  resolveClaudeUsableContextWindow,
  selectedClaudeContextWindow,
} from "../ClaudeTokenUsage.ts";
import {
  classifyRequestType,
  encodeJsonStringForDiagnostics,
  summarizeToolRequest,
  type ClaudeTaskState,
  type ToolInFlight,
} from "../ClaudeToolClassification.ts";
import {
  asCanonicalTurnId,
  asRuntimeRequestId,
  extractExitPlanModePlan,
  getEffectiveClaudeAgentEffort,
  isMissingClaudeResumeSession,
  isUuid,
  nativeProviderRefs,
  readClaudeResumeState,
  toMessage,
} from "./messageHelpers.ts";
import type { ClaudeAdapterRuntime } from "./sessionRuntime.ts";
import type { ClaudeStreamEventHandlers } from "./streamEventHandlers.ts";
import {
  CLAUDE_INTERRUPTED_REPLY_NOTE,
  CLAUDE_MONITOR_LIFECYCLE_NOTE,
  CLAUDE_SETTING_SOURCES,
  type ClaudeSessionContext,
  type PendingApproval,
  type PendingUserInput,
  type PromptQueueItem,
  PROVIDER,
  toSessionPermissionUpdates,
} from "./types.ts";

export function makeClaudeSessionStartup(
  runtime: ClaudeAdapterRuntime,
  streamHandlers: ClaudeStreamEventHandlers,
) {
  const {
    claudeSettings,
    options,
    boundInstanceId,
    modelCapabilities,
    serverConfig,
    projectCheckStore,
    sollaSkillsStore,
    claudeEnvironment,
    claudeSdkExecutablePath,
    createQuery,
    createMcpProxy,
    materializeFork,
    sessions,
    nowIso,
    randomUUIDv4,
    makeEventStamp,
    offerRuntimeEvent,
    emitProposedPlanCompleted,
    handleStreamExit,
    stopSessionInternal,
  } = runtime;
  const { runSdkStream } = streamHandlers;

  const startSession: ClaudeAdapterShape["startSession"] = Effect.fn("startSession")(
    function* (input) {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
        });
      }

      const existingContext = sessions.get(input.threadId);
      if (existingContext) {
        yield* Effect.logWarning("claude.session.replacing", {
          threadId: input.threadId,
          existingSessionStatus: existingContext.session.status,
          reason: "startSession called with existing active session",
        });
        yield* stopSessionInternal(existingContext, {
          emitExitEvent: false,
        }).pipe(
          // Replacement cleanup is best-effort: never block the new session on
          // either typed failures or unexpected defects from tearing down the old one.
          Effect.catchCause((cause) =>
            Effect.logWarning("claude.session.replace.stop-failed", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      }

      const startedAt = yield* nowIso;
      const resumeState = readClaudeResumeState(input.resumeCursor);
      const threadId = input.threadId;
      const existingResumeSessionId = resumeState?.resume;
      const newSessionId = existingResumeSessionId === undefined ? yield* randomUUIDv4 : undefined;
      const sessionId = existingResumeSessionId ?? newSessionId;
      const missingResumeFallbackSessionId =
        existingResumeSessionId === undefined ? undefined : yield* randomUUIDv4;
      let effectiveSessionId = sessionId;
      let effectiveResumeSessionAt = resumeState?.resumeSessionAt;

      const runtimeContext = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(runtimeContext);
      const runPromise = Effect.runPromiseWith(runtimeContext);

      const contextRef = yield* Ref.make<ClaudeSessionContext | undefined>(undefined);
      const promptQueue = yield* Queue.unbounded<PromptQueueItem>();
      const prompt = Stream.fromQueue(promptQueue).pipe(
        Stream.filter((item) => item.type === "message"),
        // Queue.offer is not the native acceptance boundary: the Claude SDK
        // can pull this iterable much later. Revalidate the exact turn here so
        // a completed predecessor's queued steer is never fed to a successor.
        Stream.filterEffect((item) => {
          const target = item.liveSteerTarget;
          if (target === undefined) return Effect.succeed(true);
          return Ref.get(contextRef).pipe(
            Effect.flatMap((context) => {
              const turnState =
                context?.turnState?.synthetic !== true ? context?.turnState : undefined;
              const accepted =
                target.providerInstanceId === boundInstanceId &&
                context !== undefined &&
                sessions.get(threadId) === context &&
                !context.stopped &&
                context.session.status === "running" &&
                turnState?.turnId === target.activeTurnId;
              if (accepted) return Effect.succeed(true);
              const staleError = new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "turn/steer",
                detail: `Live steer target '${target.activeTurnId}' was no longer the active Claude turn when the SDK requested it.`,
              });
              const acceptance = item.acceptance;
              const reject =
                acceptance === undefined
                  ? Effect.void
                  : Deferred.fail(acceptance, staleError).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          context?.pendingPromptAcceptances.delete(acceptance);
                        }),
                      ),
                    );
              return Effect.logInfo("claude.live-steer.dropped-stale-queue-item", {
                threadId,
                messageId: item.messageId ?? null,
                expectedTurnId: target.activeTurnId,
                activeTurnId: turnState?.turnId ?? null,
              }).pipe(Effect.andThen(reject), Effect.as(false));
            }),
          );
        }),
        // The SDK pulls from this iterable, so an item leaving here is the
        // moment the prompt actually enters the agent loop — the only honest
        // basis for "read". While a turn is running the pull can lag the send
        // by many seconds, and that gap is exactly what the UI reports.
        Stream.tap((item) => {
          const messageId = item.messageId;
          return Effect.gen(function* () {
            if (messageId !== undefined) {
              const stamp = yield* makeEventStamp();
              yield* offerRuntimeEvent({
                type: "message.delivered",
                eventId: stamp.eventId,
                provider: PROVIDER,
                createdAt: stamp.createdAt,
                threadId,
                turnId: item.turnId,
                payload: { messageId },
                providerRefs: {},
              });
            }
            if (item.acceptance !== undefined) {
              yield* Deferred.succeed(item.acceptance, undefined);
              const context = yield* Ref.get(contextRef);
              context?.pendingPromptAcceptances.delete(item.acceptance);
            }
          });
        }),
        Stream.map((item) => item.message),
        Stream.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
        ),
        Stream.toAsyncIterable,
      );

      const pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
      const pendingUserInputs = new Map<ApprovalRequestId, PendingUserInput>();
      const inFlightTools = new Map<number, ToolInFlight>();
      const claudeTasks = new Map<string, ClaudeTaskState>();

      const tokenOptimizerState: ClaudeTokenOptimizerState = {
        enabled: input.tokenOptimizerEnabled === true,
        activeTurnId: undefined,
      };

      /**
       * Handle AskUserQuestion tool calls by emitting a `user-input.requested`
       * runtime event and waiting for the user to respond via `respondToUserInput`.
       */
      const handleAskUserQuestion = Effect.fn("handleAskUserQuestion")(function* (
        context: ClaudeSessionContext,
        toolInput: Record<string, unknown>,
        callbackOptions: {
          readonly signal: AbortSignal;
          readonly toolUseID?: string;
        },
      ) {
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);

        // Parse questions from the SDK's AskUserQuestion input.
        // `id` MUST equal the full question text — Claude SDK >= 2.1.121 looks
        // up answers by question text in `mapToolResultToToolResultBlockParam`,
        // so the key the UI uses to keep its draft answer must match the SDK's
        // expected lookup key. See https://github.com/pingdotgg/t3code/issues/2388
        const rawQuestions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
        const questions: Array<UserInputQuestion> = rawQuestions.map(
          (q: Record<string, unknown>, idx: number) => ({
            id: typeof q.question === "string" && q.question.length > 0 ? q.question : `q-${idx}`,
            header: typeof q.header === "string" ? q.header : `Question ${idx + 1}`,
            question: typeof q.question === "string" ? q.question : "",
            options: Array.isArray(q.options)
              ? q.options.map((opt: Record<string, unknown>) => ({
                  label: typeof opt.label === "string" ? opt.label : "",
                  description: typeof opt.description === "string" ? opt.description : "",
                }))
              : [],
            multiSelect: typeof q.multiSelect === "boolean" ? q.multiSelect : false,
          }),
        );

        const answersDeferred = yield* Deferred.make<ProviderUserInputAnswers>();
        let aborted = false;
        const settleAsAborted = Effect.suspend(() => {
          if (!pendingUserInputs.has(requestId)) {
            return Effect.void;
          }
          aborted = true;
          pendingUserInputs.delete(requestId);
          return Deferred.succeed(answersDeferred, {} as ProviderUserInputAnswers).pipe(
            Effect.ignore,
          );
        });
        const pendingInput: PendingUserInput = {
          questions,
          answers: answersDeferred,
          cancel: settleAsAborted,
        };

        // Emit user-input.requested so the UI can present the questions.
        const requestedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.requested",
          eventId: requestedStamp.eventId,
          provider: PROVIDER,
          createdAt: requestedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { questions },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/AskUserQuestion",
            payload: {
              toolName: "AskUserQuestion",
              input: toolInput,
            },
          },
        });

        pendingUserInputs.set(requestId, pendingInput);

        // Handle abort (e.g. turn interrupted while waiting for user input).
        const onAbort = () => {
          runFork(settleAsAborted);
        };
        callbackOptions.signal.addEventListener("abort", onAbort, {
          once: true,
        });

        // Block until the user provides answers.
        const answers = yield* Deferred.await(answersDeferred);
        pendingUserInputs.delete(requestId);

        // Emit user-input.resolved so the UI knows the interaction completed.
        const resolvedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.resolved",
          eventId: resolvedStamp.eventId,
          provider: PROVIDER,
          createdAt: resolvedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { answers },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/AskUserQuestion/resolved",
            payload: { answers },
          },
        });

        if (aborted) {
          return {
            behavior: "deny",
            message: "User cancelled tool execution.",
          } satisfies PermissionResult;
        }

        // Return the answers to the SDK in the expected format:
        // { questions: [...], answers: { questionText: selectedLabel } }
        return {
          behavior: "allow",
          updatedInput: {
            questions: toolInput.questions,
            answers,
          },
        } satisfies PermissionResult;
      });

      const canUseToolEffect = Effect.fn("canUseTool")(function* (
        toolName: Parameters<CanUseTool>[0],
        toolInput: Parameters<CanUseTool>[1],
        callbackOptions: Parameters<CanUseTool>[2],
      ) {
        const context = yield* Ref.get(contextRef);
        if (!context) {
          return {
            behavior: "deny",
            message: "Claude session context is unavailable.",
          } satisfies PermissionResult;
        }

        // Handle AskUserQuestion: surface clarifying questions to the
        // user via the user-input runtime event channel, regardless of
        // runtime mode (plan mode relies on this heavily).
        if (toolName === "AskUserQuestion") {
          return yield* handleAskUserQuestion(context, toolInput, callbackOptions);
        }

        if (toolName === "ExitPlanMode") {
          const planMarkdown = extractExitPlanModePlan(toolInput);
          if (planMarkdown) {
            yield* emitProposedPlanCompleted(context, {
              planMarkdown,
              toolUseId: callbackOptions.toolUseID,
              rawSource: "claude.sdk.permission",
              rawMethod: "canUseTool/ExitPlanMode",
              rawPayload: {
                toolName,
                input: toolInput,
              },
            });
          }

          return {
            behavior: "deny",
            message:
              "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
          } satisfies PermissionResult;
        }

        const runtimeMode = input.runtimeMode ?? "full-access";
        // set_effort changes nothing outside the session's own reasoning effort.
        if (runtimeMode === "full-access" || toolName === CLAUDE_SET_EFFORT_TOOL) {
          return {
            behavior: "allow",
            updatedInput: toolInput,
          } satisfies PermissionResult;
        }

        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const requestType = classifyRequestType(toolName);
        const detail = summarizeToolRequest(toolName, toolInput);
        const decisionDeferred = yield* Deferred.make<ProviderApprovalDecision>();
        const pendingApproval: PendingApproval = {
          requestType,
          detail,
          decision: decisionDeferred,
          ...(callbackOptions.suggestions ? { suggestions: callbackOptions.suggestions } : {}),
        };

        const requestedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "request.opened",
          eventId: requestedStamp.eventId,
          provider: PROVIDER,
          createdAt: requestedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: {
            requestType,
            detail,
            args: {
              toolName,
              input: toolInput,
              ...(callbackOptions.toolUseID ? { toolUseId: callbackOptions.toolUseID } : {}),
            },
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/request",
            payload: {
              toolName,
              input: toolInput,
            },
          },
        });

        pendingApprovals.set(requestId, pendingApproval);

        const onAbort = () => {
          if (!pendingApprovals.has(requestId)) {
            return;
          }
          pendingApprovals.delete(requestId);
          runFork(Deferred.succeed(decisionDeferred, "cancel"));
        };

        callbackOptions.signal.addEventListener("abort", onAbort, {
          once: true,
        });

        const decision = yield* Deferred.await(decisionDeferred);
        pendingApprovals.delete(requestId);

        const resolvedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "request.resolved",
          eventId: resolvedStamp.eventId,
          provider: PROVIDER,
          createdAt: resolvedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: {
            requestType,
            decision,
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/decision",
            payload: {
              decision,
            },
          },
        });

        if (decision === "accept" || decision === "acceptForSession") {
          return {
            behavior: "allow",
            updatedInput: toolInput,
            ...(decision === "acceptForSession"
              ? {
                  updatedPermissions: toSessionPermissionUpdates(
                    toolName,
                    pendingApproval.suggestions,
                  ),
                }
              : {}),
          } satisfies PermissionResult;
        }

        return {
          behavior: "deny",
          message:
            decision === "cancel"
              ? "User cancelled tool execution."
              : "User declined tool execution.",
        } satisfies PermissionResult;
      });

      const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
        runPromise(canUseToolEffect(toolName, toolInput, callbackOptions));

      const handleElicitationEffect = Effect.fn("handleElicitation")(function* (
        request: ElicitationRequest,
        callbackOptions: { readonly signal: AbortSignal },
      ) {
        const context = yield* Ref.get(contextRef);
        const requestedSchema = request.requestedSchema;
        const properties =
          requestedSchema && typeof requestedSchema.properties === "object"
            ? requestedSchema.properties
            : undefined;
        const approvalProperty =
          properties && !Array.isArray(properties)
            ? (properties as Record<string, unknown>)[ACTION_APPROVAL_QUESTION_ID]
            : undefined;

        // Solla currently renders only its reserved external-action approval
        // elicitation. Let Claude decline unrelated MCP forms instead of
        // pretending it collected values the client never showed.
        if (
          !context ||
          request.mode !== "form" ||
          !approvalProperty ||
          typeof approvalProperty !== "object" ||
          Array.isArray(approvalProperty)
        ) {
          return { action: "decline" } satisfies ElicitationResult;
        }

        const property = approvalProperty as Record<string, unknown>;
        const defaultAnswer =
          typeof property.default === "string" && property.default.trim().length > 0
            ? property.default.trim()
            : undefined;
        if (property.type !== "string" || !defaultAnswer) {
          return { action: "decline" } satisfies ElicitationResult;
        }

        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const questions: ReadonlyArray<UserInputQuestion> = [
          {
            id: ACTION_APPROVAL_QUESTION_ID,
            header: "Approval",
            question: request.message,
            options: [
              {
                label: defaultAnswer,
                description: `Select ${defaultAnswer}.`,
              },
            ],
            multiSelect: false,
          },
        ];
        const answersDeferred = yield* Deferred.make<ProviderUserInputAnswers>();
        let aborted = false;

        const requestedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.requested",
          eventId: requestedStamp.eventId,
          provider: PROVIDER,
          createdAt: requestedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { questions },
          providerRefs: {},
          raw: {
            source: "claude.sdk.permission",
            method: "onElicitation",
            payload: request,
          },
        });

        const settleAsAborted = Effect.suspend(() => {
          if (!pendingUserInputs.has(requestId)) return Effect.void;
          aborted = true;
          pendingUserInputs.delete(requestId);
          return Deferred.succeed(answersDeferred, {} as ProviderUserInputAnswers).pipe(
            Effect.ignore,
          );
        });
        pendingUserInputs.set(requestId, {
          questions,
          answers: answersDeferred,
          cancel: settleAsAborted,
        });

        const onAbort = () => {
          runFork(settleAsAborted);
        };
        callbackOptions.signal.addEventListener("abort", onAbort, { once: true });

        const answers = yield* Deferred.await(answersDeferred);
        pendingUserInputs.delete(requestId);
        callbackOptions.signal.removeEventListener("abort", onAbort);

        const resolvedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.resolved",
          eventId: resolvedStamp.eventId,
          provider: PROVIDER,
          createdAt: resolvedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: { answers },
          providerRefs: {},
          raw: {
            source: "claude.sdk.permission",
            method: "onElicitation/resolved",
            payload: { answers },
          },
        });

        if (aborted) return { action: "cancel" } satisfies ElicitationResult;

        const answer = answers[ACTION_APPROVAL_QUESTION_ID];
        const answerText =
          typeof answer === "string"
            ? answer
            : Array.isArray(answer)
              ? answer.find((entry): entry is string => typeof entry === "string")
              : answer &&
                  typeof answer === "object" &&
                  "answers" in answer &&
                  Array.isArray(answer.answers)
                ? answer.answers.find((entry): entry is string => typeof entry === "string")
                : undefined;
        if (!answerText || answerText.trim().length === 0) {
          return { action: "decline" } satisfies ElicitationResult;
        }

        return {
          action: "accept",
          content: {
            [ACTION_APPROVAL_QUESTION_ID]: answerText.trim(),
          },
        } satisfies ElicitationResult;
      });

      const onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]> = (
        request,
        callbackOptions,
      ) => runPromise(handleElicitationEffect(request, callbackOptions));

      const claudeBinaryPath = claudeSdkExecutablePath;
      if (
        options?.createQuery === undefined &&
        (yield* isMissingClaudeSdkExecutable(claudeBinaryPath))
      ) {
        return yield* new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId,
          detail: CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
        });
      }
      const extraArgs = parseCliArgs(claudeSettings.launchArgs).flags;
      const modelSelection =
        input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
      const caps = modelCapabilities(modelSelection?.model);
      const descriptors = getProviderOptionDescriptors({ caps });
      const apiModelId = modelSelection ? resolveClaudeApiModelId(modelSelection) : undefined;
      if (
        (options?.supportsThinkingDisplay?.() || modelSelection?.model === "claude-opus-5-5") &&
        !("thinking-display" in extraArgs)
      ) {
        // New models put progress updates in thinking blocks. Set this for all
        // sessions on a supporting CLI so mid-session model switches work too.
        extraArgs["thinking-display"] = "summarized";
      }

      const initialContextWindow = selectedClaudeContextWindow(modelSelection);
      const autoCompactionBaseWindow = resolveClaudeUsableContextWindow(initialContextWindow);
      const autoCompactWindow = resolveAutoCompactionTokenThreshold({
        maxTokens: autoCompactionBaseWindow,
        thresholdPercentage: input.autoCompactionThresholdPercentage,
      });
      const rawEffort = getModelSelectionStringOptionValue(modelSelection, "effort");
      const effort = resolveClaudeEffort(caps, rawEffort) ?? null;
      const fastModeSupported = descriptors.some(
        (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
      );
      const thinkingSupported = descriptors.some(
        (descriptor) => descriptor.type === "boolean" && descriptor.id === "thinking",
      );
      const selectedFastMode = getModelSelectionBooleanOptionValue(modelSelection, "fastMode");
      const fastMode =
        fastModeSupported && typeof selectedFastMode === "boolean" ? selectedFastMode : undefined;
      const thinking = thinkingSupported
        ? getModelSelectionBooleanOptionValue(modelSelection, "thinking")
        : undefined;
      const ultracode = isClaudeUltracodeEffort(effort);
      const autoEffort = isClaudeAutoEffort(effort)
        ? makeClaudeAutoEffortState({
            resumedLevel: resumeState?.effort,
            resumed: existingResumeSessionId !== undefined,
          })
        : undefined;
      // An Auto session starts at the level it stopped at, so that resuming
      // does not read as a level change.
      const effectiveEffort =
        autoEffort?.level ?? getEffectiveClaudeAgentEffort(effort, modelSelection?.model);
      tokenOptimizerState.pinnedEffort = autoEffort ? CLAUDE_AUTO_EFFORT_REQUEST_LEVEL : undefined;
      const autoEffortTools: ReadonlyArray<ClaudeMcpLocalTool> = autoEffort
        ? [
            {
              definition: CLAUDE_SET_EFFORT_TOOL_DEFINITION,
              call: (args) => {
                const request = readClaudeSetEffortRequest(args);
                if (!request.ok) {
                  return { isError: true, content: [{ type: "text", text: request.message }] };
                }
                autoEffort.requested = request.requested;
                return {
                  content: [
                    {
                      type: "text",
                      text: claudeSetEffortReply({
                        requested: request.requested,
                        current: autoEffort.level,
                      }),
                    },
                  ],
                };
              },
            },
          ]
        : [];
      const runtimeModeToPermission: Record<string, PermissionMode> = {
        "auto-accept-edits": "acceptEdits",
        auto: "auto",
        "full-access": "bypassPermissions",
      };
      const permissionMode = runtimeModeToPermission[input.runtimeMode];
      const settings = {
        ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
        ...(fastMode !== undefined ? { fastMode } : {}),
        ...(ultracode ? { ultracode: true } : {}),
        ...(autoCompactWindow !== undefined ? { autoCompactEnabled: true, autoCompactWindow } : {}),
      };
      const mcpSession = McpProviderSession.readMcpProviderSession(input.threadId);
      // Session-scoped: the optimizer reports cumulative totals on every
      // upstream request, so without this the same line lands in the work log
      // after every tool call.
      let lastTokenOptimizerSummary: string | undefined;
      // This proxy is the Claude transport boundary, not merely an optimizer:
      // it owns retryable upstream failures indefinitely and only lets a final
      // response reach the SDK. Keeping the original request below the SDK is
      // what makes retries invisible: no synthetic user prompt, assistant
      // error item, failed turn, or agent-loop nudge is ever manufactured.
      const tokenOptimizerProxy = yield* Effect.tryPromise({
        try: () =>
          startClaudeTokenOptimizerProxy({
            threadId,
            attachmentsDir: serverConfig.attachmentsDir,
            upstream: claudeEnvironment.ANTHROPIC_BASE_URL,
            state: tokenOptimizerState,
            onError: (cause) =>
              runPromise(
                Effect.logWarning("claude.token-optimizer.telemetry-failed", {
                  threadId,
                  cause,
                }),
              ),
            onUpstreamFailure: (failure) =>
              runPromise(
                Effect.logWarning("claude.transport-proxy.upstream-failed", {
                  threadId,
                  ...failure,
                }),
              ),
            onRetry: (retry) =>
              runPromise(
                Effect.gen(function* () {
                  const context = yield* Ref.get(contextRef);
                  if (!context || context.stopped || !context.turnState) return;
                  const stamp = yield* makeEventStamp();
                  yield* offerRuntimeEvent({
                    type: "session.state.changed",
                    ...stamp,
                    provider: PROVIDER,
                    threadId,
                    turnId: context.turnState.turnId,
                    payload: {
                      state: "running",
                      reason: providerOverloadRetryReason({
                        attempt: retry.attempt,
                        delayMs: retry.delayMs,
                      }),
                      detail: {
                        status: retry.status,
                        attempt: retry.attempt,
                        delayMs: retry.delayMs,
                      },
                    },
                  });
                  yield* Effect.logWarning("claude.transport-proxy.retrying", {
                    threadId,
                    attempt: retry.attempt,
                    delayMs: retry.delayMs,
                    status: retry.status,
                  });
                }),
              ),
            onApplied: async (optimized) => {
              const context = await runPromise(Ref.get(contextRef));
              if (!context || context.stopped) return;
              const saved = optimized.estimatedTokensSaved;
              const pageLabel = `${optimized.pageCount} ${optimized.pageCount === 1 ? "page" : "pages"}`;
              const summary =
                saved !== undefined && saved > 0
                  ? `Optimized ${pageLabel} · saved ~${saved.toLocaleString()} tokens`
                  : `Optimized ${pageLabel}`;
              if (!shouldReportTokenOptimizerSummary(lastTokenOptimizerSummary, summary)) {
                return;
              }
              lastTokenOptimizerSummary = summary;
              // Background-only: the per-turn "Optimized …" line overwhelmed the
              // visible work log, so keep it out of runtime events entirely.
              await runPromise(
                Effect.logInfo("claude.token-optimizer.applied", {
                  threadId: context.session.threadId,
                  ...(optimized.turnId ? { turnId: optimized.turnId } : {}),
                  summary,
                  model: optimized.model,
                  compressedChars: optimized.compressedChars,
                  pageCount: optimized.pageCount,
                  estimatedTextTokens: optimized.estimatedTextTokens,
                  estimatedImageTokens: optimized.estimatedImageTokens,
                  estimatedNativeTokens: optimized.estimatedNativeTokens,
                  estimatedTokensSaved: optimized.estimatedTokensSaved,
                  attachmentCount: optimized.attachments.length,
                }),
              );
            },
          }),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId,
            detail: "Failed to start the Claude transport proxy.",
            cause,
          }),
      }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("claude.transport-proxy.start-failed", {
            threadId,
            cause,
          }),
        ),
      );
      const closeTokenOptimizerProxyAfterStartupFailure = Effect.promise(() =>
        tokenOptimizerProxy.close(),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("claude.transport-proxy.startup-cleanup-failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      );
      const mcpProxy = mcpSession
        ? yield* Effect.tryPromise({
            try: () =>
              createMcpProxy({
                endpoint: mcpSession.endpoint,
                authorizationHeader: mcpSession.authorizationHeader,
                ...(autoEffortTools.length > 0 ? { localTools: autoEffortTools } : {}),
              }),
            catch: (cause) =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId,
                detail: "Failed to initialize Solla's Claude MCP bridge.",
                cause,
              }),
          }).pipe(Effect.tapError(() => closeTokenOptimizerProxyAfterStartupFailure))
        : undefined;
      const queryEnvironment = {
        ...claudeEnvironment,
        // Servers the agent starts inherit this, so the browser's server list
        // can say which chat started them.
        [SOLLA_THREAD_ENV]: input.threadId,
        // Solla owns retries below the SDK. Disabling the CLI's bounded retry
        // batch prevents its 10-attempt exhaustion result from entering chat.
        CLAUDE_CODE_MAX_RETRIES: "0",
        CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS:
          claudeEnvironment.CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS ??
          String(CLAUDE_PROXY_FIRST_BYTE_TIMEOUT_MS),
        API_TIMEOUT_MS: claudeEnvironment.API_TIMEOUT_MS ?? String(CLAUDE_PROXY_API_TIMEOUT_MS),
        // Keeps MCP tool schemas out of the request until the agent asks for
        // one. "auto" would send them all in full while they fit under a share
        // of the window, which Solla's do on 1M models. A value the person set
        // for this instance wins.
        ENABLE_TOOL_SEARCH: claudeEnvironment.ENABLE_TOOL_SEARCH ?? "true",
        ...claudeSessionProxyEnvironment(claudeEnvironment, tokenOptimizerProxy.baseUrl),
      };
      // Fixed text only: anything that changed per turn here would discard the
      // cached conversation. The agent or side-chat context is fixed for the
      // thread, and ProviderService repeats it on a message if it changes.
      const sessionAgentContext = SessionAgentContext.readSessionAgentContext(input.threadId);
      const projectCheck = projectCheckStore?.read(input.threadId);
      // Skills are progressive: only names and descriptions load until used.
      const sollaSkillsPlugin =
        (sollaSkillsStore?.isEnabled(input.threadId) ?? false)
          ? yield* Effect.tryPromise(() =>
              resolveBundledSkillsDir().then((bundledDir) =>
                ensureSollaSkillsPlugin(serverConfig.stateDir, packageJson.version, bundledDir),
              ),
            ).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("claude.solla-skills.write-failed", { threadId, cause }).pipe(
                  Effect.as(undefined),
                ),
              ),
            )
          : undefined;
      const systemPromptAppend = [
        CLAUDE_INTERRUPTED_REPLY_NOTE,
        CLAUDE_MONITOR_LIFECYCLE_NOTE,
        ...(mcpSession ? [SOLLA_MCP_AGENT_CONTEXT] : []),
        AGENT_MODE_RULES,
        LOCAL_SERVER_POLICY,
        WORKSPACE_STORAGE_POLICY,
        SYSTEM_PROMPT_MEMORY_POLICY,
        ...(sessionAgentContext ? [sessionAgentContext.text] : []),
        ...(autoEffort ? [autoEffortSystemPrompt(mcpProxy !== undefined)] : []),
      ].join("\n\n");
      SessionAgentContext.recordSessionAgentContextDelivered(input.threadId, sessionAgentContext);
      const queryOptions: ClaudeQueryOptions = {
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(apiModelId ? { model: apiModelId } : {}),
        pathToClaudeCodeExecutable: claudeBinaryPath,
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          ...(systemPromptAppend.length > 0 ? { append: systemPromptAppend } : {}),
        },
        settingSources: [...CLAUDE_SETTING_SOURCES],
        // `ultracode` is a Claude Code setting, not an API effort level. It is
        // normalized to `xhigh` above and paired with `settings.ultracode`.
        ...(effectiveEffort
          ? {
              effort: effectiveEffort as unknown as NonNullable<ClaudeQueryOptions["effort"]>,
            }
          : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(permissionMode === "bypassPermissions"
          ? { allowDangerouslySkipPermissions: true }
          : {}),
        ...(Object.keys(settings).length > 0 ? { settings } : {}),
        ...(existingResumeSessionId ? { resume: existingResumeSessionId } : {}),
        ...(existingResumeSessionId && resumeState?.forkSession === true
          ? { forkSession: true }
          : {}),
        ...(newSessionId ? { sessionId: newSessionId } : {}),
        includePartialMessages: true,
        canUseTool,
        onElicitation,
        env: queryEnvironment,
        ...(input.cwd ? { additionalDirectories: [input.cwd] } : {}),
        ...(Object.keys(extraArgs).length > 0 ? { extraArgs } : {}),
        ...(projectCheck ? { hooks: projectCheckHooks(projectCheck) } : {}),
        ...(sollaSkillsPlugin
          ? { plugins: [{ type: "local" as const, path: sollaSkillsPlugin }] }
          : {}),
        ...(mcpProxy
          ? {
              mcpServers: {
                "t3-code": mcpProxy.serverConfig,
              },
            }
          : {}),
      };

      yield* Effect.annotateCurrentSpan({
        "provider.kind": PROVIDER,
        "provider.thread_id": threadId,
        "provider.runtime_mode": input.runtimeMode,
        "claude.resume.source":
          existingResumeSessionId !== undefined ? "resume-session" : "generated-session",
        "claude.resume.thread_id": resumeState?.threadId ?? "",
        "claude.resume.session_id": existingResumeSessionId ?? "",
        "claude.resume.session_at": resumeState?.resumeSessionAt ?? "",
        "claude.resume.turn_count": resumeState?.turnCount ?? -1,
        "claude.query.cwd": input.cwd ?? "",
        "claude.query.model": apiModelId ?? "",
        "claude.query.effort": effectiveEffort ?? "",
        "claude.query.permission_mode": permissionMode ?? "",
        "claude.query.allow_dangerously_skip_permissions": permissionMode === "bypassPermissions",
        "claude.query.resume": existingResumeSessionId ?? "",
        "claude.query.session_id": newSessionId ?? "",
        "claude.query.include_partial_messages": true,
        "claude.query.additional_directories": input.cwd ? [input.cwd] : [],
        "claude.query.setting_sources": [...CLAUDE_SETTING_SOURCES],
        "claude.query.settings_json": encodeJsonStringForDiagnostics(settings) ?? "",
        "claude.query.extra_args_json": encodeJsonStringForDiagnostics(extraArgs) ?? "",
        "claude.query.path_to_executable": claudeBinaryPath,
      });

      const startQueryRuntime = (queryOpts: ClaudeQueryOptions) =>
        Effect.tryPromise({
          try: async () =>
            await createQuery({
              prompt,
              options: queryOpts,
            }),
          catch: (cause) =>
            new ProviderAdapterProcessError({
              provider: PROVIDER,
              threadId,
              detail:
                mapKnownProviderFailure(toMessage(cause, "")) ??
                "Failed to start Claude runtime session.",
              cause,
            }),
        });

      const queryRuntime = yield* startQueryRuntime(queryOptions).pipe(
        Effect.catch((cause) => {
          if (
            existingResumeSessionId === undefined ||
            missingResumeFallbackSessionId === undefined ||
            !isMissingClaudeResumeSession(cause)
          ) {
            return Effect.fail(cause);
          }

          const freshQueryOptions: ClaudeQueryOptions = {
            ...queryOptions,
            sessionId: missingResumeFallbackSessionId,
          };
          delete freshQueryOptions.resume;
          delete freshQueryOptions.forkSession;
          effectiveSessionId = missingResumeFallbackSessionId;
          effectiveResumeSessionAt = undefined;

          return Effect.gen(function* () {
            yield* Effect.logWarning("claude.resume.session-missing", {
              threadId,
              action: "start-fresh-session",
            });
            yield* Effect.annotateCurrentSpan({
              "claude.resume.recovered_missing_session": true,
              "claude.query.resume": "",
              "claude.query.session_id": missingResumeFallbackSessionId,
            });
            return yield* startQueryRuntime(freshQueryOptions);
          });
        }),
        Effect.tapError(() =>
          Effect.gen(function* () {
            if (mcpProxy) {
              yield* Effect.promise(() => mcpProxy.close()).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("claude.mcp-bridge.startup-cleanup-failed", {
                    threadId,
                    cause: Cause.pretty(cause),
                  }),
                ),
              );
            }
            yield* closeTokenOptimizerProxyAfterStartupFailure;
          }),
        ),
      );

      const session: ProviderSession = {
        threadId,
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        status: "ready",
        runtimeMode: input.runtimeMode,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(modelSelection?.model ? { model: modelSelection.model } : {}),
        ...(threadId ? { threadId } : {}),
        resumeCursor: {
          ...(threadId ? { threadId } : {}),
          ...(effectiveSessionId ? { resume: effectiveSessionId } : {}),
          ...(effectiveResumeSessionAt ? { resumeSessionAt: effectiveResumeSessionAt } : {}),
          turnCount: resumeState?.turnCount ?? 0,
          ...(autoEffort ? { effort: autoEffort.workLevel } : {}),
        },
        createdAt: startedAt,
        updatedAt: startedAt,
      };

      const context: ClaudeSessionContext = {
        session,
        promptQueue,
        pendingPromptAcceptances: new Set(),
        query: queryRuntime,
        mcpProxy,
        tokenOptimizerProxy,
        tokenOptimizerState,
        streamFiber: undefined,
        startedAt,
        basePermissionMode: permissionMode,
        currentApiModelId: apiModelId,
        resumeSessionId: effectiveSessionId,
        pendingApprovals,
        pendingUserInputs,
        turns: [],
        inFlightTools,
        monitorToolUseIds: new Set(),
        activeBackgroundTaskIds: new Set(),
        activeBackgroundTaskStartedAtMs: new Map(),
        activeBackgroundTaskDescriptions: new Map(),
        activeMonitorTaskIds: new Set(),
        seenInBackgroundTaskRoster: new Set(),
        subagentTasks: new Map(),
        claudeTasks,
        autoEffort,
        compactionStep: undefined,
        promptCacheTtlMs: undefined,
        lastRequestAtMs: undefined,
        turnState: undefined,
        lastKnownContextWindow: initialContextWindow,
        autoCompactionBaseWindow,
        lastKnownTokenUsage: undefined,
        lastKnownTotalProcessedTokens: undefined,
        usageLedger: existingResumeSessionId === undefined ? EMPTY_CLAUDE_USAGE_LEDGER : undefined,
        lastAssistantUuid: effectiveResumeSessionAt,
        lastThreadStartedId: undefined,
        lastApiError: undefined,
        lastOverloadRetry: undefined,
        pendingContextRecovery: undefined,
        stopped: false,
      };
      yield* Ref.set(contextRef, context);
      sessions.set(threadId, context);

      const sessionStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.started",
        eventId: sessionStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: sessionStartedStamp.createdAt,
        threadId,
        payload: input.resumeCursor !== undefined ? { resume: input.resumeCursor } : {},
        providerRefs: {},
      });

      const configuredStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.configured",
        eventId: configuredStamp.eventId,
        provider: PROVIDER,
        createdAt: configuredStamp.createdAt,
        threadId,
        payload: {
          config: {
            ...(apiModelId ? { model: apiModelId } : {}),
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(effectiveEffort ? { effort: effectiveEffort } : {}),
            ...(permissionMode ? { permissionMode } : {}),
            ...(fastMode !== undefined ? { fastMode } : {}),
          },
        },
        providerRefs: {},
      });

      const readyStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.state.changed",
        eventId: readyStamp.eventId,
        provider: PROVIDER,
        createdAt: readyStamp.createdAt,
        threadId,
        payload: {
          state: "ready",
        },
        providerRefs: {},
      });

      let streamFiber: Fiber.Fiber<void, never>;
      streamFiber = runFork(
        Effect.exit(runSdkStream(context)).pipe(
          Effect.flatMap((exit) => {
            if (context.stopped) {
              return Effect.void;
            }
            if (context.streamFiber === streamFiber) {
              context.streamFiber = undefined;
            }
            return handleStreamExit(context, exit).pipe(
              Effect.catch((cause) =>
                Effect.logError("Failed to close Claude runtime stream.", { cause }),
              ),
            );
          }),
        ),
      );
      context.streamFiber = streamFiber;
      streamFiber.addObserver(() => {
        if (context.streamFiber === streamFiber) {
          context.streamFiber = undefined;
        }
      });

      return {
        ...session,
      };
    },
  );

  const forkSession: NonNullable<ClaudeAdapterShape["forkSession"]> = Effect.fn("forkSession")(
    function* (input) {
      if (input.providerInstanceId !== boundInstanceId) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkSession",
          issue: `Expected provider instance '${boundInstanceId}' but received '${input.providerInstanceId}'.`,
        });
      }

      const resumeState = readClaudeResumeState(input.sourceResumeCursor);
      if (resumeState?.resume === undefined) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkSession",
          issue: `Cannot fork thread '${input.sourceThreadId}' without a durable Claude session id.`,
        });
      }

      const sourceSessionId = resumeState.resume;
      const forked = yield* Effect.tryPromise({
        // Claude files a conversation under the directory it started in. A chat
        // whose directory changed since keeps its conversation filed under the
        // old one, so a miss in the current directory looks everywhere.
        try: () =>
          input.cwd
            ? materializeFork(sourceSessionId, { dir: input.cwd }).catch(() =>
                materializeFork(sourceSessionId),
              )
            : materializeFork(sourceSessionId),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "session/fork",
            detail: `Failed to materialize Claude fork '${input.targetThreadId}' from '${input.sourceThreadId}'.`,
            cause,
          }),
      });
      if (!isUuid(forked.sessionId)) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "forkSession",
          issue: "Claude returned an invalid session id for the materialized fork.",
        });
      }

      const createdAt = yield* nowIso;
      return {
        threadId: input.targetThreadId,
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        status: "closed",
        runtimeMode: input.runtimeMode,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.modelSelection?.model ? { model: input.modelSelection.model } : {}),
        resumeCursor: {
          threadId: input.targetThreadId,
          resume: forked.sessionId,
          turnCount: resumeState.turnCount ?? 0,
          ...(resumeState.effort !== undefined ? { effort: resumeState.effort } : {}),
        },
        createdAt,
        updatedAt: createdAt,
      } satisfies ProviderSession;
    },
  );

  return {
    startSession,
    forkSession,
  };
}

export type ClaudeSessionStartup = ReturnType<typeof makeClaudeSessionStartup>;

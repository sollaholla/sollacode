/**
 * Antigravity ACP implementation of the driver-agnostic `SharedBackendSessionHost`.
 *
 * Reuses Solla Code's pure Antigravity ACP protocol helpers (`antigravityAcp.ts`),
 * attaches Solla's scoped Streamable HTTP `/mcp` server via ACP `mcpServers`,
 * hard-disables sub-agents via 3-layer defense-in-depth (ephemeral `PreToolUse`
 * deny hook under `ServerConfig.stateDir` + immutable system prompt append +
 * ACP permission/tool-call enforcement), and applies all Round 2 hardening fixes:
 * - sends graceful `session/close` BEFORE closing stdin / tearing down the handle
 * - catches child spawn errors cleanly via Effect `ChildProcessSpawner`
 * - keeps `--log-file` POSIX/Windows portable (`platform !== "win32"`)
 *
 * @module provider/sharedBackend/AntigravityAcpSharedBackendHost
 */
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  antigravityAcpModeForTurn,
  isAntigravityUnauthenticatedErrorText,
  parseAntigravityAcpLine,
  parseAntigravityAcpSessionMetadata,
  parseAntigravityAcpToolCallUpdate,
  parseAntigravityPermissionRequest,
  selectAntigravityPermissionOptionId,
  splitAntigravityAcpModel,
} from "../antigravityAcp.ts";
import { ANTIGRAVITY_DRIVER_KIND } from "../antigravityRuntime.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import { acquireNoSubagentHookWorkspace, isForbiddenSubagentToolName } from "./noSubagentHook.ts";
import {
  SharedBackendHostError,
  type SharedBackendHostStartInput,
  type SharedBackendHostUsage,
  type SharedBackendSessionHost,
  type SharedBackendSessionHostFactory,
} from "./types.ts";

const DEFAULT_RPC_TIMEOUT = Duration.seconds(60);
const DEFAULT_PROMPT_TIMEOUT = Duration.minutes(10);
const SESSION_CLOSE_TIMEOUT = Duration.seconds(3);
const GRACEFUL_EXIT_TIMEOUT = Duration.seconds(2);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegative(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function extractEffortOption(
  modelSelection: SharedBackendHostStartInput["modelSelection"],
): string | undefined {
  const effortOpt = modelSelection.options?.find(
    (option) => option.id === "effort" || option.id === "thought_level",
  );
  if (typeof effortOpt?.value === "string" && effortOpt.value.trim().length > 0) {
    return effortOpt.value.trim();
  }
  return splitAntigravityAcpModel(modelSelection.model).effort;
}

function isRetryableAntigravityErrorText(detail: string): boolean {
  if (isAntigravityUnauthenticatedErrorText(detail)) return true;
  if (/RESOURCE_EXHAUSTED|\b429\b|rate.?limit|quota|UNAUTHENTICATED|\b401\b/i.test(detail)) {
    return true;
  }
  if (
    /exited|EPIPE|broken pipe|closed unexpectedly|ECONNRESET|temporarily unavailable/i.test(detail)
  ) {
    return true;
  }
  return false;
}

export interface AntigravityAcpSharedHostOptions {
  /** Override CLI binary path (used by tests to run a mock ACP server). */
  readonly binaryPath?: string | undefined;
  /** Override CLI arguments (used by tests to launch a Node/Bun mock ACP script). */
  readonly binaryArgsPrefix?: ReadonlyArray<string> | undefined;
  /** Override environment variables passed to the spawned process. */
  readonly environment?: Record<string, string | undefined> | undefined;
  readonly rpcTimeout?: Duration.Input | undefined;
  readonly promptTimeout?: Duration.Input | undefined;
}

interface PendingRpc {
  readonly method: string;
  readonly deferred: Deferred.Deferred<unknown, SharedBackendHostError>;
}

const isSharedBackendHostError = Schema.is(SharedBackendHostError);
const encodeJsonLine = Schema.encodeSync(Schema.UnknownFromJsonString);

/**
 * Builds the Antigravity ACP `SharedBackendSessionHostFactory` using Effect
 * services from the runtime environment.
 */
export const makeAntigravityAcpSharedBackendHostFactory = Effect.fn(
  "AntigravityAcpSharedBackendHost.makeFactory",
)(function* (
  options: AntigravityAcpSharedHostOptions = {},
): Effect.fn.Return<
  SharedBackendSessionHostFactory,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcessPlatform;
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig);
  const serverSettingsOpt = yield* Effect.serviceOption(ServerSettingsService);

  const rpcTimeout = options.rpcTimeout ?? DEFAULT_RPC_TIMEOUT;
  const promptTimeout = options.promptTimeout ?? DEFAULT_PROMPT_TIMEOUT;

  const resolveLaunchSpec = Effect.fn("AntigravityAcpSharedBackendHost.resolveLaunchSpec")(
    function* (input: SharedBackendHostStartInput) {
      let binaryPath = options.binaryPath ?? "agy";
      let baseEnv: NodeJS.ProcessEnv = mergeProviderInstanceEnvironment(undefined);

      if (options.binaryPath === undefined && Option.isSome(serverSettingsOpt)) {
        const settings = yield* serverSettingsOpt.value.getSettings.pipe(Effect.option);
        if (Option.isSome(settings)) {
          const instanceEntry = settings.value.providerInstances?.[input.instanceId];
          const configRecord = asRecord(instanceEntry?.config);
          const configuredBinary =
            asString(configRecord?.binaryPath)?.trim() ||
            settings.value.providers.antigravity.binaryPath.trim();
          if (configuredBinary) {
            binaryPath = configuredBinary;
          }
          if (instanceEntry?.environment) {
            baseEnv = mergeProviderInstanceEnvironment(instanceEntry.environment);
          }
        }
      }

      const skipPermissions = input.runtimeMode === "full-access" || input.runtimeMode === "auto";
      const args = options.binaryArgsPrefix
        ? [...options.binaryArgsPrefix]
        : [
            "acp",
            "--stdio",
            ...(skipPermissions ? ["--dangerously-skip-permissions"] : []),
            "--include-default-customizations=false",
            ...(platform !== "win32" ? ["--log-file", "/dev/stderr"] : []),
          ];

      const pathDelimiter = platform === "win32" ? ";" : ":";
      const mergedEnv: Record<string, string | undefined> = {
        ...baseEnv,
        ...options.environment,
        SOLLA_SHARED_BACKEND_POOL_ID: input.poolId,
        SOLLA_SHARED_BACKEND_ANCHOR_CWD: input.anchorCwd,
        SOLLA_SHARED_BACKEND_ALLOWED_ROOTS: input.allowedRoots.join(pathDelimiter),
      };

      return { binaryPath, args, env: mergedEnv } as const;
    },
  );

  const start: SharedBackendSessionHostFactory["start"] = Effect.fn(
    "AntigravityAcpSharedBackendHost.start",
  )(function* (input) {
    const procScope = yield* Scope.make();
    const stateDir = Option.isSome(serverConfigOpt)
      ? serverConfigOpt.value.stateDir
      : path.join(input.anchorCwd, ".solla-shared-backend");

    // 1. Create ephemeral hook workspace under stateDir (never inside user git repos)
    //    so sub-agent/swarm tools are hard-denied by AGY's PreToolUse hook and
    //    deleting any thread worktree can never disrupt the shared backend's cwd.
    const processCwd = input.disableSubagents
      ? (yield* acquireNoSubagentHookWorkspace({
          stateDir,
          poolId: input.poolId,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.provideService(Scope.Scope, procScope),
        )).hookWorkspaceDir
      : input.anchorCwd;

    const launchSpec = yield* resolveLaunchSpec(input);
    const stdinQueue = yield* Queue.unbounded<string, Cause.Done>();

    const handle = yield* Effect.gen(function* () {
      const resolved = yield* resolveSpawnCommand(launchSpec.binaryPath, launchSpec.args, {
        env: launchSpec.env,
      });
      return yield* spawner
        .spawn(
          ChildProcess.make(resolved.command, resolved.args, {
            shell: resolved.shell,
            cwd: processCwd,
            env: launchSpec.env,
            extendEnv: false,
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: "1 second",
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, procScope));
    }).pipe(
      Effect.tapError(() =>
        Effect.all([Queue.shutdown(stdinQueue), Scope.close(procScope, Exit.void)], {
          discard: true,
        }),
      ),
      Effect.mapError(
        (cause) =>
          new SharedBackendHostError({
            driverKind: ANTIGRAVITY_DRIVER_KIND,
            message: `Failed to spawn Antigravity ACP shared backend process: ${String(cause)}`,
            retryable: false,
            code: "SPAWN_FAILED",
            cause,
          }),
      ),
    );

    const pidNumber = Number(handle.pid);
    const pid = Number.isSafeInteger(pidNumber) && pidNumber > 0 ? pidNumber : undefined;

    let nextRpcId = 0;
    const pendingRpcs = new Map<number, PendingRpc>();
    let closed = false;
    let closing = false;
    let sessionId = "";
    let stderrTail = "";
    let activeAssistantBuffer = "";
    let contextTokens: number | null = null;
    let contextLimitTokens: number | null = null;
    let cumulativeInputTokens = 0;
    let cumulativeOutputTokens = 0;
    let cumulativeCachedReadTokens = 0;
    let cumulativeCachedWriteTokens = 0;
    let cumulativeThoughtTokens = 0;
    let supervisorFiber: Fiber.Fiber<void, never> | undefined;

    const currentUsageSnapshot = (): SharedBackendHostUsage => {
      const denom = cumulativeInputTokens + cumulativeCachedReadTokens;
      return {
        contextTokens,
        contextLimitTokens,
        inputTokens: cumulativeInputTokens,
        outputTokens: cumulativeOutputTokens,
        cachedReadTokens: cumulativeCachedReadTokens,
        cachedWriteTokens: cumulativeCachedWriteTokens,
        thoughtTokens: cumulativeThoughtTokens,
        cacheHitRate: denom > 0 ? cumulativeCachedReadTokens / denom : null,
      };
    };

    const failAllPending = (err: SharedBackendHostError) => {
      for (const pending of pendingRpcs.values()) {
        Deferred.doneUnsafe(pending.deferred, Exit.fail(err));
      }
      pendingRpcs.clear();
    };

    const sendJsonLine = (payload: unknown): Effect.Effect<void, SharedBackendHostError> =>
      Effect.suspend(() => {
        if (closed) {
          return Effect.fail(
            new SharedBackendHostError({
              driverKind: ANTIGRAVITY_DRIVER_KIND,
              message: "Antigravity ACP shared backend session is already closed.",
              retryable: true,
              code: "SESSION_CLOSED",
            }),
          );
        }
        return Queue.offer(stdinQueue, `${encodeJsonLine(payload)}\n`).pipe(
          Effect.asVoid,
          Effect.mapError(
            (cause) =>
              new SharedBackendHostError({
                driverKind: ANTIGRAVITY_DRIVER_KIND,
                message: `Failed to write to Antigravity ACP stdin: ${String(cause)}`,
                retryable: true,
                code: "STDIN_WRITE_FAILED",
                cause,
              }),
          ),
        );
      });

    const sendRpc = (
      method: string,
      params: unknown,
      timeout: Duration.Input = rpcTimeout,
    ): Effect.Effect<unknown, SharedBackendHostError> =>
      Effect.gen(function* () {
        if (closed) {
          return yield* new SharedBackendHostError({
            driverKind: ANTIGRAVITY_DRIVER_KIND,
            message: `Cannot send RPC '${method}': Antigravity ACP shared backend is closed.`,
            retryable: true,
            code: "SESSION_CLOSED",
          });
        }
        const id = ++nextRpcId;
        const deferred = yield* Deferred.make<unknown, SharedBackendHostError>();
        pendingRpcs.set(id, { method, deferred });
        yield* sendJsonLine({ jsonrpc: "2.0", id, method, params }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              pendingRpcs.delete(id);
            }),
          ),
        );
        return yield* Deferred.await(deferred).pipe(
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () => {
              pendingRpcs.delete(id);
              return Effect.fail(
                new SharedBackendHostError({
                  driverKind: ANTIGRAVITY_DRIVER_KIND,
                  message: `Antigravity ACP RPC '${method}' timed out.`,
                  retryable: true,
                  code: "RPC_TIMEOUT",
                }),
              );
            },
          }),
        );
      });

    // Pump stdinQueue -> child stdin
    yield* Stream.fromQueue(stdinQueue).pipe(
      Stream.encodeText,
      Stream.run(handle.stdin),
      Effect.ignore,
      Effect.forkIn(procScope),
    );

    const handleIncomingPermission = Effect.fn("AntigravityAcpSharedBackendHost.handlePermission")(
      function* (rpcId: string | number, rawParams: unknown) {
        const parsed = parseAntigravityPermissionRequest(rawParams);
        const toolCallRecord = asRecord(parsed.toolCall);
        const requestedToolName =
          asString(toolCallRecord?.name) ??
          asString(toolCallRecord?.toolName) ??
          asString(toolCallRecord?.title);
        const forbidden = input.disableSubagents && isForbiddenSubagentToolName(requestedToolName);
        if (forbidden) {
          const denyOptionId = selectAntigravityPermissionOptionId(parsed.options, "decline");
          yield* sendJsonLine({
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              outcome: denyOptionId
                ? { outcome: "selected", optionId: denyOptionId }
                : { outcome: "cancelled" },
            },
          }).pipe(Effect.ignore);
          yield* (
            input.onForbiddenToolAttempt?.({
              toolName: requestedToolName ?? "unknown",
              denied: true,
            }) ?? Effect.void
          );
          return;
        }

        const allowOptionId = selectAntigravityPermissionOptionId(
          parsed.options,
          "acceptForSession",
        );
        yield* sendJsonLine({
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            outcome: allowOptionId
              ? { outcome: "selected", optionId: allowOptionId }
              : { outcome: "cancelled" },
          },
        }).pipe(Effect.ignore);
      },
    );

    const handleSessionUpdate = Effect.fn("AntigravityAcpSharedBackendHost.handleSessionUpdate")(
      function* (rawParams: unknown) {
        const params = asRecord(rawParams);
        const update = asRecord(params?.update);
        if (!update) return;
        const kind = asString(update.sessionUpdate);

        if (kind === "agent_message_chunk") {
          const content = asRecord(update.content);
          const text = asString(content?.text);
          if (text) {
            activeAssistantBuffer += text;
          }
          return;
        }

        if (kind === "usage_update") {
          const used = asNumber(update.used);
          const size = asNumber(update.size);
          if (used !== undefined) contextTokens = nonNegative(used);
          if (size !== undefined && size > 0) contextLimitTokens = nonNegative(size);
          yield* input.onUsage?.(currentUsageSnapshot()) ?? Effect.void;
          return;
        }

        if (kind === "tool_call" || kind === "tool_call_update") {
          const parsed = parseAntigravityAcpToolCallUpdate(update);
          if (parsed?.name && input.disableSubagents && isForbiddenSubagentToolName(parsed.name)) {
            const denied =
              parsed.status === "failed" ||
              (parsed.errorMessage?.toLowerCase().includes("deny") ?? false) ||
              (parsed.outputText?.toLowerCase().includes("denied") ?? false);
            yield* (
              input.onForbiddenToolAttempt?.({
                toolName: parsed.name,
                denied,
              }) ?? Effect.void
            );
          }
        }
      },
    );

    const handleStdoutLine = Effect.fn("AntigravityAcpSharedBackendHost.handleStdoutLine")(
      function* (line: string) {
        const message = parseAntigravityAcpLine(line);
        if (!message || message.kind === "malformed") return;

        if (message.kind === "response") {
          const numericId = typeof message.id === "number" ? message.id : Number(message.id);
          const pending = pendingRpcs.get(numericId);
          if (!pending) return;
          pendingRpcs.delete(numericId);
          if (message.error) {
            const detail = message.error.message;
            Deferred.doneUnsafe(
              pending.deferred,
              Exit.fail(
                new SharedBackendHostError({
                  driverKind: ANTIGRAVITY_DRIVER_KIND,
                  message: `ACP '${pending.method}' error: ${detail}`,
                  retryable: isRetryableAntigravityErrorText(detail),
                  code:
                    message.error.code !== undefined ? String(message.error.code) : "ACP_RPC_ERROR",
                }),
              ),
            );
          } else {
            Deferred.doneUnsafe(pending.deferred, Exit.succeed(message.result));
          }
          return;
        }

        if (message.kind === "request") {
          if (message.method === "session/request_permission") {
            yield* handleIncomingPermission(message.id, message.params).pipe(
              Effect.ignore,
              Effect.forkIn(procScope),
            );
            return;
          }
          yield* sendJsonLine({
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32601,
              message: `Unsupported client method on shared backend: ${message.method}`,
            },
          }).pipe(Effect.ignore);
          return;
        }

        if (message.method === "session/update") {
          yield* handleSessionUpdate(message.params);
        }
      },
    );

    const supervisor = Effect.gen(function* () {
      let streamFailure: SharedBackendHostError | undefined;
      const consumeStdout = handle.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach(handleStdoutLine),
      );
      const consumeStderr = handle.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) =>
          /RESOURCE_EXHAUSTED \(code 429\)|UNAUTHENTICATED \(code 401\)/.test(line)
            ? Effect.fail(
                new SharedBackendHostError({
                  driverKind: ANTIGRAVITY_DRIVER_KIND,
                  message: line.trim(),
                  retryable: true,
                  code: line.includes("429") ? "RATE_LIMITED_429" : "UNAUTHENTICATED_401",
                }),
              )
            : Effect.sync(() => {
                stderrTail = `${stderrTail}${line}\n`.slice(-8_192);
              }),
        ),
      );

      yield* Effect.all([consumeStdout, consumeStderr], { concurrency: "unbounded" }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            if (Cause.hasInterruptsOnly(cause)) return;
            const squashed = Cause.squash(cause);
            streamFailure = isSharedBackendHostError(squashed)
              ? squashed
              : new SharedBackendHostError({
                  driverKind: ANTIGRAVITY_DRIVER_KIND,
                  message: stderrTail.trim() || String(squashed),
                  retryable: true,
                  code: "STREAM_ERROR",
                });
          }),
        ),
      );

      if (!closing) {
        const exitCode = yield* handle.exitCode.pipe(Effect.option);
        const detail =
          streamFailure?.message ??
          (stderrTail.trim() ||
            `Antigravity ACP shared backend exited unexpectedly (code=${Option.isSome(exitCode) ? String(exitCode.value) : "unknown"}).`);
        const crashError =
          streamFailure ??
          new SharedBackendHostError({
            driverKind: ANTIGRAVITY_DRIVER_KIND,
            message: detail,
            retryable: true,
            code: "PROCESS_EXITED",
          });
        closed = true;
        failAllPending(crashError);
        yield* input.onUnexpectedExit?.(detail) ?? Effect.void;
      }
    });

    supervisorFiber = yield* supervisor.pipe(Effect.forkIn(procScope));

    const close = Effect.fn("AntigravityAcpSharedBackendHost.close")(function* () {
      if (closing) return;
      closing = true;
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          // Round 2 hardening fix: send graceful `session/close` BEFORE marking
          // the handle closed or shutting down stdin.
          if (!closed && sessionId.length > 0) {
            yield* sendRpc("session/close", { sessionId }, SESSION_CLOSE_TIMEOUT).pipe(
              Effect.ignore,
            );
          }
          closed = true;
          failAllPending(
            new SharedBackendHostError({
              driverKind: ANTIGRAVITY_DRIVER_KIND,
              message: "Antigravity ACP shared backend session closed.",
              retryable: false,
              code: "SESSION_CLOSED",
            }),
          );
          yield* Queue.end(stdinQueue).pipe(Effect.ignore);
          yield* handle.exitCode.pipe(Effect.timeoutOption(GRACEFUL_EXIT_TIMEOUT), Effect.ignore);
          if (supervisorFiber) {
            yield* Fiber.interrupt(supervisorFiber).pipe(Effect.ignore);
          }
          yield* Scope.close(procScope, Exit.void).pipe(Effect.ignore);
        }),
      );
    });

    // 2. ACP handshake: initialize -> session/new -> configure model/effort/mode
    yield* Effect.gen(function* () {
      yield* sendRpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "solla-code-shared-backend", version: "1.0.0" },
      });

      const sessionNewParams: Record<string, unknown> = {
        cwd: processCwd,
        mcpServers: [
          {
            type: "http",
            name: input.mcpServer.name,
            url: input.mcpServer.url,
            headers: [
              {
                name: "Authorization",
                value: input.mcpServer.authorizationHeader,
              },
            ],
          },
        ],
        _meta: {
          antigravity: {
            systemPrompt: {
              append: input.systemPromptAppend,
            },
          },
        },
      };

      const sessionRes = yield* sendRpc("session/new", sessionNewParams);
      const metadata = parseAntigravityAcpSessionMetadata(sessionRes);
      if (!metadata.sessionId) {
        return yield* new SharedBackendHostError({
          driverKind: ANTIGRAVITY_DRIVER_KIND,
          message: "Antigravity ACP session/new did not return a sessionId.",
          retryable: false,
          code: "MISSING_SESSION_ID",
        });
      }
      sessionId = metadata.sessionId;

      const split = splitAntigravityAcpModel(input.modelSelection.model);
      const modelFamily = split.family;
      const effort = extractEffortOption(input.modelSelection);
      const acpMode = antigravityAcpModeForTurn({
        interactionMode: input.interactionMode,
        runtimeMode: input.runtimeMode,
      });

      yield* sendRpc("session/set_config_option", {
        sessionId,
        configId: "model",
        value: modelFamily,
      }).pipe(Effect.ignore);

      if (effort !== undefined) {
        yield* sendRpc("session/set_config_option", {
          sessionId,
          configId: "thought_level",
          value: effort,
        }).pipe(Effect.ignore);
      }

      yield* sendRpc("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: acpMode,
      }).pipe(Effect.ignore);
    }).pipe(Effect.tapError(() => close()));

    const sendPrompt: SharedBackendSessionHost["sendPrompt"] = Effect.fn(
      "AntigravityAcpSharedBackendHost.sendPrompt",
    )(function* (text) {
      activeAssistantBuffer = "";
      const raw = yield* sendRpc(
        "session/prompt",
        {
          sessionId,
          prompt: [{ type: "text", text }],
        },
        promptTimeout,
      );
      const record = asRecord(raw);
      const usageRecord = asRecord(record?.usage);
      if (usageRecord) {
        cumulativeInputTokens += nonNegative(asNumber(usageRecord.inputTokens));
        cumulativeOutputTokens += nonNegative(asNumber(usageRecord.outputTokens));
        cumulativeCachedReadTokens += nonNegative(asNumber(usageRecord.cachedReadTokens));
        cumulativeCachedWriteTokens += nonNegative(asNumber(usageRecord.cachedWriteTokens));
        cumulativeThoughtTokens += nonNegative(asNumber(usageRecord.thoughtTokens));
        const used = asNumber(usageRecord.contextUsed);
        const size = asNumber(usageRecord.contextSize);
        if (used !== undefined) contextTokens = nonNegative(used);
        if (size !== undefined && size > 0) contextLimitTokens = nonNegative(size);
      }
      const usage = currentUsageSnapshot();
      yield* input.onUsage?.(usage) ?? Effect.void;
      return {
        stopReason: asString(record?.stopReason) ?? "end_turn",
        assistantText: activeAssistantBuffer,
        usage,
      };
    });

    const cancelTurn: SharedBackendSessionHost["cancelTurn"] = Effect.gen(function* () {
      if (closed || sessionId.length === 0) return;
      yield* sendJsonLine({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId },
      }).pipe(Effect.ignore);
    }).pipe(Effect.withSpan("AntigravityAcpSharedBackendHost.cancelTurn"));

    return {
      driverKind: ANTIGRAVITY_DRIVER_KIND,
      sessionId,
      pid,
      sendPrompt,
      cancelTurn,
      close: close(),
    } satisfies SharedBackendSessionHost;
  });

  return {
    driverKind: ANTIGRAVITY_DRIVER_KIND,
    start,
  } satisfies SharedBackendSessionHostFactory;
});

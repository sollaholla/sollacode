import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import type * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import {
  extractModelConfigId,
  parseSessionModeState,
  waitForSessionLoadReplayIdle,
  type AcpSessionModeState,
  type SessionLoadGate,
} from "../AcpRuntimeModel.ts";
import { sessionConfigOptionsFromSetup } from "./configOptions.ts";
import {
  defaultSessionLoadReplayIdleGap,
  defaultSessionLoadTimeout,
  type AcpSessionRequestLogEvent,
  type AcpSessionRuntimeOptions,
  type AcpSessionRuntimeStartResult,
  type AcpStartState,
  type AcpStartedState,
  type RunLoggedRequest,
} from "./types.ts";

function mcpServerTransport(server: EffectAcpSchema.McpServer): "http" | "sse" | "stdio" {
  return "type" in server ? server.type : "stdio";
}

const resolveSessionMcpServers = (input: {
  readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly agentCapabilities: EffectAcpSchema.AgentCapabilities | undefined;
  readonly filterMcpServers: AcpSessionRuntimeOptions["filterMcpServers"];
}): Effect.Effect<ReadonlyArray<EffectAcpSchema.McpServer>> =>
  Effect.gen(function* () {
    const next = input.filterMcpServers
      ? input.filterMcpServers(input.servers, input.agentCapabilities)
      : input.servers;
    for (const server of input.servers) {
      if (next.includes(server)) {
        continue;
      }
      const transport = mcpServerTransport(server);
      yield* Effect.logWarning(
        `Dropping ACP MCP server because the agent did not advertise ${transport} transport support.`,
        { name: server.name, transport },
      );
    }
    return next;
  });

export function makeRpcHelpers(options: Pick<AcpSessionRuntimeOptions, "requestLogger">) {
  const logRequest = (event: AcpSessionRequestLogEvent) =>
    options.requestLogger ? options.requestLogger(event) : Effect.void;

  const withOptionalRpcTimeout = <A>(
    method: string,
    timeout: Duration.Input | undefined,
    effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
  ): Effect.Effect<A, EffectAcpErrors.AcpError> => {
    if (timeout === undefined) {
      return effect;
    }
    return effect.pipe(
      Effect.timeoutOption(Duration.fromInputUnsafe(timeout)),
      Effect.flatMap((result) =>
        Option.match(result, {
          onNone: () =>
            Effect.fail(
              new EffectAcpErrors.AcpTransportError({
                operation: "call-rpc",
                method,
                detail: `${method} timed out waiting for RPC response`,
                cause: undefined,
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );
  };

  const runLoggedRequest: RunLoggedRequest = (method, payload, effect) =>
    logRequest({ method, payload, status: "started" }).pipe(
      Effect.flatMap(() =>
        effect.pipe(
          Effect.tap((result) =>
            logRequest({
              method,
              payload,
              status: "succeeded",
              result,
            }),
          ),
          Effect.onError((cause) =>
            logRequest({
              method,
              payload,
              status: "failed",
              cause,
            }),
          ),
        ),
      ),
    );

  return {
    logRequest,
    withOptionalRpcTimeout,
    runLoggedRequest,
  };
}

export function makeSessionStarter(deps: {
  readonly options: AcpSessionRuntimeOptions;
  readonly acp: EffectAcpClient.AcpClient["Service"];
  readonly runtimeScope: Scope.Scope;
  readonly startStateRef: Ref.Ref<AcpStartState>;
  readonly modeStateRef: Ref.Ref<AcpSessionModeState | undefined>;
  readonly configOptionsRef: Ref.Ref<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
  readonly sessionLoadGateRef: Ref.Ref<Option.Option<SessionLoadGate>>;
  readonly logRequest: (event: AcpSessionRequestLogEvent) => Effect.Effect<void, never>;
  readonly withOptionalRpcTimeout: <A>(
    method: string,
    timeout: Duration.Input | undefined,
    effect: Effect.Effect<A, EffectAcpErrors.AcpError>,
  ) => Effect.Effect<A, EffectAcpErrors.AcpError>;
  readonly runLoggedRequest: RunLoggedRequest;
}) {
  const {
    options,
    acp,
    runtimeScope,
    startStateRef,
    modeStateRef,
    configOptionsRef,
    sessionLoadGateRef,
    logRequest,
    withOptionalRpcTimeout,
    runLoggedRequest,
  } = deps;

  const initializeClientCapabilities = {
    fs: {
      readTextFile: false,
      writeTextFile: false,
      ...options.clientCapabilities?.fs,
    },
    terminal: options.clientCapabilities?.terminal ?? false,
    ...(options.clientCapabilities?.auth ? { auth: options.clientCapabilities.auth } : {}),
    ...(options.clientCapabilities?.elicitation
      ? { elicitation: options.clientCapabilities.elicitation }
      : {}),
    ...(options.clientCapabilities?._meta ? { _meta: options.clientCapabilities._meta } : {}),
  } satisfies NonNullable<EffectAcpSchema.InitializeRequest["clientCapabilities"]>;

  const startOnce = Effect.gen(function* () {
    const initializePayload = {
      protocolVersion: 1,
      clientCapabilities: initializeClientCapabilities,
      clientInfo: options.clientInfo,
    } satisfies EffectAcpSchema.InitializeRequest;

    const initializeResult = yield* runLoggedRequest(
      "initialize",
      initializePayload,
      acp.agent.initialize(initializePayload),
    );

    const authenticatePayload = {
      methodId: options.resolveAuthMethodId?.(initializeResult) ?? options.authMethodId,
      ...(options.authenticateMeta ? { _meta: options.authenticateMeta } : {}),
    } satisfies EffectAcpSchema.AuthenticateRequest;

    const authenticateResult = yield* runLoggedRequest(
      "authenticate",
      authenticatePayload,
      withOptionalRpcTimeout(
        "authenticate",
        options.authenticateTimeout,
        acp.agent.authenticate(authenticatePayload),
      ),
    );

    if (options.createSession === false) {
      return {
        sessionId: "",
        initializeResult,
        authenticateResult,
        sessionSetupResult: { sessionId: "" },
        modelConfigId: undefined,
      } satisfies AcpSessionRuntimeStartResult;
    }

    const mcpServers = yield* resolveSessionMcpServers({
      servers: options.mcpServers ?? [],
      agentCapabilities: initializeResult.agentCapabilities,
      filterMcpServers: options.filterMcpServers,
    });

    let sessionId: string;
    let sessionSetupResult:
      | EffectAcpSchema.LoadSessionResponse
      | EffectAcpSchema.NewSessionResponse
      | EffectAcpSchema.ResumeSessionResponse
      | EffectAcpSchema.ForkSessionResponse;
    if (options.forkSessionId) {
      const forkPayload = {
        sessionId: options.forkSessionId,
        cwd: options.cwd,
        mcpServers,
      } satisfies EffectAcpSchema.ForkSessionRequest;
      const forked = yield* runLoggedRequest(
        "session/fork",
        forkPayload,
        withOptionalRpcTimeout(
          "session/fork",
          options.sessionCreateTimeout,
          acp.agent.forkSession(forkPayload),
        ),
      );
      sessionId = forked.sessionId;
      sessionSetupResult = forked;
    } else if (options.resumeSessionId) {
      const loadPayload = {
        sessionId: options.resumeSessionId,
        cwd: options.cwd,
        mcpServers,
      } satisfies EffectAcpSchema.LoadSessionRequest;
      const sessionLoadTimeout = Duration.fromInputUnsafe(
        options.sessionLoadTimeout ?? defaultSessionLoadTimeout,
      );
      const sessionLoadReplayIdleGap = Duration.fromInputUnsafe(
        options.sessionLoadReplayIdleGap ?? defaultSessionLoadReplayIdleGap,
      );

      yield* Ref.set(
        sessionLoadGateRef,
        Option.some({
          active: true,
          lastActivityAtMillis: undefined,
          idleGap: sessionLoadReplayIdleGap,
          initializeResult,
        }),
      );

      sessionId = options.resumeSessionId;
      sessionSetupResult = yield* Effect.gen(function* () {
        yield* logRequest({
          method: "session/load",
          payload: loadPayload,
          status: "started",
        });

        const idleFiber = yield* waitForSessionLoadReplayIdle({
          gateRef: sessionLoadGateRef,
        }).pipe(Effect.forkIn(runtimeScope));
        const loaded = yield* Effect.raceFirst(
          acp.agent.loadSession(loadPayload),
          Fiber.join(idleFiber),
        ).pipe(
          Effect.ensuring(Fiber.interrupt(idleFiber).pipe(Effect.ignore)),
          Effect.timeoutOption(sessionLoadTimeout),
          Effect.flatMap((result) =>
            Option.match(result, {
              onNone: () =>
                Effect.fail(
                  new EffectAcpErrors.AcpTransportError({
                    operation: "call-rpc",
                    method: "session/load",
                    detail: "session/load timed out waiting for RPC response or replay idle gap",
                    cause: undefined,
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
          Effect.tap((result) =>
            logRequest({
              method: "session/load",
              payload: loadPayload,
              status: "succeeded",
              result,
            }),
          ),
          Effect.onError((cause) =>
            logRequest({
              method: "session/load",
              payload: loadPayload,
              status: "failed",
              cause,
            }),
          ),
        );

        return loaded;
      }).pipe(Effect.ensuring(Ref.set(sessionLoadGateRef, Option.none())));
    } else {
      const createPayload = {
        cwd: options.cwd,
        mcpServers,
      } satisfies EffectAcpSchema.NewSessionRequest;
      const created = yield* runLoggedRequest(
        "session/new",
        createPayload,
        withOptionalRpcTimeout(
          "session/new",
          options.sessionCreateTimeout,
          acp.agent.createSession(createPayload),
        ),
      );
      sessionId = created.sessionId;
      sessionSetupResult = created;
    }

    yield* Ref.set(modeStateRef, parseSessionModeState(sessionSetupResult));
    yield* Ref.set(configOptionsRef, sessionConfigOptionsFromSetup(sessionSetupResult));

    const nextState = {
      sessionId,
      initializeResult,
      authenticateResult,
      sessionSetupResult,
      modelConfigId: extractModelConfigId(sessionSetupResult),
    } satisfies AcpStartedState;
    return nextState;
  });

  const start = Effect.gen(function* () {
    const deferred = yield* Deferred.make<AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>();
    const effect = yield* Ref.modify(startStateRef, (state) => {
      switch (state._tag) {
        case "Started":
          return [Effect.succeed(state.result), state] as const;
        case "Starting":
          return [Deferred.await(state.deferred), state] as const;
        case "NotStarted":
          return [
            startOnce.pipe(
              Effect.tap((result) =>
                Ref.set(startStateRef, { _tag: "Started", result }).pipe(
                  Effect.andThen(Deferred.succeed(deferred, result)),
                ),
              ),
              Effect.onError((cause) =>
                Deferred.failCause(deferred, cause).pipe(
                  Effect.andThen(Ref.set(startStateRef, { _tag: "NotStarted" })),
                ),
              ),
            ),
            { _tag: "Starting", deferred } satisfies AcpStartState,
          ] as const;
      }
    });
    return yield* effect;
  });

  return { start };
}

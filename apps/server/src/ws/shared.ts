import {
  AuthOrchestrationOperateScope,
  CommandId,
  EnvironmentAuthorizationError,
  EventId,
  OrchestrationDispatchCommandError,
  WsRpcGroup,
  type AuthEnvironmentScope,
  type AuthSessionId,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { type Rpc, RpcGroup, RpcSchema } from "effect/unstable/rpc";
import type { SqlClient } from "effect/unstable/sql/SqlClient";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import type * as ServerConfig from "../config.ts";
import {
  observeRpcEffect as instrumentRpcEffect,
  observeRpcStream as instrumentRpcStream,
  observeRpcStreamEffect as instrumentRpcStreamEffect,
} from "../observability/RpcInstrumentation.ts";
import type * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import type * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import type { ProjectFaviconResolver } from "../project/ProjectFaviconResolver.ts";
import type * as TraceDiagnostics from "../diagnostics/TraceDiagnostics.ts";
import type { AgentCalls } from "../vm/AgentCalls.ts";
import type * as VmAgentWorkspace from "../vm/VmAgentWorkspace.ts";
import type * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

export const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);

export type WsRpc = RpcGroup.Rpcs<typeof WsRpcGroup>;
export type RpcNamespace<Tag = WsRpc["_tag"]> = Tag extends `${infer Namespace}.${string}`
  ? Namespace
  : never;

export type HandlerServices =
  | AgentCalls
  | Crypto.Crypto
  | FileSystem.FileSystem
  | OrchestrationEngine.OrchestrationEngineService
  | Path.Path
  | ProjectFaviconResolver
  | ProjectionSnapshotQuery.ProjectionSnapshotQuery
  | Scope.Scope
  | ServerConfig.ServerConfig
  | ServerSecretStore
  | SqlClient
  | TraceDiagnostics.TraceDiagnostics
  | VmAgentStore
  | VmAgentWorkspace.VmAgentWorkspace
  | WorkspacePaths.WorkspacePaths;

export type WsHandlerSet<Definition extends WsRpc> = {
  readonly [Method in Definition as Method["_tag"]]: Rpc.ToHandlerFn<Method, HandlerServices>;
};

export function rpcGroupFor<const Namespace extends RpcNamespace>(
  ...namespaces: ReadonlyArray<Namespace>
) {
  const definitions = Array.from(WsRpcGroup.requests.values()).filter(
    (rpc): rpc is Extract<WsRpc, { readonly _tag: `${Namespace}.${string}` }> =>
      namespaces.some((namespace) => rpc._tag.startsWith(`${namespace}.`)),
  );
  return RpcGroup.make(...definitions);
}

// Keep the handler dependency calculation bounded as the RPC catalog grows.
// This only groups handler registration; clients still use the full wire protocol.
export const agentRpcGroup = rpcGroupFor("vmAgent", "agentMode", "messages");
export const previewRpcGroup = rpcGroupFor(
  "preview",
  "previewAccounts",
  "previewCredentials",
  "previewPasskeys",
  "previewAutomation",
  "remoteControl",
  "hostApproval",
);
export const orchestrationRpcGroup = rpcGroupFor("orchestration");
export const sharedBackendRpcGroup = rpcGroupFor("sharedBackend");
export const vibeRpcGroup = rpcGroupFor("vibe");
export const workspaceRpcGroup = rpcGroupFor(
  "projects",
  "filesystem",
  "threadArtifacts",
  "terminal",
  "vcs",
  "git",
  "sourceControl",
  "code",
  "shell",
  "review",
  "assets",
);
export const serverRpcGroup = WsRpcGroup.omit(
  ...Array.from(agentRpcGroup.requests.values(), (rpc) => rpc._tag),
  ...Array.from(previewRpcGroup.requests.values(), (rpc) => rpc._tag),
  ...Array.from(orchestrationRpcGroup.requests.values(), (rpc) => rpc._tag),
  ...Array.from(sharedBackendRpcGroup.requests.values(), (rpc) => rpc._tag),
  ...Array.from(vibeRpcGroup.requests.values(), (rpc) => rpc._tag),
  ...Array.from(workspaceRpcGroup.requests.values(), (rpc) => rpc._tag),
);

export type AgentWsHandlers = WsHandlerSet<RpcGroup.Rpcs<typeof agentRpcGroup>>;
export type PreviewWsHandlers = WsHandlerSet<RpcGroup.Rpcs<typeof previewRpcGroup>>;
export type OrchestrationWsHandlers = WsHandlerSet<RpcGroup.Rpcs<typeof orchestrationRpcGroup>>;
export type SharedBackendWsHandlers = WsHandlerSet<RpcGroup.Rpcs<typeof sharedBackendRpcGroup>>;
export type VibeWsHandlers = WsHandlerSet<RpcGroup.Rpcs<typeof vibeRpcGroup>>;
export type WorkspaceWsHandlers = WsHandlerSet<RpcGroup.Rpcs<typeof workspaceRpcGroup>>;
export type ServerWsHandlers = WsHandlerSet<RpcGroup.Rpcs<typeof serverRpcGroup>>;

export interface WsRpcSessionContext {
  readonly currentSession: EnvironmentAuth.AuthenticatedSession;
  readonly currentSessionId: AuthSessionId;
  readonly isLocalDesktopSession: boolean;
  readonly authorizeEffect: <A, E, R>(
    requiredScope: AuthEnvironmentScope,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | EnvironmentAuthorizationError, R>;
  readonly authorizeStream: <A, E, R>(
    requiredScope: AuthEnvironmentScope,
    stream: Stream.Stream<A, E, R>,
  ) => Stream.Stream<A, E | EnvironmentAuthorizationError, R>;
  readonly authorizeDesktopHostEffect: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | EnvironmentAuthorizationError, R>;
  readonly observeRpcEffect: <A, E, R>(
    method: string,
    effect: Effect.Effect<A, E, R>,
    traceAttributes?: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<A, E | EnvironmentAuthorizationError, R>;
  readonly observeRpcStream: <A, E, R>(
    method: string,
    stream: Stream.Stream<A, E, R>,
    traceAttributes?: Readonly<Record<string, unknown>>,
  ) => Stream.Stream<A, E | EnvironmentAuthorizationError, R>;
  readonly observeRpcStreamEffect: <A, StreamError, StreamContext, EffectError, EffectContext>(
    method: string,
    effect: Effect.Effect<Stream.Stream<A, StreamError, StreamContext>, EffectError, EffectContext>,
    traceAttributes?: Readonly<Record<string, unknown>>,
  ) => Stream.Stream<
    A,
    StreamError | EffectError | EnvironmentAuthorizationError,
    StreamContext | EffectContext
  >;
  readonly toDispatchCommandError: (
    cause: unknown,
    fallbackMessage: string,
  ) => OrchestrationDispatchCommandError;
  readonly randomUUID: Effect.Effect<string, OrchestrationDispatchCommandError>;
  readonly serverEventId: Effect.Effect<EventId, OrchestrationDispatchCommandError>;
  readonly serverCommandId: (
    tag: string,
  ) => Effect.Effect<CommandId, OrchestrationDispatchCommandError>;
}

/**
 * Structural scope enforcement wrapper applied to every registered WS RPC
 * handler map. Guarantees `requiredScopeForRpcMethod(method)` is checked before
 * executing any handler (unary Effect or Stream) even if an individual handler
 * omits `observeRpcEffect` / `observeRpcStream`.
 */
export function enforceRpcGroupScopes<H extends Record<string, unknown>>(
  ctx: WsRpcSessionContext,
  handlers: H,
): H {
  const guarded: Record<string, unknown> = {};
  for (const [method, handler] of Object.entries(handlers)) {
    const rpc = WsRpcGroup.requests.get(method);
    const requiredScope = requiredScopeForRpcMethod(method);
    const isStream = rpc !== undefined && RpcSchema.isStreamSchema(rpc.successSchema);
    guarded[method] = (...args: ReadonlyArray<unknown>) => {
      if (!ctx.currentSession.scopes.includes(requiredScope)) {
        const error = new EnvironmentAuthorizationError({
          message: `The authenticated token is missing required scope: ${requiredScope}.`,
          requiredScope,
        });
        return isStream ? Stream.fail(error) : Effect.fail(error);
      }
      return (handler as (...callArgs: ReadonlyArray<unknown>) => unknown)(...args);
    };
  }
  return guarded as H;
}

export const makeWsRpcSessionContext = (
  currentSession: EnvironmentAuth.AuthenticatedSession,
): Effect.Effect<WsRpcSessionContext, never, Crypto.Crypto> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const currentSessionId = currentSession.sessionId;
    const authorizationError = (requiredScope: AuthEnvironmentScope) =>
      new EnvironmentAuthorizationError({
        message: `The authenticated token is missing required scope: ${requiredScope}.`,
        requiredScope,
      });
    const authorizeEffect = <A, E, R>(
      requiredScope: AuthEnvironmentScope,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | EnvironmentAuthorizationError, R> =>
      currentSession.scopes.includes(requiredScope)
        ? effect
        : Effect.fail(authorizationError(requiredScope));
    const authorizeStream = <A, E, R>(
      requiredScope: AuthEnvironmentScope,
      stream: Stream.Stream<A, E, R>,
    ): Stream.Stream<A, E | EnvironmentAuthorizationError, R> =>
      currentSession.scopes.includes(requiredScope)
        ? stream
        : Stream.fail(authorizationError(requiredScope));
    // The Solla Code desktop app talking to its own backend over the trusted
    // bootstrap channel, as opposed to any paired client.
    const isLocalDesktopSession =
      currentSession.subject === "desktop-bootstrap" &&
      currentSession.method === "bearer-access-token";
    const authorizeDesktopHostEffect = <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | EnvironmentAuthorizationError, R> =>
      isLocalDesktopSession
        ? effect
        : Effect.fail(
            new EnvironmentAuthorizationError({
              message:
                "Remote-control host operations are only available to the local Solla Code desktop app.",
              requiredScope: AuthOrchestrationOperateScope,
            }),
          );
    const observeRpcEffect: WsRpcSessionContext["observeRpcEffect"] = (
      method,
      effect,
      traceAttributes,
    ) =>
      instrumentRpcEffect(
        method,
        authorizeEffect(requiredScopeForRpcMethod(method), effect),
        traceAttributes,
      );
    const observeRpcStream: WsRpcSessionContext["observeRpcStream"] = (
      method,
      stream,
      traceAttributes,
    ) =>
      instrumentRpcStream(
        method,
        authorizeStream(requiredScopeForRpcMethod(method), stream),
        traceAttributes,
      );
    const observeRpcStreamEffect: WsRpcSessionContext["observeRpcStreamEffect"] = (
      method,
      effect,
      traceAttributes,
    ) =>
      instrumentRpcStreamEffect(
        method,
        authorizeEffect(requiredScopeForRpcMethod(method), effect),
        traceAttributes,
      );
    const toDispatchCommandError = (cause: unknown, fallbackMessage: string) =>
      isOrchestrationDispatchCommandError(cause)
        ? cause
        : new OrchestrationDispatchCommandError({
            message: cause instanceof Error ? cause.message : fallbackMessage,
            cause,
          });
    const randomUUID = crypto.randomUUIDv4.pipe(
      Effect.mapError((cause) =>
        toDispatchCommandError(cause, "Failed to generate orchestration command identifier."),
      ),
    );
    const serverEventId = randomUUID.pipe(Effect.map(EventId.make));
    const serverCommandId = (tag: string) =>
      randomUUID.pipe(Effect.map((uuid) => CommandId.make(`server:${tag}:${uuid}`)));

    return {
      currentSession,
      currentSessionId,
      isLocalDesktopSession,
      authorizeEffect,
      authorizeStream,
      authorizeDesktopHostEffect,
      observeRpcEffect,
      observeRpcStream,
      observeRpcStreamEffect,
      toDispatchCommandError,
      randomUUID,
      serverEventId,
      serverCommandId,
    };
  });

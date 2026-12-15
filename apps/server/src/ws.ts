import { MEDIA_CHANNEL_PATH, type RpcClientId, WsRpcGroup } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";
import { RpcSerialization, RpcServer } from "effect/unstable/rpc";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { failEnvironmentAuthInvalid, failEnvironmentInternal } from "./auth/http.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import { withSessionLifetime } from "./auth/sessionLifetime.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as ServerConfig from "./config.ts";
import * as HostApprovalBroker from "./hostApproval/HostApprovalBroker.ts";
import { WS_RPC_MAX_PAYLOAD_BYTES } from "./http/boundedNodeHttpServer.ts";
import { isAllowedCookieWebSocketOrigin } from "./http.ts";
import { isTrustedForwardedProxy, resolveTrustedRequestUrl } from "./httpSecurity.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as MediaRelay from "./media/MediaRelay.ts";
import { mediaChannelRouteHandler } from "./media/mediaChannelRoute.ts";
import * as PreviewMediaBroker from "./preview/PreviewMediaBroker.ts";
import * as RemoteFrameRelay from "./preview/RemoteFrameRelay.ts";
import * as TabAudioRelay from "./preview/TabAudioRelay.ts";
import * as ProviderAccountSwitch from "./provider/providerAccountSwitch.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as RemoteControlBroker from "./remoteControl/RemoteControlBroker.ts";
import * as ServerSelfUpdate from "./service/selfUpdate.ts";
import * as AzureDevOpsCli from "./sourceControl/AzureDevOpsCli.ts";
import * as BitbucketApi from "./sourceControl/BitbucketApi.ts";
import * as GitHubCli from "./sourceControl/GitHubCli.ts";
import * as GitLabCli from "./sourceControl/GitLabCli.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import { makeAgentRpcHandlers } from "./ws/agentHandlers.ts";
import { makeVibeRpcHandlers } from "./ws/vibeHandlers.ts";
import {
  THREAD_RESUME_MAX_EVENTS,
  coalesceThreadStreamItems,
  resolveAvailableEditorsForConfig,
} from "./ws/helpers.ts";
import { makeOrchestrationRpcHandlers } from "./ws/orchestrationHandlers.ts";
import { makePreviewRpcHandlers, type PreviewRpcBrokers } from "./ws/previewHandlers.ts";
import { makeServerRpcHandlers } from "./ws/serverHandlers.ts";
import { makeSharedBackendRpcHandlers } from "./ws/sharedBackendHandlers.ts";
import {
  agentRpcGroup,
  vibeRpcGroup,
  enforceRpcGroupScopes,
  makeWsRpcSessionContext,
  orchestrationRpcGroup,
  previewRpcGroup,
  serverRpcGroup,
  sharedBackendRpcGroup,
  workspaceRpcGroup,
} from "./ws/shared.ts";
import { makeWorkspaceRpcHandlers } from "./ws/workspaceHandlers.ts";

export { THREAD_RESUME_MAX_EVENTS, coalesceThreadStreamItems, resolveAvailableEditorsForConfig };

const makeWsRpcHandlers = (
  currentSession: EnvironmentAuth.AuthenticatedSession,
  brokers: PreviewRpcBrokers,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeWsRpcSessionContext(currentSession);
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const providerAccountSwitch = yield* ProviderAccountSwitch.ProviderAccountSwitch;
    const rpcClientIds = yield* Ref.make(new Set<RpcClientId>());
    // Proof that a client exists, independent of whether it reports activity.
    // `rpcClientIds` above is only ever populated *by* the activity report, so
    // on its own it can never distinguish a silent client from no client.
    yield* backgroundPolicy.registerConnection(ctx.currentSessionId);
    yield* Effect.addFinalizer(() =>
      Ref.get(rpcClientIds).pipe(
        Effect.flatMap((clientIds) =>
          Effect.forEach(
            clientIds,
            (clientId) => backgroundPolicy.removeRpcClient(ctx.currentSessionId, clientId),
            { discard: true },
          ),
        ),
        Effect.ignore,
      ),
    );

    const { handlers: orchestrationHandlers, dispatchNormalizedCommand } =
      yield* makeOrchestrationRpcHandlers(ctx);
    const workspaceHandlers = yield* makeWorkspaceRpcHandlers(ctx, { dispatchNormalizedCommand });
    const serverHandlers = yield* makeServerRpcHandlers(ctx, {
      dispatchNormalizedCommand,
      providerAccountSwitch,
      rpcClientIds,
    });
    const previewHandlers = yield* makePreviewRpcHandlers(ctx, brokers);
    const agentHandlers = yield* makeAgentRpcHandlers(ctx);
    const sharedBackendHandlers = yield* makeSharedBackendRpcHandlers(ctx);
    const vibeHandlers = yield* makeVibeRpcHandlers(ctx);

    return Context.mergeAll(
      yield* agentRpcGroup.toHandlers(enforceRpcGroupScopes(ctx, agentHandlers)),
      yield* previewRpcGroup.toHandlers(enforceRpcGroupScopes(ctx, previewHandlers)),
      yield* orchestrationRpcGroup.toHandlers(enforceRpcGroupScopes(ctx, orchestrationHandlers)),
      yield* workspaceRpcGroup.toHandlers(enforceRpcGroupScopes(ctx, workspaceHandlers)),
      yield* sharedBackendRpcGroup.toHandlers(enforceRpcGroupScopes(ctx, sharedBackendHandlers)),
      yield* vibeRpcGroup.toHandlers(enforceRpcGroupScopes(ctx, vibeHandlers)),
      yield* serverRpcGroup.toHandlers(enforceRpcGroupScopes(ctx, serverHandlers)),
    );
  });

/**
 * Bounds incoming WebSocket RPC frame size at 32 MiB before JSON parsing
 * (comfortably covering multi-image turn attachments while matching the 32 MiB
 * transport-level `maxPayload` cap in `boundedNodeHttpServer`).
 */
export const boundedRpcJsonLayer = Layer.succeed(RpcSerialization.RpcSerialization, {
  ...RpcSerialization.json,
  makeUnsafe() {
    const parser = RpcSerialization.json.makeUnsafe();
    return {
      encode: parser.encode,
      decode(data) {
        const size =
          typeof data === "string"
            ? data.length * 4 > WS_RPC_MAX_PAYLOAD_BYTES
              ? Buffer.byteLength(data, "utf8")
              : data.length
            : data.byteLength;
        if (size > WS_RPC_MAX_PAYLOAD_BYTES) {
          throw new Error(`WebSocket RPC payload exceeded ${WS_RPC_MAX_PAYLOAD_BYTES} bytes.`);
        }
        return parser.decode(data);
      },
    };
  },
});

const makeWsRpcLayer = (...args: Parameters<typeof makeWsRpcHandlers>) =>
  Layer.effectContext(makeWsRpcHandlers(...args));

/**
 * The binary media channel. Authenticated by the single-use ticket a
 * session's owner issued over the RPC socket above, so it shares that
 * socket's authorization without parsing cookies or bearers itself.
 */
export const mediaChannelRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const relay = yield* MediaRelay.MediaRelay;
    return HttpRouter.add("GET", MEDIA_CHANNEL_PATH, mediaChannelRouteHandler(relay));
  }),
);

export const websocketRpcRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const previewAutomationBroker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const remoteControlBroker = yield* RemoteControlBroker.RemoteControlBroker;
    const hostApprovalBroker = yield* HostApprovalBroker.HostApprovalBroker;
    const tabAudioRelay = yield* TabAudioRelay.TabAudioRelay;
    const remoteFrameRelay = yield* RemoteFrameRelay.RemoteFrameRelay;
    const previewMediaBroker = yield* PreviewMediaBroker.PreviewMediaBroker;
    const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    // One for the server, not one per socket: a sign-in or provider maintenance
    // job keeps running on the host when the page that started it reloads or
    // another client connects, so every socket must share the same locks and
    // watchdog registry.
    const providerAccountSwitch = yield* ProviderAccountSwitch.make();
    const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.make();
    const sourceControlDiscoveryLayer = SourceControlDiscovery.layer.pipe(
      Layer.provide(
        SourceControlProviderRegistry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              AzureDevOpsCli.layer,
              BitbucketApi.layer,
              GitHubCli.layer,
              GitLabCli.layer,
            ),
          ),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer))),
        ),
      ),
      Layer.provide(VcsProcess.layer),
    );
    const sourceControlDiscoveryServices = yield* Layer.build(sourceControlDiscoveryLayer);
    const sourceControlDiscovery = Context.get(
      sourceControlDiscoveryServices,
      SourceControlDiscovery.SourceControlDiscovery,
    );
    const handleRpcUpgrade = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const sessions = yield* SessionStore.SessionStore;
      const sessionChanges = yield* sessions.subscribeChanges;
      const session = yield* serverAuth.authenticateWebSocketUpgrade(request).pipe(
        Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
          failEnvironmentAuthInvalid(EnvironmentAuth.serverAuthCredentialReason(error)),
        ),
        Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
          failEnvironmentInternal("internal_error", error),
        ),
      );
      if (session.method === "browser-session-cookie") {
        const requestUrl = resolveTrustedRequestUrl(request);
        const trustForwardedHeaders = isTrustedForwardedProxy(request);
        if (
          requestUrl === null ||
          !isAllowedCookieWebSocketOrigin({
            originHeader: request.headers.origin,
            secFetchSiteHeader: request.headers["sec-fetch-site"],
            requestUrl,
            forwardedHost: trustForwardedHeaders ? request.headers["x-forwarded-host"] : undefined,
            forwardedProto: trustForwardedHeaders
              ? request.headers["x-forwarded-proto"]
              : undefined,
            trustForwardedHeaders,
            devUrl: serverConfig.devUrl,
          })
        ) {
          return HttpServerResponse.text("Cross-origin WebSocket upgrade rejected.", {
            status: 403,
          });
        }
      }
      const rpcLayer = makeWsRpcLayer(session, {
        previewAutomationBroker,
        remoteControlBroker,
        hostApprovalBroker,
        tabAudioRelay,
        remoteFrameRelay,
        previewMediaBroker,
      }).pipe(
        Layer.provideMerge(boundedRpcJsonLayer),
        Layer.provide(
          Layer.succeed(
            ProviderMaintenanceRunner.ProviderMaintenanceRunner,
            providerMaintenanceRunner,
          ),
        ),
        Layer.provide(
          Layer.succeed(ProviderAccountSwitch.ProviderAccountSwitch, providerAccountSwitch),
        ),
        Layer.provide(Layer.succeed(ServerSelfUpdate.ServerSelfUpdate, serverSelfUpdate)),
        Layer.provide(
          Layer.succeed(SourceControlDiscovery.SourceControlDiscovery, sourceControlDiscovery),
        ),
      );
      const rpcWebSocket = RpcServer.toHttpEffectWebsocket(WsRpcGroup, {
        disableTracing: true,
      });
      const rpcWebSocketHttpEffect = yield* Effect.provide(rpcWebSocket, rpcLayer);
      return yield* Effect.acquireUseRelease(
        sessions.markConnected(session.sessionId),
        () => withSessionLifetime(session.sessionId, sessionChanges, rpcWebSocketHttpEffect),
        () => sessions.markDisconnected(session.sessionId),
      );
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
      }),
    );
    return HttpRouter.add("GET", "/ws", handleRpcUpgrade);
  }),
);

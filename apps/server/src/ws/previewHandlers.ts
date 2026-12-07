import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import {
  AuthAccessWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  EnvironmentAuthorizationError,
  WS_METHODS,
} from "@t3tools/contracts";
import { previewOpenRequiresTerminalScope } from "../auth/RpcAuthorization.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import * as RemoteControlBroker from "../remoteControl/RemoteControlBroker.ts";
import * as HostApprovalBroker from "../hostApproval/HostApprovalBroker.ts";
import * as TabAudioRelay from "../preview/TabAudioRelay.ts";
import * as RemoteFrameRelay from "../preview/RemoteFrameRelay.ts";
import * as PreviewMediaBroker from "../preview/PreviewMediaBroker.ts";
import * as PreviewManager from "../preview/Manager.ts";
import { captureRemotePreviewSnapshot } from "../preview/RemotePreviewCapture.ts";
import {
  listRemoteCredentials,
  removeRemoteCredential,
  saveRemoteCredential,
  remoteAccountsLink,
  remoteAccountsSignOut,
  remoteAccountsSnapshot,
  remotePasskeysRemove,
  remotePasskeysSetSite,
  remotePasskeysSnapshot,
} from "../preview/RemoteCredentialVault.ts";
import { dispatchRemotePreviewInput } from "../preview/RemotePreviewInput.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { type PreviewWsHandlers, type WsRpcSessionContext } from "./shared.ts";

export interface PreviewRpcBrokers {
  readonly previewAutomationBroker: PreviewAutomationBroker.PreviewAutomationBroker["Service"];
  readonly remoteControlBroker: RemoteControlBroker.RemoteControlBroker["Service"];
  readonly hostApprovalBroker: HostApprovalBroker.HostApprovalBroker["Service"];
  readonly tabAudioRelay: TabAudioRelay.TabAudioRelay["Service"];
  readonly remoteFrameRelay: RemoteFrameRelay.RemoteFrameRelay["Service"];
  readonly previewMediaBroker: PreviewMediaBroker.PreviewMediaBroker["Service"];
}

/**
 * Only the local Solla Code desktop session on this machine may claim local-host
 * routing priority (`environmentLocal`) or saved-password vault management
 * (`manageCredentials`). Non-local sessions without `access:write` also cannot
 * claim preview media streaming privileges (`streamsPreviewMedia`,
 * `streamsTabAudio`, `streamsRemoteFrames`).
 */
export function clampPreviewAutomationHostPrivileges<
  Input extends {
    readonly manageCredentials?: boolean | undefined;
    readonly environmentLocal?: boolean | undefined;
    readonly streamsPreviewMedia?: boolean | undefined;
    readonly streamsTabAudio?: boolean | undefined;
    readonly streamsRemoteFrames?: boolean | undefined;
  },
>(
  input: Input,
  isLocalDesktopSession: boolean,
  sessionScopes: ReadonlyArray<AuthEnvironmentScope> = [],
): Input {
  if (isLocalDesktopSession) {
    return input;
  }
  const allowRemoteMediaHost = sessionScopes.includes(AuthAccessWriteScope);
  const clampMedia =
    !allowRemoteMediaHost &&
    Boolean(input.streamsPreviewMedia || input.streamsTabAudio || input.streamsRemoteFrames);
  if (!input.manageCredentials && !input.environmentLocal && !clampMedia) {
    return input;
  }
  return {
    ...input,
    ...(input.manageCredentials ? { manageCredentials: false } : {}),
    ...(input.environmentLocal ? { environmentLocal: false } : {}),
    ...(clampMedia && input.streamsPreviewMedia ? { streamsPreviewMedia: false } : {}),
    ...(clampMedia && input.streamsTabAudio ? { streamsTabAudio: false } : {}),
    ...(clampMedia && input.streamsRemoteFrames ? { streamsRemoteFrames: false } : {}),
  };
}

/**
 * Only the local desktop session (or an admin session actively registered as a
 * preview media host on this connection) may publish tab audio or remote frames.
 * Standard paired clients cannot inject audio or spoofed video frames.
 */
export function canPublishPreviewTabMedia(input: {
  readonly isLocalDesktopSession: boolean;
  readonly hasActiveMediaHostStream: boolean;
  readonly sessionScopes: ReadonlyArray<AuthEnvironmentScope>;
}): boolean {
  if (input.isLocalDesktopSession) {
    return true;
  }
  return input.hasActiveMediaHostStream && input.sessionScopes.includes(AuthAccessWriteScope);
}

export const makePreviewRpcHandlers = (ctx: WsRpcSessionContext, brokers: PreviewRpcBrokers) =>
  Effect.gen(function* () {
    const {
      currentSession,
      currentSessionId,
      isLocalDesktopSession,
      authorizeDesktopHostEffect,
      observeRpcEffect,
      observeRpcStream,
      observeRpcStreamEffect,
    } = ctx;
    const {
      previewAutomationBroker,
      remoteControlBroker,
      hostApprovalBroker,
      tabAudioRelay,
      remoteFrameRelay,
      previewMediaBroker,
    } = brokers;
    const previewManager = yield* PreviewManager.PreviewManager;
    const portDiscovery = yield* PortScanner.PortDiscovery;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    let activeTabAudioHostCount = 0;
    let activeRemoteFrameHostCount = 0;
    let activePreviewMediaHostCount = 0;

    const handlers: PreviewWsHandlers = {
      [WS_METHODS.previewOpen]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewOpen,
          previewOpenRequiresTerminalScope(input)
            ? ctx.authorizeEffect(AuthTerminalOperateScope, previewManager.open(input))
            : previewManager.open(input),
          {
            "rpc.aggregate": "preview",
          },
        ),
      [WS_METHODS.previewNavigate]: (input) =>
        observeRpcEffect(WS_METHODS.previewNavigate, previewManager.navigate(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewResize]: (input) =>
        observeRpcEffect(WS_METHODS.previewResize, previewManager.resize(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewRefresh]: (input) =>
        observeRpcEffect(WS_METHODS.previewRefresh, previewManager.refresh(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewClose]: (input) =>
        observeRpcEffect(WS_METHODS.previewClose, previewManager.close(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewStopLocalServer]: (input) =>
        observeRpcEffect(WS_METHODS.previewStopLocalServer, portDiscovery.stop(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewList]: (input) =>
        observeRpcEffect(WS_METHODS.previewList, previewManager.list(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewRemoteSnapshot]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewRemoteSnapshot,
          Effect.gen(function* () {
            const environmentId = yield* serverEnvironment.getEnvironmentId;
            const issuedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
            const frame = yield* captureRemotePreviewSnapshot({
              broker: previewAutomationBroker,
              environmentId,
              sessionId: currentSessionId,
              request: input,
              issuedAt,
            });
            // What the rendering desktop last reported, so every viewer of
            // the frame can tell an agent has the tab.
            const tab = (yield* previewManager.list({ threadId: input.threadId })).sessions.find(
              (session) => session.tabId === input.tabId,
            );
            return tab?.agentControl === undefined
              ? frame
              : { ...frame, agentControl: tab.agentControl };
          }),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewRemoteInput]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewRemoteInput,
          Effect.gen(function* () {
            const environmentId = yield* serverEnvironment.getEnvironmentId;
            const issuedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
            return yield* dispatchRemotePreviewInput({
              broker: previewAutomationBroker,
              environmentId,
              sessionId: currentSessionId,
              request: input,
              issuedAt,
            });
          }),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewMediaWatch]: (input) =>
        observeRpcStream(
          WS_METHODS.previewMediaWatch,
          previewMediaBroker.watch(input, currentSessionId),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewMediaTicket]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewMediaTicket,
          previewMediaBroker.issueTicket(input, currentSessionId),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewHostMediaTicket]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewHostMediaTicket,
          Effect.gen(function* () {
            if (
              !canPublishPreviewTabMedia({
                isLocalDesktopSession,
                hasActiveMediaHostStream: activePreviewMediaHostCount > 0,
                sessionScopes: currentSession.scopes,
              })
            ) {
              return yield* new EnvironmentAuthorizationError({
                message:
                  "Minting a preview host media ticket requires an authorized preview host session.",
                requiredScope: AuthAccessWriteScope,
              });
            }
            return yield* previewMediaBroker.issueHostTicket(input, currentSessionId);
          }),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewRemoteFrames]: (input) =>
        observeRpcStream(WS_METHODS.previewRemoteFrames, remoteFrameRelay.watch(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewRemoteFramePublish]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewRemoteFramePublish,
          canPublishPreviewTabMedia({
            isLocalDesktopSession,
            hasActiveMediaHostStream: activeRemoteFrameHostCount > 0,
            sessionScopes: currentSession.scopes,
          })
            ? remoteFrameRelay.publish(input)
            : Effect.fail(
                new EnvironmentAuthorizationError({
                  message:
                    "Publishing preview remote frames requires an authorized preview host session.",
                  requiredScope: AuthAccessWriteScope,
                }),
              ),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewTabAudioWatch]: (input) =>
        observeRpcStream(WS_METHODS.previewTabAudioWatch, tabAudioRelay.listen(input), {
          "rpc.aggregate": "preview",
        }),
      // Nothing to store: the listener's own account of playback lands in
      // this RPC's trace span, next to the relay's spans for the same tab.
      [WS_METHODS.previewTabAudioReport]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewTabAudioReport,
          Effect.annotateCurrentSpan({
            "tabAudio.threadId": input.threadId,
            "tabAudio.tabId": input.tabId,
            "tabAudio.batches": input.batches,
            "tabAudio.batchesWhileLocked": input.batchesWhileLocked,
            "tabAudio.packetsDecoded": input.packetsDecoded,
            "tabAudio.framesOut": input.framesOut,
            "tabAudio.buffersStarted": input.buffersStarted,
            "tabAudio.lateDropped": input.lateDropped,
            "tabAudio.contextState": input.contextState,
            ...(input.lastError === undefined ? {} : { "tabAudio.lastError": input.lastError }),
          }),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewTabAudioPublish]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewTabAudioPublish,
          canPublishPreviewTabMedia({
            isLocalDesktopSession,
            hasActiveMediaHostStream: activeTabAudioHostCount > 0,
            sessionScopes: currentSession.scopes,
          })
            ? tabAudioRelay.publish(input)
            : Effect.fail(
                new EnvironmentAuthorizationError({
                  message:
                    "Publishing preview tab audio requires an authorized preview host session.",
                  requiredScope: AuthAccessWriteScope,
                }),
              ),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewReportActivity]: (input) =>
        observeRpcEffect(WS_METHODS.previewReportActivity, previewManager.reportActivity(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewReportStatus]: (input) =>
        observeRpcEffect(WS_METHODS.previewReportStatus, previewManager.reportStatus(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewAutomationConnect]: (input) => {
        // Only the desktop on this machine may claim local-host priority or
        // receive saved-password changes, and only local desktop or admin
        // (`access:write`) hosts may stream preview media/audio/frames.
        const clampedInput = clampPreviewAutomationHostPrivileges(
          input,
          isLocalDesktopSession,
          currentSession.scopes,
        );
        return observeRpcStreamEffect(
          WS_METHODS.previewAutomationConnect,
          previewAutomationBroker.connect(clampedInput, currentSessionId).pipe(
            Effect.map((events) =>
              clampedInput.streamsTabAudio
                ? TabAudioRelay.withTabAudioDemand(events, tabAudioRelay.demand)
                : events,
            ),
            Effect.map((events) =>
              clampedInput.streamsRemoteFrames
                ? RemoteFrameRelay.withRemoteFrameDemand(events, remoteFrameRelay)
                : events,
            ),
            Effect.map((events) =>
              clampedInput.streamsPreviewMedia
                ? PreviewMediaBroker.withPreviewMediaDemand(events, previewMediaBroker)
                : events,
            ),
            Effect.map((events) => {
              if (clampedInput.streamsTabAudio) activeTabAudioHostCount += 1;
              if (clampedInput.streamsRemoteFrames) activeRemoteFrameHostCount += 1;
              if (clampedInput.streamsPreviewMedia) activePreviewMediaHostCount += 1;
              return Stream.ensuring(
                events,
                Effect.sync(() => {
                  if (clampedInput.streamsTabAudio) {
                    activeTabAudioHostCount = Math.max(0, activeTabAudioHostCount - 1);
                  }
                  if (clampedInput.streamsRemoteFrames) {
                    activeRemoteFrameHostCount = Math.max(0, activeRemoteFrameHostCount - 1);
                  }
                  if (clampedInput.streamsPreviewMedia) {
                    activePreviewMediaHostCount = Math.max(0, activePreviewMediaHostCount - 1);
                  }
                }),
              );
            }),
          ),
          { "rpc.aggregate": "preview-automation" },
        );
      },
      [WS_METHODS.previewAutomationRespond]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewAutomationRespond,
          previewAutomationBroker.respond(input, currentSessionId),
          { "rpc.aggregate": "preview-automation" },
        ),
      [WS_METHODS.previewAutomationFocusHost]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewAutomationFocusHost,
          previewAutomationBroker.focusHost(input, currentSessionId),
          { "rpc.aggregate": "preview-automation" },
        ),
      [WS_METHODS.previewAccountsSnapshot]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewAccountsSnapshot,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remoteAccountsSnapshot({
              broker: previewAutomationBroker,
              environmentId,
              refresh: input.refresh ?? false,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewAccountsSignOut]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewAccountsSignOut,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remoteAccountsSignOut({
              broker: previewAutomationBroker,
              environmentId,
              signOut: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewAccountsLink]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewAccountsLink,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remoteAccountsLink({
              broker: previewAutomationBroker,
              environmentId,
              link: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewCredentialsList]: () =>
        observeRpcEffect(
          WS_METHODS.previewCredentialsList,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            listRemoteCredentials({ broker: previewAutomationBroker, environmentId }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewCredentialsSave]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewCredentialsSave,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            saveRemoteCredential({
              broker: previewAutomationBroker,
              environmentId,
              credential: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewCredentialsRemove]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewCredentialsRemove,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            removeRemoteCredential({
              broker: previewAutomationBroker,
              environmentId,
              request: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewPasskeysSnapshot]: () =>
        observeRpcEffect(
          WS_METHODS.previewPasskeysSnapshot,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remotePasskeysSnapshot({ broker: previewAutomationBroker, environmentId }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewPasskeysSetSite]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewPasskeysSetSite,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remotePasskeysSetSite({
              broker: previewAutomationBroker,
              environmentId,
              request: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewPasskeysRemove]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewPasskeysRemove,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remotePasskeysRemove({
              broker: previewAutomationBroker,
              environmentId,
              request: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.remoteControlHostConnect]: (input) =>
        observeRpcStreamEffect(
          WS_METHODS.remoteControlHostConnect,
          authorizeDesktopHostEffect(remoteControlBroker.connectHost(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostRespond]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostRespond,
          authorizeDesktopHostEffect(remoteControlBroker.respondToRequest(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostPublishFrame]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostPublishFrame,
          authorizeDesktopHostEffect(remoteControlBroker.publishFrame(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostPublishVideoChunk]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostPublishVideoChunk,
          authorizeDesktopHostEffect(
            remoteControlBroker.publishVideoChunk(input, currentSessionId),
          ),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostAcknowledgeInput]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostAcknowledgeInput,
          authorizeDesktopHostEffect(remoteControlBroker.acknowledgeInput(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostReportStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostReportStatus,
          authorizeDesktopHostEffect(remoteControlBroker.reportHostStatus(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostEnd]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostEnd,
          authorizeDesktopHostEffect(remoteControlBroker.endByHost(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlRequestAccess]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlRequestAccess,
          remoteControlBroker.requestAccess(input, {
            sessionId: currentSessionId,
            subject: currentSession.subject,
            client: currentSession.client ?? {
              label: currentSession.subject,
              deviceType: "unknown",
            },
          }),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlWatch]: (input) =>
        observeRpcStreamEffect(
          WS_METHODS.remoteControlWatch,
          remoteControlBroker.watch(input, currentSessionId),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlSendInput]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlSendInput,
          remoteControlBroker.sendInput(input, currentSessionId),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlCancel]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlCancel,
          remoteControlBroker.cancel(input, currentSessionId),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlMediaTicket]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlMediaTicket,
          remoteControlBroker.issueMediaTicket(input, currentSessionId),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostMediaTicket]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostMediaTicket,
          authorizeDesktopHostEffect(
            remoteControlBroker.issueHostMediaTicket(input, currentSessionId),
          ),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostReportPointer]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostReportPointer,
          authorizeDesktopHostEffect(remoteControlBroker.reportPointer(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.hostApprovalSubscribe]: () =>
        observeRpcStream(WS_METHODS.hostApprovalSubscribe, hostApprovalBroker.subscribe, {
          "rpc.aggregate": "host-approval",
        }),
      [WS_METHODS.hostApprovalRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.hostApprovalRequest,
          authorizeDesktopHostEffect(hostApprovalBroker.request(input)),
          { "rpc.aggregate": "host-approval" },
        ),
      [WS_METHODS.hostApprovalRespond]: (input) =>
        observeRpcEffect(WS_METHODS.hostApprovalRespond, hostApprovalBroker.respond(input), {
          "rpc.aggregate": "host-approval",
        }),
      [WS_METHODS.hostApprovalCancel]: (input) =>
        observeRpcEffect(
          WS_METHODS.hostApprovalCancel,
          authorizeDesktopHostEffect(hostApprovalBroker.cancel(input)),
          { "rpc.aggregate": "host-approval" },
        ),
    };
    return handlers;
  });

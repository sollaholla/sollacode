import * as Schema from "effect/Schema";
import * as Rpc from "effect/unstable/rpc/Rpc";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  DeviceCatalog,
  DeviceCreateInput,
  DeviceError,
  DeviceListResult,
  DevicePowerInput,
  DeviceRef,
  DeviceSummary,
  DeviceViewResult,
} from "../devices.ts";
import {
  HostApprovalCancelInput,
  HostApprovalError,
  HostApprovalRequestInput,
  HostApprovalResolution,
  HostApprovalRespondInput,
  HostApprovalSnapshot,
} from "../hostApproval.ts";
import { MediaChannelTicket } from "../mediaChannel.ts";
import {
  DiscoveredLocalServerList,
  PreviewCloseInput,
  PreviewCloseResult,
  PreviewError,
  PreviewEvent,
  PreviewListInput,
  PreviewListResult,
  PreviewMediaAccessDeniedError,
  PreviewMediaTicketInput,
  PreviewMediaWatchEvent,
  PreviewMediaWatchInput,
  PreviewNavigateInput,
  PreviewOpenInput,
  PreviewRefreshInput,
  PreviewRemoteFrameEvent,
  PreviewRemoteFramePublishInput,
  PreviewRemoteFrameWatchInput,
  PreviewRemoteInputInput,
  PreviewRemoteInputResult,
  PreviewRemoteSnapshotInput,
  PreviewRemoteSnapshotResult,
  PreviewRemoteSnapshotUnchangedResult,
  PreviewReportActivityInput,
  PreviewReportStatusInput,
  PreviewResizeInput,
  PreviewSessionSnapshot,
  PreviewStopLocalServerError,
  PreviewStopLocalServerInput,
  PreviewStopLocalServerResult,
  PreviewTabAudioEvent,
  PreviewTabAudioListenerReport,
  PreviewTabAudioPublishInput,
  PreviewTabAudioWatchInput,
} from "../preview.ts";
import {
  PreviewAccountLinkInput,
  PreviewAccountSignOutInput,
  PreviewAccountsSnapshot,
} from "../previewAccounts.ts";
import {
  PreviewAutomationError,
  PreviewAutomationHost,
  PreviewAutomationHostFocus,
  PreviewAutomationResponse,
  PreviewAutomationStreamEvent,
  PreviewCredentialRemoveInput,
  PreviewCredentialSaveInput,
  PreviewCredentialSummary,
  PreviewCredentialVaultError,
  PreviewHostMediaTicketInput,
  PreviewPasskeyRemoveInput,
  PreviewPasskeySiteInput,
  PreviewPasskeysSnapshot,
} from "../previewAutomation.ts";
import {
  RemoteControlCancelInput,
  RemoteControlControllerStreamEvent,
  RemoteControlError,
  RemoteControlHost,
  RemoteControlHostAcknowledgeInputInput,
  RemoteControlHostEndInput,
  RemoteControlHostMediaTicketInput,
  RemoteControlHostPublishFrameInput,
  RemoteControlHostPublishVideoChunkInput,
  RemoteControlHostReportPointerInput,
  RemoteControlHostReportStatusInput,
  RemoteControlHostRespondInput,
  RemoteControlHostStreamEvent,
  RemoteControlMediaTicketInput,
  RemoteControlRequestAccessInput,
  RemoteControlSendInputInput,
  RemoteControlSession,
  RemoteControlWatchInput,
} from "../remoteControl.ts";
import { WS_METHODS } from "./methods.ts";

export const WsPreviewOpenRpc = Rpc.make(WS_METHODS.previewOpen, {
  payload: PreviewOpenInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewNavigateRpc = Rpc.make(WS_METHODS.previewNavigate, {
  payload: PreviewNavigateInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewResizeRpc = Rpc.make(WS_METHODS.previewResize, {
  payload: PreviewResizeInput,
  success: PreviewSessionSnapshot,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewRefreshRpc = Rpc.make(WS_METHODS.previewRefresh, {
  payload: PreviewRefreshInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewCloseRpc = Rpc.make(WS_METHODS.previewClose, {
  payload: PreviewCloseInput,
  // Schema.Void erases a newer result object, while this union accepts the
  // undefined response from older servers. That makes the same RPC tag safe
  // in both rolling-upgrade directions.
  success: Schema.UndefinedOr(PreviewCloseResult),
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewStopLocalServerRpc = Rpc.make(WS_METHODS.previewStopLocalServer, {
  payload: PreviewStopLocalServerInput,
  success: PreviewStopLocalServerResult,
  error: Schema.Union([PreviewStopLocalServerError, EnvironmentAuthorizationError]),
});

export const WsPreviewListRpc = Rpc.make(WS_METHODS.previewList, {
  payload: PreviewListInput,
  success: PreviewListResult,
  error: EnvironmentAuthorizationError,
});

export const WsPreviewRemoteSnapshotRpc = Rpc.make(WS_METHODS.previewRemoteSnapshot, {
  payload: PreviewRemoteSnapshotInput,
  success: Schema.Union([PreviewRemoteSnapshotResult, PreviewRemoteSnapshotUnchangedResult]),
  error: Schema.Union([PreviewAutomationError, EnvironmentAuthorizationError]),
});

export const WsPreviewRemoteInputRpc = Rpc.make(WS_METHODS.previewRemoteInput, {
  payload: PreviewRemoteInputInput,
  success: PreviewRemoteInputResult,
  error: Schema.Union([PreviewAutomationError, EnvironmentAuthorizationError]),
});

export const WsPreviewMediaWatchRpc = Rpc.make(WS_METHODS.previewMediaWatch, {
  payload: PreviewMediaWatchInput,
  success: PreviewMediaWatchEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});
export const WsPreviewMediaTicketRpc = Rpc.make(WS_METHODS.previewMediaTicket, {
  payload: PreviewMediaTicketInput,
  success: MediaChannelTicket,
  error: Schema.Union([PreviewMediaAccessDeniedError, EnvironmentAuthorizationError]),
});
export const WsPreviewHostMediaTicketRpc = Rpc.make(WS_METHODS.previewHostMediaTicket, {
  payload: PreviewHostMediaTicketInput,
  success: MediaChannelTicket,
  error: Schema.Union([PreviewMediaAccessDeniedError, EnvironmentAuthorizationError]),
});

/** A remote viewer watching a tab; pictures arrive as the page changes. */
export const WsPreviewRemoteFramesRpc = Rpc.make(WS_METHODS.previewRemoteFrames, {
  payload: PreviewRemoteFrameWatchInput,
  success: PreviewRemoteFrameEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

/** The rendering desktop handing over what changed in a watched tab. */
export const WsPreviewRemoteFramePublishRpc = Rpc.make(WS_METHODS.previewRemoteFramePublish, {
  payload: PreviewRemoteFramePublishInput,
  error: EnvironmentAuthorizationError,
});

export const WsPreviewTabAudioWatchRpc = Rpc.make(WS_METHODS.previewTabAudioWatch, {
  payload: PreviewTabAudioWatchInput,
  success: PreviewTabAudioEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsPreviewTabAudioPublishRpc = Rpc.make(WS_METHODS.previewTabAudioPublish, {
  payload: PreviewTabAudioPublishInput,
  error: EnvironmentAuthorizationError,
});

export const WsPreviewTabAudioReportRpc = Rpc.make(WS_METHODS.previewTabAudioReport, {
  payload: PreviewTabAudioListenerReport,
  error: EnvironmentAuthorizationError,
});

export const WsPreviewReportActivityRpc = Rpc.make(WS_METHODS.previewReportActivity, {
  payload: PreviewReportActivityInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewReportStatusRpc = Rpc.make(WS_METHODS.previewReportStatus, {
  payload: PreviewReportStatusInput,
  error: Schema.Union([PreviewError, EnvironmentAuthorizationError]),
});

export const WsPreviewAutomationConnectRpc = Rpc.make(WS_METHODS.previewAutomationConnect, {
  payload: PreviewAutomationHost,
  success: PreviewAutomationStreamEvent,
  error: Schema.Union([PreviewAutomationError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsPreviewAutomationRespondRpc = Rpc.make(WS_METHODS.previewAutomationRespond, {
  payload: PreviewAutomationResponse,
  error: Schema.Union([PreviewAutomationError, EnvironmentAuthorizationError]),
});

export const WsPreviewAutomationFocusHostRpc = Rpc.make(WS_METHODS.previewAutomationFocusHost, {
  payload: PreviewAutomationHostFocus,
  error: EnvironmentAuthorizationError,
});

// Settings screens on any device manage the saved passwords kept by the
// desktop app on the environment's own machine; the server only relays.
export const WsPreviewCredentialsListRpc = Rpc.make(WS_METHODS.previewCredentialsList, {
  payload: Schema.Struct({}),
  success: Schema.Array(PreviewCredentialSummary),
  error: Schema.Union([PreviewCredentialVaultError, EnvironmentAuthorizationError]),
});

export const WsPreviewCredentialsSaveRpc = Rpc.make(WS_METHODS.previewCredentialsSave, {
  payload: PreviewCredentialSaveInput,
  success: PreviewCredentialSummary,
  error: Schema.Union([PreviewCredentialVaultError, EnvironmentAuthorizationError]),
});

export const WsPreviewCredentialsRemoveRpc = Rpc.make(WS_METHODS.previewCredentialsRemove, {
  payload: PreviewCredentialRemoveInput,
  error: Schema.Union([PreviewCredentialVaultError, EnvironmentAuthorizationError]),
});

export const WsPreviewAccountsSnapshotRpc = Rpc.make(WS_METHODS.previewAccountsSnapshot, {
  payload: Schema.Struct({ refresh: Schema.optionalKey(Schema.Boolean) }),
  success: PreviewAccountsSnapshot,
  error: Schema.Union([PreviewCredentialVaultError, EnvironmentAuthorizationError]),
});

export const WsPreviewAccountsSignOutRpc = Rpc.make(WS_METHODS.previewAccountsSignOut, {
  payload: PreviewAccountSignOutInput,
  error: Schema.Union([PreviewCredentialVaultError, EnvironmentAuthorizationError]),
});

export const WsPreviewAccountsLinkRpc = Rpc.make(WS_METHODS.previewAccountsLink, {
  payload: PreviewAccountLinkInput,
  error: Schema.Union([PreviewCredentialVaultError, EnvironmentAuthorizationError]),
});

export const WsPreviewPasskeysSnapshotRpc = Rpc.make(WS_METHODS.previewPasskeysSnapshot, {
  payload: Schema.Struct({}),
  success: PreviewPasskeysSnapshot,
  error: Schema.Union([PreviewCredentialVaultError, EnvironmentAuthorizationError]),
});

export const WsPreviewPasskeysSetSiteRpc = Rpc.make(WS_METHODS.previewPasskeysSetSite, {
  payload: PreviewPasskeySiteInput,
  success: PreviewPasskeysSnapshot,
  error: Schema.Union([PreviewCredentialVaultError, EnvironmentAuthorizationError]),
});

export const WsPreviewPasskeysRemoveRpc = Rpc.make(WS_METHODS.previewPasskeysRemove, {
  payload: PreviewPasskeyRemoveInput,
  success: PreviewPasskeysSnapshot,
  error: Schema.Union([PreviewCredentialVaultError, EnvironmentAuthorizationError]),
});

// iOS simulators and Android emulators on the environment's machine.
export const WsDevicesListRpc = Rpc.make(WS_METHODS.devicesList, {
  payload: Schema.Struct({}),
  success: DeviceListResult,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

export const WsDevicesCatalogRpc = Rpc.make(WS_METHODS.devicesCatalog, {
  payload: Schema.Struct({}),
  success: DeviceCatalog,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

export const WsDevicesCreateRpc = Rpc.make(WS_METHODS.devicesCreate, {
  payload: DeviceCreateInput,
  success: DeviceSummary,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

export const WsDevicesDeleteRpc = Rpc.make(WS_METHODS.devicesDelete, {
  payload: DeviceRef,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

export const WsDevicesSetPowerRpc = Rpc.make(WS_METHODS.devicesSetPower, {
  payload: DevicePowerInput,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

// Starts the device when it is off.
export const WsDevicesViewRpc = Rpc.make(WS_METHODS.devicesView, {
  payload: DeviceRef,
  success: DeviceViewResult,
  error: Schema.Union([DeviceError, EnvironmentAuthorizationError]),
});

export const WsRemoteControlHostConnectRpc = Rpc.make(WS_METHODS.remoteControlHostConnect, {
  payload: RemoteControlHost,
  success: RemoteControlHostStreamEvent,
  error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsRemoteControlHostRespondRpc = Rpc.make(WS_METHODS.remoteControlHostRespond, {
  payload: RemoteControlHostRespondInput,
  success: RemoteControlSession,
  error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
});

export const WsRemoteControlHostPublishFrameRpc = Rpc.make(
  WS_METHODS.remoteControlHostPublishFrame,
  {
    payload: RemoteControlHostPublishFrameInput,
    error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
  },
);

export const WsRemoteControlHostPublishVideoChunkRpc = Rpc.make(
  WS_METHODS.remoteControlHostPublishVideoChunk,
  {
    payload: RemoteControlHostPublishVideoChunkInput,
    error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
  },
);

export const WsRemoteControlHostReportStatusRpc = Rpc.make(
  WS_METHODS.remoteControlHostReportStatus,
  {
    payload: RemoteControlHostReportStatusInput,
    error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
  },
);

export const WsRemoteControlHostAcknowledgeInputRpc = Rpc.make(
  WS_METHODS.remoteControlHostAcknowledgeInput,
  {
    payload: RemoteControlHostAcknowledgeInputInput,
    error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
  },
);

export const WsRemoteControlHostEndRpc = Rpc.make(WS_METHODS.remoteControlHostEnd, {
  payload: RemoteControlHostEndInput,
  success: RemoteControlSession,
  error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
});

export const WsRemoteControlRequestAccessRpc = Rpc.make(WS_METHODS.remoteControlRequestAccess, {
  payload: RemoteControlRequestAccessInput,
  success: RemoteControlSession,
  error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
});

export const WsRemoteControlWatchRpc = Rpc.make(WS_METHODS.remoteControlWatch, {
  payload: RemoteControlWatchInput,
  success: RemoteControlControllerStreamEvent,
  error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsRemoteControlSendInputRpc = Rpc.make(WS_METHODS.remoteControlSendInput, {
  payload: RemoteControlSendInputInput,
  error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
});

export const WsRemoteControlMediaTicketRpc = Rpc.make(WS_METHODS.remoteControlMediaTicket, {
  payload: RemoteControlMediaTicketInput,
  success: MediaChannelTicket,
  error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
});

export const WsRemoteControlHostMediaTicketRpc = Rpc.make(WS_METHODS.remoteControlHostMediaTicket, {
  payload: RemoteControlHostMediaTicketInput,
  success: MediaChannelTicket,
  error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
});

export const WsRemoteControlHostReportPointerRpc = Rpc.make(
  WS_METHODS.remoteControlHostReportPointer,
  {
    payload: RemoteControlHostReportPointerInput,
    error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
  },
);

export const WsRemoteControlCancelRpc = Rpc.make(WS_METHODS.remoteControlCancel, {
  payload: RemoteControlCancelInput,
  success: RemoteControlSession,
  error: Schema.Union([RemoteControlError, EnvironmentAuthorizationError]),
});

export const WsHostApprovalSubscribeRpc = Rpc.make(WS_METHODS.hostApprovalSubscribe, {
  payload: Schema.Struct({}),
  success: HostApprovalSnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsHostApprovalRequestRpc = Rpc.make(WS_METHODS.hostApprovalRequest, {
  payload: HostApprovalRequestInput,
  success: HostApprovalResolution,
  error: Schema.Union([HostApprovalError, EnvironmentAuthorizationError]),
});

export const WsHostApprovalRespondRpc = Rpc.make(WS_METHODS.hostApprovalRespond, {
  payload: HostApprovalRespondInput,
  error: Schema.Union([HostApprovalError, EnvironmentAuthorizationError]),
});

export const WsHostApprovalCancelRpc = Rpc.make(WS_METHODS.hostApprovalCancel, {
  payload: HostApprovalCancelInput,
  error: Schema.Union([HostApprovalError, EnvironmentAuthorizationError]),
});

export const WsSubscribePreviewEventsRpc = Rpc.make(WS_METHODS.subscribePreviewEvents, {
  payload: Schema.Struct({}),
  success: PreviewEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeDiscoveredLocalServersRpc = Rpc.make(
  WS_METHODS.subscribeDiscoveredLocalServers,
  {
    payload: Schema.Struct({}),
    success: DiscoveredLocalServerList,
    error: EnvironmentAuthorizationError,
    stream: true,
  },
);

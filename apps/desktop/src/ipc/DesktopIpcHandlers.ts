import * as Effect from "effect/Effect";

import * as DesktopIpc from "./DesktopIpc.ts";
import { getClientSettings, setClientSettings } from "./methods/clientSettings.ts";
import {
  clearConnectionCatalog,
  getConnectionCatalog,
  setConnectionCatalog,
} from "./methods/connectionCatalog.ts";
import {
  getAdvertisedEndpoints,
  getServerExposureState,
  reconcileTailscaleServe,
  setServerExposureMode,
  setTailscaleServeEnabled,
} from "./methods/serverExposure.ts";
import {
  completeLanPairing,
  getLanDiscoveryState,
  listLanPeers,
  requestLanPairing,
} from "./methods/lanPairing.ts";
import {
  bootstrapSshBearerSession,
  disconnectSshEnvironment,
  discoverSshHosts,
  ensureSshEnvironment,
  fetchSshEnvironmentDescriptor,
  fetchSshSessionState,
  issueSshWebSocketTicket,
  resolveSshPasswordPrompt,
} from "./methods/sshEnvironment.ts";
import {
  confirm,
  getAppBranding,
  getLocalEnvironmentBootstraps,
  getLocalEnvironmentBootstrapsAsync,
  getLocalEnvironmentBearerToken,
  getWindowFullscreenState,
  openExternal,
  openPath,
  pickFolder,
  revealFile,
  saveThreadExportJson,
  setVoiceCaptureSystemAudioMuted,
  setTheme,
  startFileDrag,
  showContextMenu,
  writeComposerClipboard,
} from "./methods/window.ts";
import { transcribeVoice } from "./methods/voiceTranscription.ts";
import * as PreviewIpc from "./methods/preview.ts";
import {
  beginOrchestratorBubbleDrag,
  endOrchestratorBubbleDrag,
  moveOrchestratorBubble,
  openOrchestratorFromBubble,
  publishOrchestratorBubbleState,
  setOrchestratorBubbleInteractive,
  setOrchestratorBubbleVisible,
  toggleOrchestratorVoiceFromBubble,
} from "./methods/orchestratorBubble.ts";
import { reportPrimaryConnection } from "./methods/mainWindow.ts";
import { publishMenuBarStats } from "./methods/menuBar.ts";
import {
  activateRemoteControlHost,
  captureRemoteControlFrame,
  copyRemoteControlSelection,
  listRemoteControlCaptureSources,
  readRemoteControlPointerLock,
  resetRemoteControlInput,
  sendRemoteControlInput,
} from "./methods/remoteControl.ts";
import {
  applyHostElevationResponse,
  getHostElevationStatus,
  installHostElevationEventForwarding,
  installWindowsElevationService,
  pollHostElevationPrompt,
  resolvePasskeyVerification,
  setPasskeyApprovalRequired,
  uninstallWindowsElevationService,
} from "./methods/hostElevation.ts";
import { getWslState, setWslBackendEnabled, setWslDistro, setWslOnly } from "./methods/wsl.ts";
import { getLaunchAtStartupState, setLaunchAtStartupEnabled } from "./methods/launchAtStartup.ts";
import { relaunchForDatabaseCompaction } from "./methods/databaseCompaction.ts";
import {
  completeDesktopPermissionsOnboarding,
  getDesktopPermissions,
  openDesktopPermissionSettings,
  relaunchForDesktopPermissions,
  requestDesktopPermission,
} from "./methods/permissions.ts";

export const installDesktopIpcHandlers = Effect.fn("desktop.ipc.installHandlers")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  yield* PreviewIpc.installPreviewEventForwarding();
  yield* installHostElevationEventForwarding();

  yield* ipc.handleSync(getAppBranding);
  yield* ipc.handleSync(getWindowFullscreenState);
  yield* ipc.handleSync(getLocalEnvironmentBootstraps);
  yield* ipc.handle(getLocalEnvironmentBootstrapsAsync);
  yield* ipc.handle(getLocalEnvironmentBearerToken);

  yield* ipc.handle(getClientSettings);
  yield* ipc.handle(setClientSettings);
  yield* ipc.handle(getConnectionCatalog);
  yield* ipc.handle(setConnectionCatalog);
  yield* ipc.handle(clearConnectionCatalog);

  yield* ipc.handle(discoverSshHosts);
  yield* ipc.handle(ensureSshEnvironment);
  yield* ipc.handle(disconnectSshEnvironment);
  yield* ipc.handle(fetchSshEnvironmentDescriptor);
  yield* ipc.handle(bootstrapSshBearerSession);
  yield* ipc.handle(fetchSshSessionState);
  yield* ipc.handle(issueSshWebSocketTicket);
  yield* ipc.handle(resolveSshPasswordPrompt);

  yield* ipc.handle(getServerExposureState);
  yield* ipc.handle(setServerExposureMode);
  yield* ipc.handle(setTailscaleServeEnabled);
  yield* ipc.handle(reconcileTailscaleServe);
  yield* ipc.handle(getAdvertisedEndpoints);
  yield* ipc.handle(listLanPeers);
  yield* ipc.handle(getLanDiscoveryState);
  yield* ipc.handle(requestLanPairing);
  yield* ipc.handle(completeLanPairing);

  yield* ipc.handle(getWslState);
  yield* ipc.handle(setWslBackendEnabled);
  yield* ipc.handle(setWslDistro);
  yield* ipc.handle(setWslOnly);
  yield* ipc.handle(getLaunchAtStartupState);
  yield* ipc.handle(setLaunchAtStartupEnabled);

  yield* ipc.handle(getDesktopPermissions);
  yield* ipc.handle(requestDesktopPermission);
  yield* ipc.handle(openDesktopPermissionSettings);
  yield* ipc.handle(completeDesktopPermissionsOnboarding);
  yield* ipc.handle(relaunchForDesktopPermissions);
  yield* ipc.handle(relaunchForDatabaseCompaction);

  yield* ipc.handle(pickFolder);
  yield* ipc.handle(confirm);
  yield* ipc.handle(setTheme);
  yield* ipc.handle(showContextMenu);
  yield* ipc.handle(openExternal);
  yield* ipc.handle(saveThreadExportJson);
  yield* ipc.handle(revealFile);
  yield* ipc.handle(openPath);
  yield* ipc.handle(writeComposerClipboard);
  yield* ipc.handle(setVoiceCaptureSystemAudioMuted);
  yield* ipc.handle(transcribeVoice);
  yield* ipc.handle(captureRemoteControlFrame);
  yield* ipc.handle(listRemoteControlCaptureSources);
  yield* ipc.handle(activateRemoteControlHost);
  yield* ipc.handle(sendRemoteControlInput);
  yield* ipc.handle(readRemoteControlPointerLock);
  yield* ipc.handle(resetRemoteControlInput);
  yield* ipc.handle(copyRemoteControlSelection);
  yield* ipc.handle(getHostElevationStatus);
  yield* ipc.handle(installWindowsElevationService);
  yield* ipc.handle(uninstallWindowsElevationService);
  yield* ipc.handle(pollHostElevationPrompt);
  yield* ipc.handle(applyHostElevationResponse);
  yield* ipc.handle(setPasskeyApprovalRequired);
  yield* ipc.handle(resolvePasskeyVerification);
  yield* ipc.handle(startFileDrag);
  yield* ipc.handle(publishMenuBarStats);
  yield* ipc.handle(reportPrimaryConnection);
  yield* ipc.handle(setOrchestratorBubbleVisible);
  yield* ipc.handle(publishOrchestratorBubbleState);
  yield* ipc.handle(beginOrchestratorBubbleDrag);
  yield* ipc.handle(moveOrchestratorBubble);
  yield* ipc.handle(endOrchestratorBubbleDrag);
  yield* ipc.handle(setOrchestratorBubbleInteractive);
  yield* ipc.handle(openOrchestratorFromBubble);
  yield* ipc.handle(toggleOrchestratorVoiceFromBubble);
  for (const previewMethod of PreviewIpc.methods) {
    yield* ipc.handle(previewMethod);
  }
  yield* ipc.handle(PreviewIpc.passkeysSnapshot);
  yield* ipc.handle(PreviewIpc.passkeysSetSite);
  yield* ipc.handle(PreviewIpc.passkeysRemove);
});

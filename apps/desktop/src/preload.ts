import type {
  DesktopBridge,
  DesktopPasskeyVerificationRequest,
  DesktopPreviewHumanVerificationSignal,
  DesktopOrchestratorBubbleState,
  DesktopPreviewPointerEvent,
  DesktopPreviewNewTabRequest,
  DesktopPreviewRecordingFrame,
  DesktopPreviewRemoteFrame,
  DesktopPreviewTabState,
} from "@t3tools/contracts";
import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";

import * as IpcChannels from "./ipc/channels.ts";
import { EDITABLE_FOCUS_SELECTOR, isTypingSurfaceInput } from "./preview/userInputSurfaces.ts";

// Chromium's main-process `input-event` coverage varies by platform and input
// device. Report trusted renderer presses as a second, explicit signal so a
// click or tap anywhere in the app always pauses Preview automation. Keyboard
// events are included for the same reason; duplicate reports only refresh the
// same cooldown timestamp.
const LAST_USER_FOCUS_ATTRIBUTE = "data-t3-last-user-focus";
// Only typing surfaces qualify. A click on a button or a sidebar thread row
// must not move the marker — a reclaimed keystroke has to land somewhere the
// user can actually type, so non-editable clicks keep the previous marker.
// The same rule now decides whether the input arms the automation cooldown.

const rememberUserFocusTarget = (fallbackTarget?: EventTarget | null): void => {
  const active = document.activeElement;
  const fallback = fallbackTarget instanceof HTMLElement ? fallbackTarget : null;
  const candidate =
    active instanceof HTMLElement && active.matches(EDITABLE_FOCUS_SELECTOR)
      ? active
      : (fallback?.closest<HTMLElement>(EDITABLE_FOCUS_SELECTOR) ?? null);
  if (!candidate) return;
  document.querySelectorAll(`[${LAST_USER_FOCUS_ATTRIBUTE}]`).forEach((element) => {
    if (element !== candidate) element.removeAttribute(LAST_USER_FOCUS_ATTRIBUTE);
  });
  candidate.setAttribute(LAST_USER_FOCUS_ATTRIBUTE, "true");
};

const reportUserInput = (event: Event): void => {
  if (!event.isTrusted) return;
  const active = document.activeElement;
  const target = event.target;
  // Only a caret the user actually owns defers automation. Reading the app —
  // clicking threads, tabs, buttons — must leave agents free to work.
  if (
    isTypingSurfaceInput({
      eventType: event.type,
      activeElementIsEditable:
        active instanceof HTMLElement && active.matches(EDITABLE_FOCUS_SELECTOR),
      targetIsInsideEditable:
        target instanceof HTMLElement && target.closest(EDITABLE_FOCUS_SELECTOR) !== null,
    })
  ) {
    // Say what the input was. The desktop's hold is one timestamp, and a
    // source producing trusted events at machine rate (a stuck key, a
    // chattering button, a loop) held every agent for hours in 2026-09
    // before anyone could name it. Keys stay private: only non-printing
    // names cross, a character is reported as "<char>".
    ipcRenderer.send(IpcChannels.PREVIEW_USER_INPUT_CHANNEL, {
      eventType: event.type,
      repeat: event instanceof KeyboardEvent ? event.repeat : false,
      ...(event instanceof KeyboardEvent
        ? { key: event.key.length === 1 ? "<char>" : event.key }
        : {}),
      ...(event instanceof PointerEvent
        ? { pointerType: event.pointerType, button: event.button }
        : {}),
    });
  }
  // Pointer default handling and React thread switches can move focus after the
  // capture listener runs. Remember both the immediate and next-frame target
  // so the first key after an agent focus steal returns to the newly mounted
  // composer instead of being lost or sent to the page.
  if (event.type === "pointerdown") {
    queueMicrotask(() => rememberUserFocusTarget(event.target));
    requestAnimationFrame(() => rememberUserFocusTarget(event.target));
  } else if (event.type === "keydown") {
    rememberUserFocusTarget(event.target);
  }
};

window.addEventListener("pointerdown", reportUserInput, true);
window.addEventListener("keydown", reportUserInput, true);

function unwrapEnsureSshEnvironmentResult(result: unknown) {
  if (
    typeof result === "object" &&
    result !== null &&
    "type" in result &&
    result.type === IpcChannels.SSH_PASSWORD_PROMPT_CANCELLED_RESULT
  ) {
    const message =
      "message" in result && typeof result.message === "string"
        ? result.message
        : "SSH authentication cancelled.";
    throw new Error(message);
  }
  return result as Awaited<ReturnType<DesktopBridge["ensureSshEnvironment"]>>;
}

contextBridge.exposeInMainWorld("desktopBridge", {
  getAppZoomFactor: () => webFrame.getZoomFactor(),
  getAppBranding: () => {
    const result = ipcRenderer.sendSync(IpcChannels.GET_APP_BRANDING_CHANNEL);
    if (typeof result !== "object" || result === null) {
      return null;
    }
    return result as ReturnType<DesktopBridge["getAppBranding"]>;
  },
  getLocalEnvironmentBootstraps: () => {
    const result = ipcRenderer.sendSync(IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL);
    if (!Array.isArray(result)) {
      return [];
    }
    return result as ReturnType<DesktopBridge["getLocalEnvironmentBootstraps"]>;
  },
  getLocalEnvironmentBootstrapsAsync: async () => {
    const result = await ipcRenderer.invoke(
      IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_ASYNC_CHANNEL,
    );
    if (!Array.isArray(result)) {
      return [];
    }
    return result as Awaited<
      ReturnType<NonNullable<DesktopBridge["getLocalEnvironmentBootstrapsAsync"]>>
    >;
  },
  getLocalEnvironmentBearerToken: () =>
    ipcRenderer.invoke(IpcChannels.GET_LOCAL_ENVIRONMENT_BEARER_TOKEN_CHANNEL),
  getClientSettings: () => ipcRenderer.invoke(IpcChannels.GET_CLIENT_SETTINGS_CHANNEL),
  setClientSettings: (settings) =>
    ipcRenderer.invoke(IpcChannels.SET_CLIENT_SETTINGS_CHANNEL, settings),
  getConnectionCatalog: () => ipcRenderer.invoke(IpcChannels.GET_CONNECTION_CATALOG_CHANNEL),
  setConnectionCatalog: (catalog) =>
    ipcRenderer.invoke(IpcChannels.SET_CONNECTION_CATALOG_CHANNEL, catalog),
  clearConnectionCatalog: () => ipcRenderer.invoke(IpcChannels.CLEAR_CONNECTION_CATALOG_CHANNEL),
  discoverSshHosts: () => ipcRenderer.invoke(IpcChannels.DISCOVER_SSH_HOSTS_CHANNEL),
  ensureSshEnvironment: async (target, options) =>
    unwrapEnsureSshEnvironmentResult(
      await ipcRenderer.invoke(IpcChannels.ENSURE_SSH_ENVIRONMENT_CHANNEL, {
        target,
        ...(options === undefined ? {} : { options }),
      }),
    ),
  disconnectSshEnvironment: (target) =>
    ipcRenderer.invoke(IpcChannels.DISCONNECT_SSH_ENVIRONMENT_CHANNEL, target),
  fetchSshEnvironmentDescriptor: (httpBaseUrl) =>
    ipcRenderer.invoke(IpcChannels.FETCH_SSH_ENVIRONMENT_DESCRIPTOR_CHANNEL, { httpBaseUrl }),
  bootstrapSshBearerSession: (httpBaseUrl, credential) =>
    ipcRenderer.invoke(IpcChannels.BOOTSTRAP_SSH_BEARER_SESSION_CHANNEL, {
      httpBaseUrl,
      credential,
    }),
  fetchSshSessionState: (httpBaseUrl, bearerToken) =>
    ipcRenderer.invoke(IpcChannels.FETCH_SSH_SESSION_STATE_CHANNEL, { httpBaseUrl, bearerToken }),
  issueSshWebSocketTicket: (httpBaseUrl, bearerToken) =>
    ipcRenderer.invoke(IpcChannels.ISSUE_SSH_WEBSOCKET_TOKEN_CHANNEL, { httpBaseUrl, bearerToken }),
  onSshPasswordPrompt: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, request: unknown) => {
      if (typeof request !== "object" || request === null) return;
      listener(request as Parameters<typeof listener>[0]);
    };

    ipcRenderer.on(IpcChannels.SSH_PASSWORD_PROMPT_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.SSH_PASSWORD_PROMPT_CHANNEL, wrappedListener);
    };
  },
  resolveSshPasswordPrompt: (requestId, password) =>
    ipcRenderer.invoke(IpcChannels.RESOLVE_SSH_PASSWORD_PROMPT_CHANNEL, { requestId, password }),
  getServerExposureState: () => ipcRenderer.invoke(IpcChannels.GET_SERVER_EXPOSURE_STATE_CHANNEL),
  setServerExposureMode: (mode) =>
    ipcRenderer.invoke(IpcChannels.SET_SERVER_EXPOSURE_MODE_CHANNEL, mode),
  setTailscaleServeEnabled: (input) =>
    ipcRenderer.invoke(IpcChannels.SET_TAILSCALE_SERVE_ENABLED_CHANNEL, input),
  reconcileTailscaleServe: () => ipcRenderer.invoke(IpcChannels.RECONCILE_TAILSCALE_SERVE_CHANNEL),
  getAdvertisedEndpoints: () => ipcRenderer.invoke(IpcChannels.GET_ADVERTISED_ENDPOINTS_CHANNEL),
  listLanPeers: () => ipcRenderer.invoke(IpcChannels.LIST_LAN_PEERS_CHANNEL),
  getLanDiscoveryState: () => ipcRenderer.invoke(IpcChannels.GET_LAN_DISCOVERY_STATE_CHANNEL),
  requestLanPairing: (input) => ipcRenderer.invoke(IpcChannels.REQUEST_LAN_PAIRING_CHANNEL, input),
  completeLanPairing: (input) =>
    ipcRenderer.invoke(IpcChannels.COMPLETE_LAN_PAIRING_CHANNEL, input),
  onLanPairingEvent: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, event: unknown) => {
      if (typeof event !== "object" || event === null) return;
      listener(event as Parameters<typeof listener>[0]);
    };
    ipcRenderer.on(IpcChannels.LAN_PAIRING_EVENT_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.LAN_PAIRING_EVENT_CHANNEL, wrappedListener);
    };
  },
  getWslState: () => ipcRenderer.invoke(IpcChannels.GET_WSL_STATE_CHANNEL),
  setWslBackendEnabled: (enabled) =>
    ipcRenderer.invoke(IpcChannels.SET_WSL_BACKEND_ENABLED_CHANNEL, enabled),
  setWslDistro: (distro) => ipcRenderer.invoke(IpcChannels.SET_WSL_DISTRO_CHANNEL, distro),
  setWslOnly: (enabled) => ipcRenderer.invoke(IpcChannels.SET_WSL_ONLY_CHANNEL, enabled),
  getLaunchAtStartupState: () =>
    ipcRenderer.invoke(IpcChannels.GET_LAUNCH_AT_STARTUP_STATE_CHANNEL),
  setLaunchAtStartupEnabled: (enabled) =>
    ipcRenderer.invoke(IpcChannels.SET_LAUNCH_AT_STARTUP_ENABLED_CHANNEL, enabled),
  pickFolder: (options) => ipcRenderer.invoke(IpcChannels.PICK_FOLDER_CHANNEL, options),
  confirm: (message) => ipcRenderer.invoke(IpcChannels.CONFIRM_CHANNEL, message),
  setTheme: (theme) => ipcRenderer.invoke(IpcChannels.SET_THEME_CHANNEL, theme),
  showContextMenu: (items, position) =>
    ipcRenderer.invoke(IpcChannels.CONTEXT_MENU_CHANNEL, {
      items,
      ...(position === undefined ? {} : { position }),
    }),
  openExternal: (url: string) => ipcRenderer.invoke(IpcChannels.OPEN_EXTERNAL_CHANNEL, url),
  saveThreadExportJson: (input) =>
    ipcRenderer.invoke(IpcChannels.SAVE_THREAD_EXPORT_JSON_CHANNEL, input),
  revealFile: (path) => ipcRenderer.invoke(IpcChannels.REVEAL_FILE_CHANNEL, path),
  openPath: (path) => ipcRenderer.invoke(IpcChannels.OPEN_PATH_CHANNEL, path),
  writeComposerClipboard: (input) =>
    ipcRenderer.invoke(IpcChannels.WRITE_COMPOSER_CLIPBOARD_CHANNEL, input),
  setVoiceCaptureSystemAudioMuted: (input) =>
    ipcRenderer.invoke(IpcChannels.SET_VOICE_CAPTURE_SYSTEM_AUDIO_MUTED_CHANNEL, input),
  transcribeVoice: (input) => ipcRenderer.invoke(IpcChannels.TRANSCRIBE_VOICE_CHANNEL, input),
  captureRemoteControlFrame: (input) =>
    ipcRenderer.invoke(IpcChannels.REMOTE_CONTROL_CAPTURE_FRAME_CHANNEL, input),
  listRemoteControlCaptureSources: () =>
    ipcRenderer.invoke(IpcChannels.REMOTE_CONTROL_CAPTURE_SOURCES_CHANNEL, {}),
  activateRemoteControlHost: () =>
    ipcRenderer.invoke(IpcChannels.REMOTE_CONTROL_ACTIVATE_HOST_CHANNEL, {}),
  sendRemoteControlInput: (payload) =>
    ipcRenderer.invoke(IpcChannels.REMOTE_CONTROL_SEND_INPUT_CHANNEL, payload),
  resetRemoteControlInput: () =>
    ipcRenderer.invoke(IpcChannels.REMOTE_CONTROL_RESET_INPUT_CHANNEL, {}),
  copyRemoteControlSelection: () =>
    ipcRenderer.invoke(IpcChannels.REMOTE_CONTROL_COPY_SELECTION_CHANNEL, {}),
  readRemoteControlPointerLock: () =>
    ipcRenderer.invoke(IpcChannels.REMOTE_CONTROL_POINTER_LOCK_CHANNEL, {}),
  startFileDrag: (path) => ipcRenderer.invoke(IpcChannels.START_FILE_DRAG_CHANNEL, path),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  onMenuAction: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, action: unknown) => {
      if (typeof action !== "string") return;
      listener(action);
    };

    ipcRenderer.on(IpcChannels.MENU_ACTION_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.MENU_ACTION_CHANNEL, wrappedListener);
    };
  },
  getWindowFullscreenState: () =>
    ipcRenderer.sendSync(IpcChannels.GET_WINDOW_FULLSCREEN_STATE_CHANNEL) === true,
  onWindowFullscreenStateChange: (listener) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, fullscreen: unknown) => {
      if (typeof fullscreen !== "boolean") return;
      listener(fullscreen);
    };

    ipcRenderer.on(IpcChannels.WINDOW_FULLSCREEN_STATE_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.WINDOW_FULLSCREEN_STATE_CHANNEL, wrappedListener);
    };
  },
  onIntentionalShutdown: (listener) => {
    const wrappedListener = () => listener();
    ipcRenderer.on(IpcChannels.INTENTIONAL_SHUTDOWN_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(IpcChannels.INTENTIONAL_SHUTDOWN_CHANNEL, wrappedListener);
    };
  },
  relaunchForDatabaseCompaction: () =>
    ipcRenderer.invoke(IpcChannels.RELAUNCH_FOR_DATABASE_COMPACTION_CHANNEL),
  permissions: {
    getSnapshot: () => ipcRenderer.invoke(IpcChannels.GET_DESKTOP_PERMISSIONS_CHANNEL),
    request: (input) => ipcRenderer.invoke(IpcChannels.REQUEST_DESKTOP_PERMISSION_CHANNEL, input),
    openSystemSettings: (input) =>
      ipcRenderer.invoke(IpcChannels.OPEN_DESKTOP_PERMISSION_SETTINGS_CHANNEL, input),
    completeOnboarding: () =>
      ipcRenderer.invoke(IpcChannels.COMPLETE_DESKTOP_PERMISSIONS_ONBOARDING_CHANNEL),
    relaunch: () => ipcRenderer.invoke(IpcChannels.RELAUNCH_FOR_DESKTOP_PERMISSIONS_CHANNEL),
  },
  preview: {
    createTab: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_CREATE_TAB_CHANNEL, { tabId }),
    closeTab: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_CLOSE_TAB_CHANNEL, { tabId }),
    registerWebview: (tabId, webContentsId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_REGISTER_WEBVIEW_CHANNEL, { tabId, webContentsId }),
    setUiActivity: (tabId, leaseId, active) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_UI_ACTIVITY_CHANNEL, {
        tabId,
        leaseId,
        active,
      }),
    navigate: (tabId, url) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_NAVIGATE_CHANNEL, { tabId, url }),
    goBack: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_GO_BACK_CHANNEL, { tabId }),
    goForward: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_GO_FORWARD_CHANNEL, { tabId }),
    refresh: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_REFRESH_CHANNEL, { tabId }),
    zoomIn: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_ZOOM_IN_CHANNEL, { tabId }),
    zoomOut: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_ZOOM_OUT_CHANNEL, { tabId }),
    resetZoom: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_RESET_ZOOM_CHANNEL, { tabId }),
    hardReload: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_HARD_RELOAD_CHANNEL, { tabId }),
    setColorScheme: (tabId, colorScheme) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_COLOR_SCHEME_CHANNEL, { tabId, colorScheme }),
    openDevTools: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_OPEN_DEVTOOLS_CHANNEL, { tabId }),
    toggleDevTools: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_TOGGLE_DEVTOOLS_CHANNEL, { tabId }),
    clearDiagnostics: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_CLEAR_DIAGNOSTICS_CHANNEL, { tabId }),
    clearCookies: () => ipcRenderer.invoke(IpcChannels.PREVIEW_CLEAR_COOKIES_CHANNEL),
    clearCache: () => ipcRenderer.invoke(IpcChannels.PREVIEW_CLEAR_CACHE_CHANNEL),
    forgetDownloadDomains: () =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_FORGET_DOWNLOAD_DOMAINS_CHANNEL),
    credentials: {
      list: () => ipcRenderer.invoke(IpcChannels.PREVIEW_CREDENTIAL_LIST_CHANNEL),
      save: (input) => ipcRenderer.invoke(IpcChannels.PREVIEW_CREDENTIAL_SAVE_CHANNEL, input),
      remove: (id) => ipcRenderer.invoke(IpcChannels.PREVIEW_CREDENTIAL_REMOVE_CHANNEL, { id }),
      listForTab: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_CREDENTIAL_LIST_FOR_TAB_CHANNEL, { tabId }),
      fill: (tabId, input, expiresAt) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_CREDENTIAL_FILL_CHANNEL, {
          tabId,
          input,
          ...(expiresAt === undefined ? {} : { expiresAt }),
        }),
    },
    passkeys: {
      snapshot: () => ipcRenderer.invoke(IpcChannels.PREVIEW_PASSKEYS_SNAPSHOT_CHANNEL),
      setSite: (input) => ipcRenderer.invoke(IpcChannels.PREVIEW_PASSKEYS_SET_SITE_CHANNEL, input),
      remove: (input) => ipcRenderer.invoke(IpcChannels.PREVIEW_PASSKEYS_REMOVE_CHANNEL, input),
    },
    getPreviewConfig: (environmentId, threadId, browserProfile) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_GET_CONFIG_CHANNEL, {
        environmentId,
        ...(threadId ? { threadId } : {}),
        ...(browserProfile ? { browserProfile } : {}),
      }),
    reconcileBrowserProfiles: (inventory) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_RECONCILE_PROFILES_CHANNEL, inventory),
    accounts: {
      snapshot: (input) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_ACCOUNTS_SNAPSHOT_CHANNEL, input ?? {}),
      signOut: (input) => ipcRenderer.invoke(IpcChannels.PREVIEW_ACCOUNTS_SIGN_OUT_CHANNEL, input),
      link: (input) => ipcRenderer.invoke(IpcChannels.PREVIEW_ACCOUNTS_LINK_CHANNEL, input),
      answerPrompt: (id, answer, fillForTab) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_ACCOUNTS_ANSWER_PROMPT_CHANNEL, {
          id,
          answer,
          ...(fillForTab === undefined ? {} : { fillForTab }),
        }),
      onEvent: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, event: unknown) => {
          listener(event as Parameters<typeof listener>[0]);
        };
        ipcRenderer.on(IpcChannels.PREVIEW_ACCOUNTS_EVENT_CHANNEL, wrappedListener);
        return () => {
          ipcRenderer.removeListener(IpcChannels.PREVIEW_ACCOUNTS_EVENT_CHANNEL, wrappedListener);
        };
      },
    },
    setPreviewDownloadDirectory: (directory, environmentId, threadId, browserProfile) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_DOWNLOAD_DIRECTORY_CHANNEL, {
        environmentId,
        directory,
        ...(threadId ? { threadId } : {}),
        ...(browserProfile ? { browserProfile } : {}),
      }),
    setAnnotationTheme: (theme) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_ANNOTATION_THEME_CHANNEL, { theme }),
    pickElement: (tabId) => ipcRenderer.invoke(IpcChannels.PREVIEW_PICK_ELEMENT_CHANNEL, { tabId }),
    cancelPickElement: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_CANCEL_PICK_ELEMENT_CHANNEL, { tabId }),
    captureScreenshot: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_CAPTURE_SCREENSHOT_CHANNEL, { tabId }),
    getTabVideoSource: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_GET_TAB_VIDEO_SOURCE_CHANNEL, { tabId }),
    onTabVideoSourceChanged: (listener) => {
      const changed = (_event: Electron.IpcRendererEvent, tabId: unknown) => {
        if (typeof tabId === "string") listener(tabId);
      };
      ipcRenderer.on(IpcChannels.PREVIEW_TAB_VIDEO_SOURCE_CHANGED_CHANNEL, changed);
      return () =>
        ipcRenderer.removeListener(IpcChannels.PREVIEW_TAB_VIDEO_SOURCE_CHANGED_CHANNEL, changed);
    },
    getTabAudioSource: (tabId) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_GET_TAB_AUDIO_SOURCE_CHANNEL, { tabId }),
    revealArtifact: (path) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_REVEAL_ARTIFACT_CHANNEL, { path }),
    revealPreviewDownload: (path) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_REVEAL_DOWNLOAD_CHANNEL, { path }),
    answerPreviewDownloadApproval: (id, decision) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_ANSWER_DOWNLOAD_APPROVAL_CHANNEL, { id, decision }),
    setTabController: (tabId, controller) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_SET_TAB_CONTROLLER_CHANNEL, { tabId, controller }),
    copyArtifactToClipboard: (path) =>
      ipcRenderer.invoke(IpcChannels.PREVIEW_COPY_ARTIFACT_CHANNEL, { path }),
    pictureInPicture: {
      open: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_PICTURE_IN_PICTURE_OPEN_CHANNEL, { tabId }),
      close: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_PICTURE_IN_PICTURE_CLOSE_CHANNEL, { tabId }),
    },
    recording: {
      startScreencast: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_RECORDING_START_CHANNEL, { tabId }),
      stopScreencast: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_RECORDING_STOP_CHANNEL, { tabId }),
      save: (tabId, mimeType, data) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_RECORDING_SAVE_CHANNEL, {
          tabId,
          mimeType,
          data,
        }),
      onFrame: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, frame: unknown) => {
          if (typeof frame !== "object" || frame === null) return;
          listener(frame as DesktopPreviewRecordingFrame);
        };
        ipcRenderer.on(IpcChannels.PREVIEW_RECORDING_FRAME_CHANNEL, wrappedListener);
        return () =>
          ipcRenderer.removeListener(IpcChannels.PREVIEW_RECORDING_FRAME_CHANNEL, wrappedListener);
      },
    },
    remoteFrames: {
      start: (tabId, size) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_REMOTE_FRAMES_START_CHANNEL, { tabId, ...size }),
      stop: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_REMOTE_FRAMES_STOP_CHANNEL, { tabId }),
      refresh: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_REMOTE_FRAMES_REFRESH_CHANNEL, { tabId }),
      onFrame: (listener) => {
        const wrappedListener = (_event: Electron.IpcRendererEvent, frame: unknown) => {
          if (typeof frame !== "object" || frame === null) return;
          listener(frame as DesktopPreviewRemoteFrame);
        };
        ipcRenderer.on(IpcChannels.PREVIEW_REMOTE_FRAME_CHANNEL, wrappedListener);
        return () =>
          ipcRenderer.removeListener(IpcChannels.PREVIEW_REMOTE_FRAME_CHANNEL, wrappedListener);
      },
    },
    automation: {
      renewForeground: () =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_RENEW_FOREGROUND_CHANNEL),
      status: (tabId) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_STATUS_CHANNEL, { tabId }),
      snapshot: (tabId, thumbnail) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_SNAPSHOT_CHANNEL, {
          tabId,
          ...(thumbnail ? { thumbnail } : {}),
        }),
      click: (tabId, input, expiresAt, remoteUserInput) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_CLICK_CHANNEL, {
          tabId,
          input,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...(remoteUserInput ? { remoteUserInput } : {}),
        }),
      drag: (tabId, input, expiresAt, remoteUserInput) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_DRAG_CHANNEL, {
          tabId,
          input,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...(remoteUserInput ? { remoteUserInput } : {}),
        }),
      contextMenu: (tabId, input, expiresAt, remoteUserInput) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_CONTEXT_MENU_CHANNEL, {
          tabId,
          input,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...(remoteUserInput ? { remoteUserInput } : {}),
        }),
      type: (tabId, input, expiresAt, remoteUserInput) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_TYPE_CHANNEL, {
          tabId,
          input,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...(remoteUserInput ? { remoteUserInput } : {}),
        }),
      upload: (tabId, input) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_UPLOAD_CHANNEL, { tabId, input }),
      selectOption: (tabId, input) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_SELECT_OPTION_CHANNEL, { tabId, input }),
      press: (tabId, input, expiresAt, remoteUserInput) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_PRESS_CHANNEL, {
          tabId,
          input,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...(remoteUserInput ? { remoteUserInput } : {}),
        }),
      scroll: (tabId, input) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_SCROLL_CHANNEL, { tabId, input }),
      evaluate: (tabId, input) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_EVALUATE_CHANNEL, { tabId, input }),
      waitFor: (tabId, input) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_WAIT_FOR_CHANNEL, { tabId, input }),
      waitForDownload: (tabId, input) =>
        ipcRenderer.invoke(IpcChannels.PREVIEW_AUTOMATION_WAIT_FOR_DOWNLOAD_CHANNEL, {
          tabId,
          input,
        }),
    },
    onStateChange: (listener) => {
      const wrappedListener = (
        _event: Electron.IpcRendererEvent,
        tabId: unknown,
        state: unknown,
      ) => {
        if (typeof tabId !== "string" || typeof state !== "object" || state === null) return;
        listener(tabId, state as DesktopPreviewTabState);
      };
      ipcRenderer.on(IpcChannels.PREVIEW_STATE_CHANGE_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.PREVIEW_STATE_CHANGE_CHANNEL, wrappedListener);
    },
    onPointerEvent: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, pointerEvent: unknown) => {
        if (typeof pointerEvent !== "object" || pointerEvent === null) return;
        listener(pointerEvent as DesktopPreviewPointerEvent);
      };
      ipcRenderer.on(IpcChannels.PREVIEW_POINTER_EVENT_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.PREVIEW_POINTER_EVENT_CHANNEL, wrappedListener);
    },
    onNewTabRequested: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, request: unknown) => {
        if (typeof request !== "object" || request === null) return;
        const sourceTabId = "sourceTabId" in request ? request.sourceTabId : undefined;
        const url = "url" in request ? request.url : undefined;
        if (typeof sourceTabId !== "string" || typeof url !== "string") return;
        listener({
          sourceTabId,
          url,
          ...("background" in request && request.background === true ? { background: true } : {}),
        } satisfies DesktopPreviewNewTabRequest);
      };
      ipcRenderer.on(IpcChannels.PREVIEW_NEW_TAB_REQUEST_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.PREVIEW_NEW_TAB_REQUEST_CHANNEL, wrappedListener);
    },
    onHumanVerificationSignal: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, signal: unknown) => {
        if (typeof signal !== "object" || signal === null) return;
        const record = signal as Record<string, unknown>;
        if (
          (record["kind"] !== "cf-mitigated-challenge" &&
            record["kind"] !== "cloudflare-reachability") ||
          typeof record["webContentsId"] !== "number" ||
          !Number.isInteger(record["webContentsId"]) ||
          typeof record["url"] !== "string" ||
          typeof record["observedAt"] !== "string"
        ) {
          return;
        }
        listener(signal as DesktopPreviewHumanVerificationSignal);
      };
      ipcRenderer.on(IpcChannels.PREVIEW_HUMAN_VERIFICATION_SIGNAL_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(
          IpcChannels.PREVIEW_HUMAN_VERIFICATION_SIGNAL_CHANNEL,
          wrappedListener,
        );
    },
  },
  reportPrimaryConnection: (phase) =>
    ipcRenderer.invoke(IpcChannels.REPORT_PRIMARY_CONNECTION_CHANNEL, phase),
  publishMenuBarStats: (stats) =>
    ipcRenderer.invoke(IpcChannels.MENU_BAR_PUBLISH_STATS_CHANNEL, stats),
  orchestratorBubble: {
    setVisible: (visible) =>
      ipcRenderer.invoke(IpcChannels.ORCHESTRATOR_BUBBLE_SET_VISIBLE_CHANNEL, visible),
    publishState: (state) =>
      ipcRenderer.invoke(IpcChannels.ORCHESTRATOR_BUBBLE_PUBLISH_STATE_CHANNEL, state),
    onState: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, state: unknown) => {
        if (typeof state !== "object" || state === null) return;
        listener(state as DesktopOrchestratorBubbleState);
      };
      ipcRenderer.on(IpcChannels.ORCHESTRATOR_BUBBLE_STATE_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.ORCHESTRATOR_BUBBLE_STATE_CHANNEL, wrappedListener);
    },
    move: (position) => ipcRenderer.invoke(IpcChannels.ORCHESTRATOR_BUBBLE_MOVE_CHANNEL, position),
    beginDrag: () => ipcRenderer.invoke(IpcChannels.ORCHESTRATOR_BUBBLE_DRAG_START_CHANNEL),
    dragEnd: () => ipcRenderer.invoke(IpcChannels.ORCHESTRATOR_BUBBLE_DRAG_END_CHANNEL),
    setInteractive: (interactive) =>
      ipcRenderer.invoke(IpcChannels.ORCHESTRATOR_BUBBLE_SET_INTERACTIVE_CHANNEL, interactive),
    open: () => ipcRenderer.invoke(IpcChannels.ORCHESTRATOR_BUBBLE_OPEN_CHANNEL),
    toggleVoice: () => ipcRenderer.invoke(IpcChannels.ORCHESTRATOR_BUBBLE_TOGGLE_VOICE_CHANNEL),
    onVoiceToggleRequested: (listener) => {
      const wrappedListener = () => listener();
      ipcRenderer.on(IpcChannels.ORCHESTRATOR_VOICE_TOGGLE_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(IpcChannels.ORCHESTRATOR_VOICE_TOGGLE_CHANNEL, wrappedListener);
    },
  },
  hostElevation: {
    getStatus: () => ipcRenderer.invoke(IpcChannels.HOST_ELEVATION_GET_STATUS_CHANNEL, {}),
    installWindowsService: () =>
      ipcRenderer.invoke(IpcChannels.HOST_ELEVATION_INSTALL_WINDOWS_SERVICE_CHANNEL, {}),
    uninstallWindowsService: () =>
      ipcRenderer.invoke(IpcChannels.HOST_ELEVATION_UNINSTALL_WINDOWS_SERVICE_CHANNEL, {}),
    pollPrompt: (options) =>
      ipcRenderer.invoke(IpcChannels.HOST_ELEVATION_POLL_PROMPT_CHANNEL, options ?? {}),
    applyPromptResponse: (input) =>
      ipcRenderer.invoke(IpcChannels.HOST_ELEVATION_APPLY_RESPONSE_CHANNEL, input),
    setPasskeyApprovalRequired: (required) =>
      ipcRenderer.invoke(IpcChannels.HOST_ELEVATION_SET_PASSKEY_APPROVAL_REQUIRED_CHANNEL, {
        required,
      }),
    onPasskeyVerificationRequested: (listener) => {
      const wrappedListener = (_event: Electron.IpcRendererEvent, request: unknown) => {
        if (typeof request !== "object" || request === null) return;
        listener(request as DesktopPasskeyVerificationRequest);
      };
      ipcRenderer.on(IpcChannels.HOST_ELEVATION_PASSKEY_REQUESTED_CHANNEL, wrappedListener);
      return () =>
        ipcRenderer.removeListener(
          IpcChannels.HOST_ELEVATION_PASSKEY_REQUESTED_CHANNEL,
          wrappedListener,
        );
    },
    resolvePasskeyVerification: (requestId, approved) =>
      ipcRenderer.invoke(IpcChannels.HOST_ELEVATION_RESOLVE_PASSKEY_VERIFICATION_CHANNEL, {
        requestId,
        approved,
      }),
  },
} satisfies DesktopBridge);

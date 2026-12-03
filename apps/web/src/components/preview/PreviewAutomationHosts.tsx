"use client";

import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { mediaChannelUrl } from "@t3tools/client-runtime/media/media-channel-socket";
import {
  FILL_PREVIEW_VIEWPORT,
  PREVIEW_AUTOMATION_OPERATIONS,
  type EnvironmentId,
  type PreviewAutomationCloseResult,
  type PreviewAutomationNavigateInput,
  type PreviewAutomationOpenInput,
  type PreviewAutomationOpenResult,
  type PreviewAutomationResizeInput,
  type PreviewAutomationResizeResult,
  type PreviewAutomationSetColorSchemeInput,
  type PreviewAutomationSetColorSchemeResult,
  type PreviewAutomationSnapshot,
  type PreviewAutomationHost as PreviewAutomationHostState,
  type PreviewAutomationRequest,
  type DesktopPreviewTabState,
  type PreviewRemoteFrameDemand,
  type PreviewMediaDemand,
  type PreviewTabAudioTarget,
  type PreviewAutomationStatus,
  type PreviewCredentialVaultCommand,
  type PreviewRenderedViewportSize,
  type PreviewViewportSetting,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolvePreviewViewport } from "@t3tools/shared/previewViewport";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Atom } from "effect/unstable/reactivity";
import { readPreviewDiagnostic } from "./previewDiagnosticDeadline";

import {
  applyPreviewServerSnapshot,
  beginPreviewSessionClose,
  readActivePreviewSessions,
  readThreadPreviewState,
  previewStateAtom,
  reconcilePreviewServerSessions,
  updatePreviewServerSnapshot,
} from "~/previewStateStore";
import { selectThreadPreviewMiniPlayer, usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { resolveBrowserNavigationTarget } from "~/browser/browserTargetResolver";
import {
  readActiveBrowserRecordingTargets,
  startBrowserRecording,
  stopBrowserRecording,
} from "~/browser/browserRecording";
import { resolveBrowserRecordingStopTarget } from "~/browser/browserRecordingScope";
import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";
import { runBrowserViewportMutation } from "~/browser/browserViewportActions";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { isElectron } from "~/env";
import {
  useEnvironmentHttpBaseUrl,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useThreadShells } from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { useAtomCommand } from "~/state/use-atom-command";
import { readPreparedConnection } from "~/state/session";

import { agentPointerFraction } from "./agentBrowserCursorLogic";
import { previewBridge } from "./previewBridge";
import { canCaptureTabAudio, captureTabAudio, createTabAudioStreamer } from "./tabAudioStreamer";
import { canEncodeRemoteFrames } from "./remoteFrames/remoteFrameEncoder";
import { createRemoteFrameEncoderPool } from "./remoteFrames/remoteFrameEncoderClient";
import { remoteFramePageState, remoteSavedLogins } from "./remoteFrames/remoteFramePageState";
import {
  canPublishPreviewMedia,
  capturePreviewTab,
  createPreviewMediaHost,
  type PreviewMediaHost,
} from "./remoteMedia/previewMediaHost";
import {
  createRemoteFrameStreamer,
  type RemoteFrameStreamer,
} from "./remoteFrames/remoteFrameStreamer";
import { closePreviewSession, reconcileLegacyPreviewClose } from "./closePreviewSession";
import {
  PreviewAutomationOperationError,
  PreviewAutomationHumanVerificationHostError,
  PreviewAutomationUserInControlHostError,
  PreviewAutomationOverlayTimeoutError,
  PreviewAutomationRecordingNotActiveError,
  PreviewAutomationForeignAgentTabHostError,
  PreviewAutomationTargetUnavailableError,
  PreviewAutomationViewportTimeoutError,
} from "./previewAutomationErrors";
import {
  getPreviewHumanVerification,
  inspectPreviewHumanVerification,
  reinspectPreviewHumanVerificationForAutomation,
} from "./previewHumanVerification";
import {
  previewAutomationOpenNeedsOverlay,
  previewPresentationNotice,
  shouldOpenPreviewMiniPlayer,
} from "./previewAutomationOpenReadiness";
import { presentPreviewAutomationTab } from "./presentPreviewAutomationTab";
import {
  assertPreviewRuntimeCurrent,
  waitForNavigationReadiness,
} from "./previewNavigationReadiness";
import { createPreviewAutomationRequestConsumerAtom } from "./previewAutomationRequestConsumer";
import { createPreviewAutomationClientId } from "./previewAutomationClientId";
import {
  findPreviewAutomationDomainTabs,
  needsPreviewAutomationSessionSync,
  previewAutomationDomainKey,
  resolvePreviewAutomationClosePlan,
  refusesImplicitActionOnHeldTab,
  resolvePreviewAutomationOpenTab,
  resolvePreviewAutomationTarget,
  skipHeldPreviewOpenTab,
} from "./previewAutomationTarget";
import {
  runPreviewAutomationLifecycleMutation,
  runPreviewAutomationPostCloseRefresh,
} from "./previewAutomationLifecycleQueue";
import {
  answerPreviewDownloadApproval,
  type PreviewDownloadApprovalDecision,
} from "./PreviewDownloadApprovalPrompt";
import { isPreviewViewportReady } from "./previewViewportReadiness";
import { shouldRollbackPreviewViewport } from "./previewViewportRollback";
import { isDesktopOwnedConnectionTarget } from "~/connection/desktopLocal";
import {
  isExclusiveAgentBrowserProfile,
  previewAutomationBrowserProfileRoot,
  previewAutomationThreadTabs,
  resolvePreviewAutomationThreadTarget,
} from "./previewAutomationThreadTarget";

/** The server's remote-view capture (`PreviewRemoteViewSnapshotInput`) rather than an agent's snapshot. */
const isRemoteViewSnapshotInput = (
  input: unknown,
): input is { readonly includeAgentPointer: true; readonly thumbnail?: true } =>
  typeof input === "object" &&
  input !== null &&
  (input as { readonly includeAgentPointer?: unknown }).includeAgentPointer === true;
const renewPreviewAutomationForeground = (): Promise<void> => {
  const automation = previewBridge?.automation;
  if (!automation) {
    return Promise.reject(new Error("Desktop preview automation bridge is unavailable."));
  }
  return automation.renewForeground();
};

const PREVIEW_PRESENTATION_SETTLE_TIMEOUT_MS = 500;

const waitForPreviewPresentation = async (runtimeTabId: string): Promise<void> => {
  const deadline = Date.now() + PREVIEW_PRESENTATION_SETTLE_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    if (useBrowserSurfaceStore.getState().byTabId[runtimeTabId]?.visible) return;
    await new Promise<void>((resolve) => window.setTimeout(resolve, 16));
  }
};

const waitForDesktopOverlay = async (
  threadRef: ScopedThreadRef,
  requestId: string,
  tabId: string,
  runtimeTabId: string,
  operation: PreviewAutomationRequest["operation"],
  timeoutMs: number,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const state = assertPreviewRuntimeCurrent(threadRef, tabId, runtimeTabId, {
      operation,
      requestId,
    });
    if (state.desktopByTabId[tabId] && previewBridge) {
      const status = await previewBridge.automation.status(runtimeTabId);
      if (status.available) return;
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
  }
  throw new PreviewAutomationOverlayTimeoutError({
    requestId,
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    timeoutMs,
  });
};

interface ExecutablePreviewWebview extends Element {
  readonly executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
}

const findPreviewWebview = (tabId: string): ExecutablePreviewWebview | null =>
  Array.from(document.querySelectorAll<ExecutablePreviewWebview>("webview[data-preview-tab]")).find(
    (candidate) => candidate.getAttribute("data-preview-tab") === tabId,
  ) ?? null;

const readWebviewViewport = async (
  webview: ExecutablePreviewWebview,
): Promise<PreviewRenderedViewportSize | null> => {
  const value = await webview.executeJavaScript(
    "({ width: window.innerWidth, height: window.innerHeight })",
  );
  if (typeof value !== "object" || value === null) return null;
  const { width, height } = value as { readonly width?: unknown; readonly height?: unknown };
  return typeof width === "number" &&
    Number.isInteger(width) &&
    width > 0 &&
    typeof height === "number" &&
    Number.isInteger(height) &&
    height > 0
    ? { width, height }
    : null;
};

const readRenderedViewport = async (
  runtimeTabId: string,
): Promise<PreviewRenderedViewportSize | null> => {
  const webview = findPreviewWebview(runtimeTabId);
  if (!webview) return null;
  return await readWebviewViewport(webview);
};

const readDeclaredViewport = (
  webview: ExecutablePreviewWebview | null,
): PreviewRenderedViewportSize | null => {
  const width = Number(webview?.getAttribute("data-preview-css-width"));
  const height = Number(webview?.getAttribute("data-preview-css-height"));
  return Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0
    ? { width, height }
    : null;
};

const waitForRenderedViewport = async (
  threadRef: ScopedThreadRef,
  tabId: string,
  runtimeTabId: string,
  setting: PreviewViewportSetting,
  timeoutMs: number,
  context: {
    readonly requestId: PreviewAutomationRequest["requestId"];
    readonly operation: PreviewAutomationRequest["operation"];
    readonly environmentId: EnvironmentId;
    readonly threadId: PreviewAutomationRequest["threadId"];
  },
): Promise<PreviewRenderedViewportSize> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    assertPreviewRuntimeCurrent(threadRef, tabId, runtimeTabId, context);
    try {
      const webview = findPreviewWebview(runtimeTabId);
      const appliedSettingKey = webview?.getAttribute("data-preview-viewport-key") ?? null;
      const declaredViewport = readDeclaredViewport(webview);
      // Reading through the webview DOM element is fast when the renderer owns
      // a live element, but Electron can transiently reject that call while it
      // reparents or backgrounds the guest. The main-process bridge addresses
      // the same WebContents directly and is the authoritative fallback. This
      // also covers real OAuth child windows, which intentionally have no
      // renderer-side <webview> element of their own.
      const renderedViewport =
        (webview ? await readWebviewViewport(webview).catch(() => null) : null) ??
        (previewBridge
          ? ((await previewBridge.automation.status(runtimeTabId)).viewport ?? null)
          : null);
      if (
        renderedViewport &&
        isPreviewViewportReady({
          setting,
          appliedSettingKey,
          declaredViewport,
          renderedViewport,
        })
      ) {
        return renderedViewport;
      }
    } catch {
      // Registration and navigation can transiently replace the guest while
      // React applies the server snapshot. Retry until the operation deadline.
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
  }
  throw new PreviewAutomationViewportTimeoutError({
    ...context,
    tabId,
    timeoutMs,
  });
};

const currentStatus = async (
  threadRef: ScopedThreadRef,
  requestedTabId: string | null,
): Promise<PreviewAutomationStatus> => {
  const state = readThreadPreviewState(threadRef);
  const { snapshot, tabId } = resolvePreviewAutomationTarget(state, requestedTabId);
  const presentationsByRuntimeTabId = useBrowserSurfaceStore.getState().byTabId;
  const tabs = previewAutomationThreadTabs({ threadRef, state, presentationsByRuntimeTabId });
  const runtimeTabId = tabId ? previewRuntimeTabId(threadRef, state.serverEpoch, tabId) : null;
  const visible = runtimeTabId
    ? (presentationsByRuntimeTabId[runtimeTabId]?.visible ?? false)
    : false;
  const viewportSetting = snapshot ? (snapshot.viewport ?? FILL_PREVIEW_VIEWPORT) : undefined;
  const viewport = runtimeTabId
    ? await readPreviewDiagnostic(() => readRenderedViewport(runtimeTabId), null)
    : null;
  const viewportStatus = {
    ...(viewportSetting === undefined ? {} : { viewportSetting }),
    ...(viewport === null ? {} : { viewport }),
  };
  if (runtimeTabId && tabId && previewBridge && state.desktopByTabId[tabId]) {
    const status = await previewBridge.automation.status(runtimeTabId);
    const measuredViewport = status.viewport ?? viewport;
    return {
      ...status,
      tabId,
      visible,
      tabs,
      ...(viewportSetting === undefined ? {} : { viewportSetting }),
      ...(measuredViewport === null || measuredViewport === undefined
        ? {}
        : { viewport: measuredViewport }),
      humanVerification: getPreviewHumanVerification(runtimeTabId),
    };
  }
  const navStatus = snapshot?.navStatus;
  return {
    available: Boolean(previewBridge?.automation),
    visible,
    tabId,
    url: navStatus && navStatus._tag !== "Idle" ? navStatus.url : null,
    title: navStatus && navStatus._tag !== "Idle" ? navStatus.title : null,
    loading: navStatus?._tag === "Loading",
    tabs,
    humanVerification: runtimeTabId ? getPreviewHumanVerification(runtimeTabId) : null,
    ...viewportStatus,
  };
};

const raiseAtomCommandFailure = (result: Parameters<typeof squashAtomCommandFailure>[0]): never => {
  throw squashAtomCommandFailure(result);
};

const raisePreviewAutomationHostError = (
  error: PreviewAutomationRecordingNotActiveError,
): never => {
  throw error;
};

// A settings screen on another device asked this desktop to change its saved
// passwords. The bridge answers with summaries only; the vault never returns a
// password.
const applyCredentialVaultCommand = (command: PreviewCredentialVaultCommand): Promise<unknown> => {
  const credentials = previewBridge?.credentials;
  const accounts = previewBridge?.accounts;
  const passkeys = previewBridge?.passkeys;
  if (!credentials || !accounts || !passkeys) {
    return Promise.reject(new Error("Saved passwords are unavailable here."));
  }
  switch (command.action) {
    case "list":
      return credentials.list();
    case "save":
      return credentials.save(command.credential);
    case "remove":
      return credentials.remove(command.id);
    case "accountsSnapshot":
      return accounts.snapshot(command.refresh === undefined ? {} : { refresh: command.refresh });
    case "accountsSignOut":
      return accounts.signOut(command.signOut);
    case "accountsLink":
      return accounts.link(command.link);
    case "passkeysSnapshot":
      return passkeys.snapshot();
    case "passkeysSetSite":
      return passkeys.setSite(command.input);
    case "passkeysRemove":
      return passkeys.remove(command.input);
  }
};

export function PreviewAutomationHosts() {
  const { environments } = useEnvironments();
  if (!isElectron || !previewBridge?.automation) return null;
  return (
    <>
      {/*
       * Host lifetime follows the desktop runtime's environment connections,
       * not the routed thread. This keeps background threads automatable and
       * lets the subscription runtime own reconnects for every saved target.
       */}
      {environments
        .filter((environment) => isDesktopOwnedConnectionTarget(environment.entry.target))
        .map((environment) => (
          <PreviewAutomationHost
            key={environment.environmentId}
            environmentId={environment.environmentId}
          />
        ))}
    </>
  );
}

function PreviewAutomationHost(props: { readonly environmentId: EnvironmentId }) {
  // Navigation resolves localhost against the prepared connection. Own that
  // subscription for the host's lifetime: Settings and background threads may
  // have no chat/asset consumer keeping the lazy connection atom populated.
  const httpBaseUrl = useEnvironmentHttpBaseUrl(props.environmentId);
  return httpBaseUrl === null ? null : <ConnectedPreviewAutomationHost {...props} />;
}

function ConnectedPreviewAutomationHost(props: { readonly environmentId: EnvironmentId }) {
  const { environmentId } = props;
  const threadShells = useThreadShells();
  const browserProfiles = useMemo(
    () =>
      Object.fromEntries(
        threadShells
          .filter((shell) => shell.environmentId === environmentId)
          .map((shell) => [
            shell.id,
            {
              profileRootThreadId: previewAutomationBrowserProfileRoot(
                shell.id,
                shell.browserProfileThreadId,
              ),
              exclusiveAgentBrowser: isExclusiveAgentBrowserProfile(
                shell.projectId,
                shell.browserProfileThreadId,
              ),
            },
          ]),
      ),
    [environmentId, threadShells],
  );
  const registry = useContext(RegistryContext);
  const [automationClientId] = useState(createPreviewAutomationClientId);
  // The primary connection is this desktop's own backend, so an environment
  // reached that way lives on this machine — and a guest rendered here uses the
  // browser profile the person sitting at it signed in with. Every other target
  // is somebody else's machine over the network.
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentLocal = primaryEnvironmentId === environmentId;
  // Saved passwords live in this desktop's vault, so only the host for this
  // machine's own environment offers to change them for other devices.
  const manageCredentials = environmentLocal && previewBridge?.credentials !== undefined;
  // This window renders tabs, so it can capture their sound for listeners on
  // other devices.
  const streamsTabAudio = previewBridge?.getTabAudioSource !== undefined && canCaptureTabAudio();
  // It can also push pictures of the tabs remote viewers watch, instead of
  // being polled for snapshots.
  const streamsRemoteFrames = previewBridge?.remoteFrames !== undefined && canEncodeRemoteFrames();
  const streamsPreviewMedia =
    previewBridge?.getTabVideoSource !== undefined &&
    previewBridge?.onTabVideoSourceChanged !== undefined &&
    canPublishPreviewMedia();
  const initialAutomationHost = useMemo<PreviewAutomationHostState>(
    () => ({
      clientId: automationClientId,
      environmentId,
      supportedOperations: [...PREVIEW_AUTOMATION_OPERATIONS],
      environmentLocal,
      ...(manageCredentials ? { manageCredentials } : {}),
      ...(streamsTabAudio ? { streamsTabAudio } : {}),
      ...(streamsRemoteFrames ? { streamsRemoteFrames } : {}),
      ...(streamsPreviewMedia ? { streamsPreviewMedia } : {}),
    }),
    [
      automationClientId,
      environmentId,
      environmentLocal,
      manageCredentials,
      streamsTabAudio,
      streamsRemoteFrames,
      streamsPreviewMedia,
    ],
  );
  const automationRequestsAtom = previewEnvironment.automationRequests({
    environmentId,
    input: initialAutomationHost,
  });
  const listPreviews = useAtomQueryRunner(previewEnvironment.list, {
    reportFailure: false,
  });
  const open = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const closePreview = useAtomCommand(previewEnvironment.close, {
    reportFailure: false,
  });
  const resize = useAtomCommand(previewEnvironment.resize, {
    reportFailure: false,
  });
  const respondToAutomation = useAtomCommand(
    previewEnvironment.respondToAutomation,
    "preview automation response",
  );
  const respondToAutomationRef = useRef(respondToAutomation);
  respondToAutomationRef.current = respondToAutomation;
  const focusAutomationHost = useAtomCommand(
    previewEnvironment.focusAutomationHost,
    "preview automation host focus",
  );
  const [automationConnectionAtom] = useState(() => Atom.make<string | null>(null));
  const automationConnectionId = useAtomValue(automationConnectionAtom);

  const publishTabAudio = useAtomCommand(previewEnvironment.tabAudioPublish, {
    reportFailure: false,
  });
  const publishTabAudioRef = useRef(publishTabAudio);
  publishTabAudioRef.current = publishTabAudio;
  const browserProfilesRef = useRef(browserProfiles);
  browserProfilesRef.current = browserProfiles;
  const tabAudioStreamerRef = useRef<ReturnType<typeof createTabAudioStreamer> | null>(null);
  const tabAudioDemandRef = useRef<ReadonlyArray<PreviewTabAudioTarget>>([]);
  const [handleAudioDemand] = useState(() => (tabs: ReadonlyArray<PreviewTabAudioTarget>) => {
    tabAudioDemandRef.current = tabs;
    tabAudioStreamerRef.current?.setDemand(tabs);
  });
  // A tab a remote device listens to or watches, as this desktop knows it.
  // Side chats share their parent's browser; resolve the tab the same way an
  // agent's request for it would be.
  const resolveRemoteTab = useCallback(
    (remote: PreviewTabAudioTarget) => {
      const target = resolvePreviewAutomationThreadTarget({
        environmentId,
        requestThreadRef: { environmentId, threadId: remote.threadId },
        requestedTabId: remote.tabId,
        previewByThreadKey: readActivePreviewSessions(),
        presentationsByRuntimeTabId: useBrowserSurfaceStore.getState().byTabId,
        profiles: browserProfilesRef.current,
      });
      const tabId = target.tabId ?? remote.tabId;
      return {
        threadRef: target.threadRef,
        tabId,
        runtimeTabId: previewRuntimeTabId(
          target.threadRef,
          readThreadPreviewState(target.threadRef).serverEpoch,
          tabId,
        ),
      };
    },
    [environmentId],
  );
  useEffect(() => {
    const bridge = previewBridge;
    const getTabAudioSource = bridge?.getTabAudioSource;
    if (!streamsTabAudio || !bridge || !getTabAudioSource) return;
    const audible = new Map<string, boolean>();
    const streamer = createTabAudioStreamer({
      runtimeTabId: (listened) => resolveRemoteTab(listened).runtimeTabId,
      isAudible: (runtimeTabId) => audible.get(runtimeTabId) ?? false,
      startCapture: async (runtimeTabId, onPackets, onEnded) => {
        const sourceId = await getTabAudioSource(runtimeTabId);
        if (!sourceId) throw new Error("The desktop found no live page for this tab to capture.");
        return captureTabAudio({ sourceId, onPackets, onEnded });
      },
      publish: (target, event) => {
        void publishTabAudioRef.current({ environmentId, input: { ...target, event } });
      },
    });
    const unsubscribe = bridge.onStateChange((runtimeTabId, state) => {
      // Some state rebuilds leave the flag out; that says nothing about sound.
      if (state.audible === undefined) return;
      const next = state.audible;
      if ((audible.get(runtimeTabId) ?? false) === next) return;
      audible.set(runtimeTabId, next);
      streamer.audibleChanged(runtimeTabId);
    });
    tabAudioStreamerRef.current = streamer;
    streamer.setDemand(tabAudioDemandRef.current);
    return () => {
      unsubscribe();
      streamer.dispose();
      if (tabAudioStreamerRef.current === streamer) tabAudioStreamerRef.current = null;
    };
  }, [environmentId, resolveRemoteTab, streamsTabAudio]);

  const publishRemoteFrames = useAtomCommand(previewEnvironment.remoteFramePublish, {
    reportFailure: false,
  });
  const publishRemoteFramesRef = useRef(publishRemoteFrames);
  publishRemoteFramesRef.current = publishRemoteFrames;
  const automationConnectionIdRef = useRef(automationConnectionId);
  automationConnectionIdRef.current = automationConnectionId;
  const remoteFrameStreamerRef = useRef<RemoteFrameStreamer | null>(null);
  const remoteFrameDemandRef = useRef<ReadonlyArray<PreviewRemoteFrameDemand>>([]);
  const [handleFrameDemand] = useState(() => (tabs: ReadonlyArray<PreviewRemoteFrameDemand>) => {
    remoteFrameDemandRef.current = tabs;
    remoteFrameStreamerRef.current?.setDemand(tabs);
  });
  useEffect(() => {
    const bridge = previewBridge;
    const remoteFrames = bridge?.remoteFrames;
    if (!streamsRemoteFrames || !bridge || !remoteFrames) return;
    // The desktop's latest word on each tab, and which thread tab each
    // watched runtime tab is, for the state that rides along the pictures.
    const desktopStates = new Map<string, DesktopPreviewTabState>();
    const watchedTabs = new Map<string, { threadRef: ScopedThreadRef; tabId: string }>();
    const encoder = createRemoteFrameEncoderPool();
    const streamer = createRemoteFrameStreamer({
      runtimeTabId: (watched) => {
        const resolved = resolveRemoteTab(watched);
        watchedTabs.set(resolved.runtimeTabId, resolved);
        return resolved.runtimeTabId;
      },
      capture: {
        start: (runtimeTabId, size) => remoteFrames.start(runtimeTabId, size),
        stop: (runtimeTabId) => remoteFrames.stop(runtimeTabId),
        refresh: (runtimeTabId) => remoteFrames.refresh(runtimeTabId),
      },
      encoder,
      publish: async (target, events) => {
        const connectionId = automationConnectionIdRef.current;
        if (connectionId === null) {
          throw new Error("This desktop is not connected to the environment yet.");
        }
        const result = await publishRemoteFramesRef.current({
          environmentId,
          input: {
            threadId: target.threadId,
            tabId: target.tabId,
            connectionId,
            events: [...events],
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      },
      readState: (runtimeTabId) => {
        const watched = watchedTabs.get(runtimeTabId);
        const thread = watched ? readThreadPreviewState(watched.threadRef) : null;
        return remoteFramePageState({
          desktop: desktopStates.get(runtimeTabId),
          session:
            watched && thread
              ? (thread.sessions[watched.tabId] ?? thread.hostedSessions[watched.tabId])
              : undefined,
          pendingDownloadApprovals:
            watched && thread
              ? thread.desktopByTabId[watched.tabId]?.pendingDownloadApprovals
              : undefined,
          agentPointer: agentPointerFraction(
            useBrowserPointerStore.getState().byTabId[runtimeTabId],
          ),
        });
      },
      scheduler: {
        now: () => performance.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
    });
    const stopFrames = remoteFrames.onFrame((frame) => streamer.frameArrived(frame));
    const stopStates = bridge.onStateChange((runtimeTabId, state) => {
      desktopStates.set(runtimeTabId, state);
      streamer.stateChanged(runtimeTabId);
    });
    const stopPointers = useBrowserPointerStore.subscribe((state, previous) => {
      for (const runtimeTabId of Object.keys(state.byTabId)) {
        if (state.byTabId[runtimeTabId] !== previous.byTabId[runtimeTabId]) {
          streamer.stateChanged(runtimeTabId);
        }
      }
    });
    remoteFrameStreamerRef.current = streamer;
    streamer.setDemand(remoteFrameDemandRef.current);
    return () => {
      stopFrames();
      stopStates();
      stopPointers();
      streamer.dispose();
      encoder.dispose();
      if (remoteFrameStreamerRef.current === streamer) remoteFrameStreamerRef.current = null;
    };
  }, [environmentId, resolveRemoteTab, streamsRemoteFrames]);

  const hostMediaTicket = useAtomCommand(previewEnvironment.hostMediaTicket, {
    reportFailure: false,
  });
  const hostMediaTicketRef = useRef(hostMediaTicket);
  hostMediaTicketRef.current = hostMediaTicket;
  const mediaHostRef = useRef<PreviewMediaHost | null>(null);
  const mediaDemandRef = useRef<ReadonlyArray<PreviewMediaDemand>>([]);
  const [handleMediaDemand] = useState(() => (tabs: ReadonlyArray<PreviewMediaDemand>) => {
    mediaDemandRef.current = tabs;
    mediaHostRef.current?.setDemand(tabs);
  });
  useEffect(() => {
    const bridge = previewBridge;
    const getVideoSource = bridge?.getTabVideoSource;
    const onSourceChanged = bridge?.onTabVideoSourceChanged;
    if (
      !streamsPreviewMedia ||
      !bridge ||
      !getVideoSource ||
      !onSourceChanged ||
      !automationConnectionId
    )
      return;
    const desktopStates = new Map<string, DesktopPreviewTabState>();
    const host = createPreviewMediaHost({
      runtime: (target) => {
        const resolved = resolveRemoteTab(target);
        const state = readThreadPreviewState(resolved.threadRef);
        return {
          runtimeTabId: resolved.runtimeTabId,
          generation: `${state.serverEpoch}:${state.hostSyncGeneration}`,
        };
      },
      resolveUrl: async (target) => {
        const result = await hostMediaTicketRef.current({
          environmentId,
          input: { ...target, clientId: automationClientId, connectionId: automationConnectionId },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        const connection = readPreparedConnection(environmentId);
        if (!connection) throw new Error("The preview environment is disconnected.");
        return mediaChannelUrl(connection.socketUrl, result.value.ticket);
      },
      openSource: async (runtimeTabId) => {
        const source = await getVideoSource(runtimeTabId);
        if (!source) throw new Error("The desktop found no live preview tab to capture.");
        return capturePreviewTab(source);
      },
      readState: (target, runtimeTabId) => {
        const resolved = resolveRemoteTab(target);
        const thread = readThreadPreviewState(resolved.threadRef);
        return remoteFramePageState({
          desktop: desktopStates.get(runtimeTabId),
          session: thread.sessions[resolved.tabId] ?? thread.hostedSessions[resolved.tabId],
          pendingDownloadApprovals: thread.desktopByTabId[resolved.tabId]?.pendingDownloadApprovals,
          agentPointer: agentPointerFraction(
            useBrowserPointerStore.getState().byTabId[runtimeTabId],
          ),
        });
      },
      subscribeTarget: (target, changed) => {
        const resolved = resolveRemoteTab(target);
        return registry.subscribe(previewStateAtom(scopedThreadKey(resolved.threadRef)), changed);
      },
    });
    const stopStates = bridge.onStateChange((runtimeTabId, state) => {
      host.refresh();
      if (!host.hasRuntime(runtimeTabId)) return;
      desktopStates.set(runtimeTabId, state);
      host.stateChanged(runtimeTabId);
    });
    const stopSources = onSourceChanged((runtimeTabId) => {
      host.refresh();
      host.sourceChanged(runtimeTabId);
    });
    const stopPointers = useBrowserPointerStore.subscribe((state, previous) => {
      for (const runtimeTabId of Object.keys(previous.byTabId)) {
        if (state.byTabId[runtimeTabId] !== previous.byTabId[runtimeTabId]) {
          host.stateChanged(runtimeTabId);
        }
      }
      for (const runtimeTabId of Object.keys(state.byTabId)) {
        if (!(runtimeTabId in previous.byTabId)) host.stateChanged(runtimeTabId);
      }
    });
    mediaHostRef.current = host;
    host.setDemand(mediaDemandRef.current);
    return () => {
      stopStates();
      stopSources();
      stopPointers();
      host.dispose();
      if (mediaHostRef.current === host) mediaHostRef.current = null;
    };
  }, [
    automationClientId,
    automationConnectionId,
    environmentId,
    registry,
    resolveRemoteTab,
    streamsPreviewMedia,
  ]);
  useEffect(() => {
    mediaHostRef.current?.refresh();
  }, [browserProfiles]);

  const handleRequest = useCallback(
    async (request: PreviewAutomationRequest): Promise<unknown> => {
      const requestThreadRef: ScopedThreadRef = {
        environmentId,
        threadId: request.threadId,
      };
      const target = resolvePreviewAutomationThreadTarget({
        environmentId,
        requestThreadRef,
        requestedTabId: request.tabId,
        tabIdExplicit: request.tabIdExplicit,
        previewByThreadKey: readActivePreviewSessions(),
        presentationsByRuntimeTabId: useBrowserSurfaceStore.getState().byTabId,
        profiles: browserProfiles,
      });
      const threadRef = target.threadRef;
      let tabId = target.tabId ?? target.foreignAgentTabId ?? null;
      try {
        if (target.foreignAgentTabId !== undefined) {
          throw new PreviewAutomationForeignAgentTabHostError({
            requestId: request.requestId,
            operation: request.operation,
            environmentId,
            threadId: requestThreadRef.threadId,
            tabId: target.foreignAgentTabId,
          });
        }
        let state = readThreadPreviewState(threadRef);
        const needsSessionSync = needsPreviewAutomationSessionSync(state, target.tabId);
        if (needsSessionSync) {
          const listTarget = {
            environmentId,
            input: { threadId: threadRef.threadId },
          } as const;
          registry.refresh(previewEnvironment.list(listTarget));
          const result = await listPreviews(listTarget);
          if (result._tag === "Failure") {
            return raiseAtomCommandFailure(result);
          }
          reconcilePreviewServerSessions(threadRef, result.value);
          state = readThreadPreviewState(threadRef);
        }
        // Simulator streams live in `hostedSessions` so Electron mounts their
        // viewer webview, but implicit browser automation must never target or
        // navigate a simulator tab — including when a broker reuse hint
        // (`tabIdExplicit === false`) points to a simulator session. Explicit
        // `request.tabId` requests (such as remote frames/input for a simulator
        // viewer) still resolve via `target.tabId`.
        const implicitSimulatorHint =
          request.tabId !== undefined &&
          request.tabIdExplicit === false &&
          (state.sessions[request.tabId] ?? state.hostedSessions[request.tabId])?.simulator !==
            undefined;
        const effectiveRequestedTabId = implicitSimulatorHint ? undefined : request.tabId;
        const effectiveTargetTabId =
          implicitSimulatorHint && target.tabId === request.tabId ? undefined : target.tabId;
        const browserHostedTabIds = Object.values(state.hostedSessions)
          .filter((session) => session.simulator === undefined)
          .map((session) => session.tabId);
        const presentedHostedTabId = browserHostedTabIds.findLast((hostedTabId) => {
          const runtimeTabId = previewRuntimeTabId(threadRef, state.serverEpoch, hostedTabId);
          return useBrowserSurfaceStore.getState().byTabId[runtimeTabId]?.visible;
        });
        const defaultSnapshotTabId =
          state.snapshot?.simulator === undefined ? state.snapshot?.tabId : undefined;
        // A caller that NAMED a tab gets that tab or nothing. The chain below
        // exists for requests that named none, but it used to run whenever the
        // named tab could not be resolved — quietly answering with the last
        // hosted tab instead. On a phone that surfaced as one tab's title over
        // a completely different page, which was not even in that thread's tab
        // strip (reported 2026-08-31). Resolving to null here raises
        // PreviewAutomationTargetUnavailableError, which is the honest answer.
        tabId =
          effectiveRequestedTabId === undefined
            ? (effectiveTargetTabId ??
              defaultSnapshotTabId ??
              presentedHostedTabId ??
              browserHostedTabIds.at(-1) ??
              null)
            : (effectiveTargetTabId ?? null);
        const unavailableTarget = {
          requestId: request.requestId,
          operation: request.operation,
          environmentId,
          threadId: threadRef.threadId,
          tabId,
          bridgeAvailable: Boolean(previewBridge),
        };
        // The server refuses page actions on a tab the person has taken over,
        // but a request that named no tab is only resolved to one here. Only
        // agents send those (a remote viewer always names its tab), so refuse
        // the same way. `open` instead skips a held tab and opens a new one.
        const heldTarget = tabId ? state.sessions[tabId] : undefined;
        if (
          heldTarget !== undefined &&
          refusesImplicitActionOnHeldTab({
            requestedTabId: effectiveRequestedTabId,
            operation: request.operation,
            target: heldTarget,
            nowMs: Date.now(),
          })
        ) {
          throw new PreviewAutomationUserInControlHostError({
            requestId: request.requestId,
            operation: request.operation,
            environmentId,
            threadId: threadRef.threadId,
            tabId: heldTarget.tabId,
            ...(heldTarget.userControlUntil === undefined
              ? {}
              : { userControlUntil: heldTarget.userControlUntil }),
          });
        }
        const requireReadyTab = async () => {
          const bridge = previewBridge;
          const readyTabId = tabId;
          if (!bridge || !readyTabId) {
            throw new PreviewAutomationTargetUnavailableError(unavailableTarget);
          }
          const readyState = readThreadPreviewState(threadRef);
          const runtimeTabId = previewRuntimeTabId(threadRef, readyState.serverEpoch, readyTabId);
          await waitForDesktopOverlay(
            threadRef,
            request.requestId,
            readyTabId,
            runtimeTabId,
            request.operation,
            request.timeoutMs,
          );
          return {
            bridge,
            tabId: readyTabId,
            runtimeTabId,
          };
        };
        type ReadyTab = Awaited<ReturnType<typeof requireReadyTab>>;
        const inspectReadyTab = async (
          ready: ReadyTab,
          options: {
            readonly snapshot?: PreviewAutomationSnapshot | null;
            readonly force?: boolean;
          } = {},
        ) =>
          await inspectPreviewHumanVerification({
            runtimeTabId: ready.runtimeTabId,
            evaluate: (expression) =>
              ready.bridge.automation.evaluate(ready.runtimeTabId, {
                expression,
                awaitPromise: true,
                returnByValue: true,
              }),
            ...options,
          });
        const requireAutomatableTab = async () => {
          const ready = await requireReadyTab();
          // A latched tab is looked at again before it is refused: the user
          // may have completed the challenge since, and nothing else clears
          // the latch on their behalf.
          const verification = await reinspectPreviewHumanVerificationForAutomation({
            runtimeTabId: ready.runtimeTabId,
            evaluate: (expression) =>
              ready.bridge.automation.evaluate(ready.runtimeTabId, {
                expression,
                awaitPromise: true,
                returnByValue: true,
              }),
          }).catch(() => getPreviewHumanVerification(ready.runtimeTabId));
          if (verification) {
            throw new PreviewAutomationHumanVerificationHostError({
              requestId: request.requestId,
              operation: request.operation,
              environmentId,
              threadId: threadRef.threadId,
              tabId: ready.tabId,
              verification,
            });
          }
          return ready;
        };
        const inspectAfterAction = async (ready: ReadyTab) => {
          try {
            await inspectReadyTab(ready);
          } catch {
            // Challenge inspection is diagnostic. The page action already
            // completed, so a transient guest replacement cannot rewrite its
            // result; the next status/snapshot will inspect again.
          }
        };
        switch (request.operation) {
          case "status": {
            const status = await currentStatus(threadRef, tabId);
            try {
              const ready = await requireReadyTab();
              const humanVerification = await inspectReadyTab(ready);
              return { ...status, humanVerification } satisfies PreviewAutomationStatus;
            } catch {
              return status;
            }
          }
          case "open": {
            return await runPreviewAutomationLifecycleMutation(threadRef, async () => {
              const input = request.input as PreviewAutomationOpenInput;
              const resolvedInputUrl = input.url
                ? resolveBrowserNavigationTarget(environmentId, {
                    kind: "url",
                    url: input.url,
                  }).resolvedUrl
                : undefined;
              if (
                resolvedInputUrl &&
                effectiveRequestedTabId === undefined &&
                (input.reuseExistingTab ?? true)
              ) {
                const listTarget = {
                  environmentId,
                  input: { threadId: threadRef.threadId },
                } as const;
                registry.refresh(previewEnvironment.list(listTarget));
                const listed = await listPreviews(listTarget);
                if (listed._tag === "Failure") return raiseAtomCommandFailure(listed);
                reconcilePreviewServerSessions(threadRef, listed.value);
                state = readThreadPreviewState(threadRef);
                const matchingTabs = findPreviewAutomationDomainTabs(state, resolvedInputUrl);
                const domain = previewAutomationDomainKey(resolvedInputUrl);
                if (matchingTabs.length > 0 && domain) {
                  const shouldOpen = input.open ?? input.show ?? true;
                  return {
                    outcome: "selection-required",
                    requestedUrl: resolvedInputUrl,
                    domain,
                    matchingTabs: matchingTabs.map((match) => ({
                      ...match,
                      activeForUser: state.activeTabId === match.tabId,
                      currentForAgent: effectiveTargetTabId === match.tabId,
                      reuseCall: {
                        tool: "preview_open",
                        arguments: {
                          tabId: match.tabId,
                          url: resolvedInputUrl,
                          open: shouldOpen,
                        },
                      },
                    })),
                    newTabCall: {
                      tool: "preview_open",
                      arguments: {
                        url: resolvedInputUrl,
                        reuseExistingTab: false,
                        open: shouldOpen,
                      },
                    },
                    message: `A tab for ${domain} is already open. Choose a tabId to reuse, or explicitly create a new tab only when separate state is necessary.`,
                  } satisfies PreviewAutomationOpenResult;
                }
              } else {
                state = readThreadPreviewState(threadRef);
              }

              if (
                effectiveTargetTabId !== undefined &&
                !state.sessions[effectiveTargetTabId] &&
                !state.hostedSessions[effectiveTargetTabId]
              ) {
                tabId = effectiveTargetTabId;
                throw new PreviewAutomationTargetUnavailableError({
                  ...unavailableTarget,
                  tabId,
                });
              }

              let activeTabId = resolvePreviewAutomationOpenTab(
                state,
                effectiveTargetTabId,
                input.reuseExistingTab ?? true,
                tabId ?? undefined,
                presentedHostedTabId,
              );
              // Never reuse, by default, a tab the person has taken over:
              // navigating it would pull the page out from under them. A
              // named tab was already checked by the server.
              activeTabId = skipHeldPreviewOpenTab({
                tabNamedByCaller: request.tabIdExplicit === true,
                reuseTabId: activeTabId,
                sessions: state.sessions,
                nowMs: Date.now(),
              });
              let activeSnapshot = activeTabId
                ? (state.sessions[activeTabId] ??
                  state.hostedSessions[activeTabId] ??
                  state.snapshot ??
                  undefined)
                : undefined;
              const reusedExistingTab = activeTabId !== null;
              tabId = activeTabId;
              if (!activeTabId) {
                const result = await open({
                  environmentId,
                  input: {
                    threadId: threadRef.threadId,
                    ...(resolvedInputUrl ? { url: resolvedInputUrl } : {}),
                  },
                });
                if (result._tag === "Failure") return raiseAtomCommandFailure(result);
                const snapshot = result.value;
                applyPreviewServerSnapshot(threadRef, snapshot);
                activeTabId = snapshot.tabId;
                activeSnapshot = snapshot;
                tabId = activeTabId;
              }
              const activeRuntimeTabId = previewRuntimeTabId(
                threadRef,
                readThreadPreviewState(threadRef).serverEpoch,
                activeTabId,
              );
              const shouldPresentPreview = shouldOpenPreviewMiniPlayer(input);
              if (shouldPresentPreview) {
                presentPreviewAutomationTab(threadRef, activeTabId);
              }
              if (activeSnapshot && previewAutomationOpenNeedsOverlay(input, activeSnapshot)) {
                await waitForDesktopOverlay(
                  threadRef,
                  request.requestId,
                  activeTabId,
                  activeRuntimeTabId,
                  request.operation,
                  request.timeoutMs,
                );
              }
              if (shouldPresentPreview) {
                // React commits the thread-bound surface asynchronously. Settle
                // briefly so active-thread opens report visible=true, without
                // turning a background thread's offscreen mini player into an
                // operation failure.
                await waitForPreviewPresentation(activeRuntimeTabId);
              }
              if (reusedExistingTab && resolvedInputUrl && previewBridge) {
                const verification = getPreviewHumanVerification(activeRuntimeTabId);
                if (verification) {
                  throw new PreviewAutomationHumanVerificationHostError({
                    requestId: request.requestId,
                    operation: request.operation,
                    environmentId,
                    threadId: threadRef.threadId,
                    tabId: activeTabId,
                    verification,
                  });
                }
                assertPreviewRuntimeCurrent(threadRef, activeTabId, activeRuntimeTabId, request);
                await previewBridge.navigate(activeRuntimeTabId, resolvedInputUrl);
                await waitForNavigationReadiness(
                  threadRef,
                  request.requestId,
                  activeTabId,
                  activeRuntimeTabId,
                  request.operation,
                  "load",
                  request.timeoutMs,
                );
              }
              const ready = await requireReadyTab();
              const humanVerification = await readPreviewDiagnostic(
                () => inspectReadyTab(ready),
                getPreviewHumanVerification(ready.runtimeTabId),
              );
              const status = {
                ...(await currentStatus(threadRef, activeTabId)),
                humanVerification,
              } satisfies PreviewAutomationStatus;
              const presentationNotice = previewPresentationNotice({
                requestedPresentation: shouldPresentPreview,
                visible: status.visible,
              });
              return reusedExistingTab
                ? ({
                    outcome: "reused",
                    tabId: activeTabId,
                    status,
                    message: `Reused tab ${activeTabId}. This tab is owned by the thread; close it with preview_close when it becomes stale or no longer serves the current thread context.${presentationNotice}`,
                  } satisfies PreviewAutomationOpenResult)
                : ({
                    outcome: "created",
                    tabId: activeTabId,
                    status,
                    message: `Created tab ${activeTabId}. Reuse it for this browsing concern and close it with preview_close when it is no longer needed.${presentationNotice}`,
                    cleanup: {
                      tool: "preview_close",
                      arguments: { tabId: activeTabId },
                    },
                  } satisfies PreviewAutomationOpenResult);
            });
          }
          case "close": {
            return await runPreviewAutomationLifecycleMutation(threadRef, async () => {
              const closeTabId = effectiveTargetTabId;
              if (!closeTabId) {
                tabId = closeTabId ?? null;
                throw new PreviewAutomationTargetUnavailableError({
                  ...unavailableTarget,
                  tabId,
                });
              }

              const listTarget = {
                environmentId,
                input: { threadId: threadRef.threadId },
              } as const;
              // The local index for a background agent thread can lag behind
              // another client. Re-read the server under the lifecycle lock
              // before deciding what exists or whether a blank replacement is
              // newly created by this close.
              registry.refresh(previewEnvironment.list(listTarget));
              const listed = await listPreviews(listTarget);
              if (listed._tag === "Failure") return raiseAtomCommandFailure(listed);
              reconcilePreviewServerSessions(threadRef, listed.value);
              state = readThreadPreviewState(threadRef);
              tabId = closeTabId;
              const closePlan = resolvePreviewAutomationClosePlan(state, closeTabId);
              if (closePlan.outcome === "already-closed") {
                if (state.hostedSessions[closeTabId]) {
                  beginPreviewSessionClose(threadRef, closeTabId);
                }
                const activeTabId = closePlan.activeTabId;
                tabId = activeTabId;
                return {
                  closedTabId: closeTabId,
                  tabId: activeTabId,
                  replacementCreated: false,
                  message: activeTabId
                    ? `${closeTabId} was already closed. Active tab is ${activeTabId}.`
                    : `${closeTabId} was already closed.`,
                } satisfies PreviewAutomationCloseResult;
              }
              const closeRuntimeTabId = previewRuntimeTabId(
                threadRef,
                state.serverEpoch,
                closeTabId,
              );
              const verification = getPreviewHumanVerification(closeRuntimeTabId);
              if (verification) {
                throw new PreviewAutomationHumanVerificationHostError({
                  requestId: request.requestId,
                  operation: request.operation,
                  environmentId,
                  threadId: threadRef.threadId,
                  tabId: closeTabId,
                  verification,
                });
              }
              const closingSnapshot = closePlan.snapshot;
              const previousSessionCount = closePlan.previousSessionCount;
              const miniPlayer = selectThreadPreviewMiniPlayer(
                usePreviewMiniPlayerStore.getState().byThreadKey,
                threadRef,
              );
              if (miniPlayer?.tabId === closeTabId) {
                usePreviewMiniPlayerStore.getState().close(threadRef);
              }
              const closed = await closePreviewSession({
                closePreview,
                snapshot: closingSnapshot,
                tabId: closeTabId,
                threadRef,
              });
              if (closed._tag === "Failure") return raiseAtomCommandFailure(closed);

              if (closed.value === undefined) {
                // An older server has committed the void-returning close. A
                // best-effort list supplies its survivor set. A failed refresh
                // cannot turn the committed close into a destructive retry.
                await runPreviewAutomationPostCloseRefresh(async () => {
                  await reconcileLegacyPreviewClose({
                    closeResult: closed.value,
                    threadRef,
                    listPreviews: async () => {
                      registry.refresh(previewEnvironment.list(listTarget));
                      return await listPreviews(listTarget);
                    },
                  });
                });
              }
              const nextState = readThreadPreviewState(threadRef);
              const nextTabId = nextState.snapshot?.tabId ?? null;
              const replacementCreated =
                previousSessionCount === 1 &&
                nextTabId !== null &&
                nextTabId !== closeTabId &&
                nextState.sessions[nextTabId]?.navStatus._tag === "Idle";
              tabId = nextTabId;
              return {
                closedTabId: closeTabId,
                tabId: nextTabId,
                replacementCreated,
                message: nextTabId
                  ? `Closed ${closeTabId}. Active tab is ${nextTabId}.`
                  : `Closed ${closeTabId}.`,
              } satisfies PreviewAutomationCloseResult;
            });
          }
          case "navigate": {
            const ready = await requireAutomatableTab();
            const input = request.input as PreviewAutomationNavigateInput;
            const resolution = resolveBrowserNavigationTarget(
              environmentId,
              input.target ?? {
                kind: "url",
                url: input.url!,
              },
            );
            await ready.bridge.navigate(ready.runtimeTabId, resolution.resolvedUrl);
            await waitForNavigationReadiness(
              threadRef,
              request.requestId,
              ready.tabId,
              ready.runtimeTabId,
              request.operation,
              input.readiness ?? "load",
              input.timeoutMs ?? request.timeoutMs,
            );
            const humanVerification = await readPreviewDiagnostic(
              () => inspectReadyTab(ready),
              getPreviewHumanVerification(ready.runtimeTabId),
            );
            return {
              ...(await currentStatus(threadRef, ready.tabId)),
              humanVerification,
            } satisfies PreviewAutomationStatus;
          }
          case "resize": {
            const ready = await requireReadyTab();
            const input = request.input as PreviewAutomationResizeInput;
            const setting = resolvePreviewViewport(input);
            const applied = await runBrowserViewportMutation(ready.runtimeTabId, async () => {
              const operationState = assertPreviewRuntimeCurrent(
                threadRef,
                ready.tabId,
                ready.runtimeTabId,
                request,
              );
              const previousSetting =
                operationState.sessions[ready.tabId]?.viewport ?? FILL_PREVIEW_VIEWPORT;
              const result = await resize({
                environmentId,
                input: {
                  threadId: threadRef.threadId,
                  tabId: ready.tabId,
                  viewport: setting,
                },
              });
              if (result._tag === "Failure") {
                return raiseAtomCommandFailure(result);
              }
              updatePreviewServerSnapshot(threadRef, result.value);
              return {
                previousSetting,
                serverEpoch: operationState.serverEpoch,
              };
            });
            let viewport: PreviewRenderedViewportSize;
            try {
              viewport = await waitForRenderedViewport(
                threadRef,
                ready.tabId,
                ready.runtimeTabId,
                setting,
                input.timeoutMs ?? request.timeoutMs,
                {
                  requestId: request.requestId,
                  operation: request.operation,
                  environmentId,
                  threadId: threadRef.threadId,
                },
              );
            } catch (cause) {
              await runBrowserViewportMutation(ready.runtimeTabId, async () => {
                const latestState = readThreadPreviewState(threadRef);
                const latestSetting =
                  latestState.sessions[ready.tabId]?.viewport ?? FILL_PREVIEW_VIEWPORT;
                if (
                  shouldRollbackPreviewViewport(
                    applied.previousSetting,
                    setting,
                    latestSetting,
                    applied.serverEpoch,
                    latestState.serverEpoch,
                  )
                ) {
                  const rollback = await resize({
                    environmentId,
                    input: {
                      threadId: threadRef.threadId,
                      tabId: ready.tabId,
                      viewport: applied.previousSetting,
                    },
                  });
                  if (rollback._tag !== "Failure") {
                    updatePreviewServerSnapshot(threadRef, rollback.value);
                  }
                }
              });
              throw cause;
            }
            return {
              tabId: ready.tabId,
              setting,
              viewport,
            } satisfies PreviewAutomationResizeResult;
          }
          case "setColorScheme": {
            const ready = await requireReadyTab();
            const input = request.input as PreviewAutomationSetColorSchemeInput;
            await ready.bridge.setColorScheme(ready.runtimeTabId, input.colorScheme);
            return {
              tabId: ready.tabId,
              colorScheme: input.colorScheme,
            } satisfies PreviewAutomationSetColorSchemeResult;
          }
          case "snapshot": {
            const ready = await requireReadyTab();
            if (isRemoteViewSnapshotInput(request.input) && request.input.thumbnail === true) {
              const snapshot = await ready.bridge.automation.snapshot(ready.runtimeTabId, true);
              return { ...snapshot, tabId: ready.tabId } satisfies PreviewAutomationSnapshot;
            }
            const snapshot = await ready.bridge.automation.snapshot(ready.runtimeTabId);
            const humanVerification = await inspectReadyTab(ready, { snapshot }).catch(() =>
              getPreviewHumanVerification(ready.runtimeTabId),
            );
            // A remote viewer draws the agent's cursor over the frame; agents
            // never ask for it, so their snapshots stay unchanged.
            const agentPointer = isRemoteViewSnapshotInput(request.input)
              ? agentPointerFraction(useBrowserPointerStore.getState().byTabId[ready.runtimeTabId])
              : null;
            const savedLogins = isRemoteViewSnapshotInput(request.input)
              ? remoteSavedLogins(
                  readThreadPreviewState(threadRef).desktopByTabId[ready.tabId]?.accountPrompts,
                  snapshot.url,
                )
              : [];
            return {
              ...snapshot,
              tabId: ready.tabId,
              humanVerification,
              ...(agentPointer ? { agentPointer } : {}),
              ...(savedLogins.length ? { savedLogins } : {}),
            } satisfies PreviewAutomationSnapshot;
          }
          case "click": {
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.automation.click(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.click>[1],
              request.expiresAt,
              ...(request.remoteUserInput ? [true as const] : []),
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "drag": {
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.automation.drag(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.drag>[1],
              request.expiresAt,
              ...(request.remoteUserInput ? [true as const] : []),
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "contextMenu": {
            // Remote viewers only: the result is the menu the viewer draws.
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.automation.contextMenu(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.contextMenu>[1],
              request.expiresAt,
              ...(request.remoteUserInput ? [true as const] : []),
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "type": {
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.automation.type(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.type>[1],
              request.expiresAt,
              ...(request.remoteUserInput ? [true as const] : []),
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "credentialList": {
            const ready = await requireReadyTab();
            return {
              credentials: await ready.bridge.credentials.listForTab(ready.runtimeTabId),
            };
          }
          case "credentialFill": {
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.credentials.fill(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.credentials.fill>[1],
              request.expiresAt,
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "upload": {
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.automation.upload(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.upload>[1],
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "selectOption": {
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.automation.selectOption(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.selectOption>[1],
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "press": {
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.automation.press(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.press>[1],
              request.expiresAt,
              ...(request.remoteUserInput ? [true as const] : []),
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "answerDownloadApproval": {
            // Answers a card the desktop is already holding, so it needs no
            // automatable tab, no viewport and no post-action snapshot — the
            // remote client is standing in for the person at the machine.
            const input = request.input as {
              readonly approvalId: string;
              readonly decision: PreviewDownloadApprovalDecision;
            };
            await answerPreviewDownloadApproval(input.approvalId, input.decision);
            return null;
          }
          case "fillSavedLogin": {
            const ready = await requireReadyTab();
            assertPreviewRuntimeCurrent(threadRef, ready.tabId, ready.runtimeTabId, request);
            if (Date.now() >= request.expiresAt) {
              throw new Error("The saved-login request expired. Try again.");
            }
            const { promptId } = request.input as { readonly promptId: string };
            await ready.bridge.accounts.answerPrompt(promptId, "accept", ready.runtimeTabId);
            return null;
          }
          case "scroll": {
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.automation.scroll(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.scroll>[1],
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "evaluate": {
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.automation.evaluate(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.evaluate>[1],
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "waitFor": {
            const ready = await requireAutomatableTab();
            const result = await ready.bridge.automation.waitFor(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.waitFor>[1],
            );
            await inspectAfterAction(ready);
            return result;
          }
          case "waitForDownload": {
            const ready = await requireAutomatableTab();
            // No inspectAfterAction: this wait can sit for minutes on a person
            // answering the download card, and re-inspecting the page after it
            // tells the caller nothing it asked for.
            return await ready.bridge.automation.waitForDownload(
              ready.runtimeTabId,
              request.input as Parameters<typeof ready.bridge.automation.waitForDownload>[1],
            );
          }
          case "recordingStart": {
            const ready = await requireReadyTab();
            const startedAt = await startBrowserRecording(
              ready.runtimeTabId,
              threadRef,
              ready.tabId,
            );
            return {
              tabId: ready.tabId,
              recording: true,
              startedAt,
            };
          }
          case "recordingStop": {
            const activeRecordings = readActiveBrowserRecordingTargets(threadRef);
            const activeTabIds = new Set(
              activeRecordings.map((recording) => recording.serverTabId),
            );
            const stopTabId = resolveBrowserRecordingStopTarget(
              activeTabIds,
              tabId,
              effectiveTargetTabId,
            );
            tabId = stopTabId ?? tabId;
            const stopRuntimeTabId =
              activeRecordings.find((recording) => recording.serverTabId === stopTabId)
                ?.runtimeTabId ?? null;
            const artifact = stopRuntimeTabId ? await stopBrowserRecording(stopRuntimeTabId) : null;
            if (!artifact || !stopTabId) {
              return raisePreviewAutomationHostError(
                new PreviewAutomationRecordingNotActiveError({
                  requestId: request.requestId,
                  environmentId,
                  threadId: threadRef.threadId,
                  tabId,
                }),
              );
            }
            return { ...artifact, tabId: stopTabId };
          }
        }
      } catch (cause) {
        throw PreviewAutomationOperationError.fromCause({
          requestId: request.requestId,
          operation: request.operation,
          environmentId,
          threadId: threadRef.threadId,
          tabId,
          cause,
        });
      }
    },
    [browserProfiles, closePreview, environmentId, listPreviews, open, registry, resize],
  );
  const [requestHandlerAtom] = useState(() => Atom.make({ handle: handleRequest }));
  const setRequestHandler = useAtomSet(requestHandlerAtom);
  useEffect(() => {
    setRequestHandler({ handle: handleRequest });
  }, [handleRequest, setRequestHandler]);

  const automationRequestConsumerAtom = useMemo(
    () =>
      createPreviewAutomationRequestConsumerAtom({
        requestsAtom: automationRequestsAtom,
        clientId: automationClientId,
        connectionAtom: automationConnectionAtom,
        environmentId,
        requestHandlerAtom,
        ...(manageCredentials ? { handleCredentialVault: applyCredentialVaultCommand } : {}),
        handleAudioDemand,
        handleFrameDemand,
        handleMediaDemand,
        renewAutomationForeground: renewPreviewAutomationForeground,
        respond: (response) =>
          respondToAutomationRef.current({
            environmentId,
            input: response,
          }),
        label: `preview:automation-host:${environmentId}:${automationClientId}`,
      }),
    [
      automationClientId,
      automationConnectionAtom,
      automationRequestsAtom,
      requestHandlerAtom,
      environmentId,
      manageCredentials,
      handleAudioDemand,
      handleFrameDemand,
      handleMediaDemand,
    ],
  );
  useAtomValue(automationRequestConsumerAtom);

  useEffect(() => {
    const report = () => {
      if (!automationConnectionId) return;
      void focusAutomationHost({
        environmentId,
        input: {
          clientId: automationClientId,
          environmentId,
          connectionId: automationConnectionId,
          focused: document.hasFocus(),
        },
      });
    };
    report();
    window.addEventListener("focus", report);
    window.addEventListener("blur", report);
    return () => {
      window.removeEventListener("focus", report);
      window.removeEventListener("blur", report);
    };
  }, [automationClientId, automationConnectionId, environmentId, focusAutomationHost]);

  return null;
}

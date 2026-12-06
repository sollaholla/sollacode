import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { mediaChannelUrl } from "@t3tools/client-runtime/media/media-channel-socket";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  DesktopPreviewTabState,
  EnvironmentId,
  PreviewMediaDemand,
  PreviewRemoteFrameDemand,
  PreviewTabAudioTarget,
  ScopedThreadRef,
} from "@t3tools/contracts";
import type { AtomRegistry } from "effect/unstable/reactivity";
import { useCallback, useEffect, useRef, useState } from "react";

import { useBrowserPointerStore } from "~/browser/browserPointerStore";
import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { useLatestRef } from "~/hooks/useLatestRef";
import {
  previewStateAtom,
  readActivePreviewSessions,
  readThreadPreviewState,
} from "~/previewStateStore";
import { previewEnvironment } from "~/state/preview";
import { readPreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { agentPointerFraction } from "../agentBrowserCursorLogic";
import {
  resolvePreviewAutomationThreadTarget,
  type PreviewAutomationThreadProfile,
} from "../previewAutomationThreadTarget";
import { previewBridge } from "../previewBridge";
import { createRemoteFrameEncoderPool } from "../remoteFrames/remoteFrameEncoderClient";
import { remoteFramePageState } from "../remoteFrames/remoteFramePageState";
import {
  createRemoteFrameStreamer,
  type RemoteFrameStreamer,
} from "../remoteFrames/remoteFrameStreamer";
import {
  capturePreviewTab,
  createPreviewMediaHost,
  type PreviewMediaHost,
} from "../remoteMedia/previewMediaHost";
import { captureTabAudio, createTabAudioStreamer } from "../tabAudioStreamer";

export interface UsePreviewMediaStreamingParams {
  readonly environmentId: EnvironmentId;
  readonly automationClientId: string;
  readonly automationConnectionId: string | null;
  readonly browserProfiles: Readonly<Record<string, PreviewAutomationThreadProfile>>;
  readonly streamsTabAudio: boolean;
  readonly streamsRemoteFrames: boolean;
  readonly streamsPreviewMedia: boolean;
  readonly registry: AtomRegistry.AtomRegistry;
}

export function usePreviewMediaStreaming({
  environmentId,
  automationClientId,
  automationConnectionId,
  browserProfiles,
  streamsTabAudio,
  streamsRemoteFrames,
  streamsPreviewMedia,
  registry,
}: UsePreviewMediaStreamingParams) {
  const publishTabAudio = useAtomCommand(previewEnvironment.tabAudioPublish, {
    reportFailure: false,
  });
  const publishTabAudioRef = useLatestRef(publishTabAudio);
  const browserProfilesRef = useLatestRef(browserProfiles);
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
  const publishRemoteFramesRef = useLatestRef(publishRemoteFrames);
  const automationConnectionIdRef = useLatestRef(automationConnectionId);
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
  const hostMediaTicketRef = useLatestRef(hostMediaTicket);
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

  return {
    handleAudioDemand,
    handleFrameDemand,
    handleMediaDemand,
  };
}
